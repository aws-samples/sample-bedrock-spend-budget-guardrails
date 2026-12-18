import {
  ListUsersCommand,
  ListUsersInGroupCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import {
  AttachRolePolicyCommand,
  AttachUserPolicyCommand,
  CreatePolicyCommand,
  DeletePolicyCommand,
  IAMClient,
  ListEntitiesForPolicyCommand,
  ListPolicyVersionsCommand,
} from '@aws-sdk/client-iam';
import { SESClient, SendEmailCommand } from '@aws-sdk/client-ses';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Both Lambdas read their configuration at module load; set it before the
// dynamic imports below. AWS_ACCOUNT_ID matches the principal's account so
// the cross-account helper uses the in-process (mocked) IAMClient.
process.env.BUDGETS_TABLE = 'test-budgets';
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
process.env.AWS_ACCOUNT_ID = '123456789012';
process.env.USER_POOL_ID = 'us-east-1_testpool';
process.env.NOTIFY_SENDER_ADDRESS = 'bbg@example.com';

const iamMock = mockClient(IAMClient);
const ddbMock = mockClient(DynamoDBDocumentClient);
const sesMock = mockClient(SESClient);
const cognitoMock = mockClient(CognitoIdentityProviderClient);

const importEnforcement = async () => (await import('../src/enforcement')).handler;
const importNotify = async () => (await import('../src/notify')).handler;

const ARN = 'arn:aws:iam::123456789012:user/alice';
const PRINCIPAL = `principal#${ARN}`;
const TARGET = 'model#anthropic.claude-opus-4-7-v1';
const PERIOD = '2026-05';
const SK = `period#${PERIOD}#target#${TARGET}`;

const breachRecord = (lastUpdated: string) => ({
  Records: [
    {
      eventName: 'MODIFY',
      dynamodb: {
        NewImage: marshall({
          principal: PRINCIPAL,
          sk: SK,
          spendUsd: 12.5,
          period: PERIOD,
          target: TARGET,
          lastUpdated,
          lastNotifiedThreshold: 80,
        }),
      },
    },
  ],
});

// In-memory stand-ins for the spend row and the account's customer-managed
// policies. Every write to the spend row is also captured as the MODIFY
// record the RunningSpend stream delivers to the notify Lambda.
let stored: Record<string, unknown>;
let policies: Map<string, { attachedUsers: string[] }>;
let streamRecords: { eventName: string; dynamodb: { OldImage: unknown; NewImage: unknown } }[];

const policyArnFor = (name: string) => `arn:aws:iam::123456789012:policy/${name}`;

const emitModify = (before: Record<string, unknown>) => {
  streamRecords.push({
    eventName: 'MODIFY',
    dynamodb: { OldImage: marshall(before), NewImage: marshall({ ...stored }) },
  });
};

const mockAccount = () => {
  stored = {
    principal: PRINCIPAL,
    sk: SK,
    period: PERIOD,
    target: TARGET,
    spendUsd: 12.5,
    lastNotifiedThreshold: 80,
  };
  policies = new Map();
  streamRecords = [];

  // Exact-target $10 deny budget; no wildcard budget.
  ddbMock.on(GetCommand).callsFake((input: { Key: { target: string } }) =>
    input.Key.target === TARGET
      ? { Item: { principal: PRINCIPAL, target: TARGET, limitUsd: 10, action: 'deny', enabled: true } }
      : {},
  );
  ddbMock.on(QueryCommand).resolves({ Items: [] });
  ddbMock.on(UpdateCommand).callsFake(
    async (i: { UpdateExpression: string; ExpressionAttributeValues: Record<string, unknown> }) => {
      const before = { ...stored };
      if (i.UpdateExpression.startsWith('SET enforcementPolicyArn')) {
        // The monthly boundary passes while the stamp write is in flight.
        vi.setSystemTime(new Date('2026-06-01T00:00:00.400Z'));
        if (stored.enforcementPolicyArn !== undefined) {
          throw Object.assign(new Error('ccf'), { name: 'ConditionalCheckFailedException' });
        }
        stored.enforcementPolicyArn = i.ExpressionAttributeValues[':a'];
        stored.enforcementReason = i.ExpressionAttributeValues[':r'];
        if (i.ExpressionAttributeValues[':m']) stored.enforcementMetric = i.ExpressionAttributeValues[':m'];
        emitModify(before);
      } else if (i.UpdateExpression.startsWith('REMOVE enforcementPolicyArn')) {
        if (stored.enforcementPolicyArn !== i.ExpressionAttributeValues[':a']) {
          throw Object.assign(new Error('ccf'), { name: 'ConditionalCheckFailedException' });
        }
        delete stored.enforcementPolicyArn;
        delete stored.enforcementReason;
        delete stored.enforcementMetric;
        emitModify(before);
      }
      return {};
    },
  );

  iamMock.on(CreatePolicyCommand).callsFake(async (i: { PolicyName: string }) => {
    const arn = policyArnFor(i.PolicyName);
    if (policies.has(arn)) {
      throw Object.assign(new Error('exists'), { name: 'EntityAlreadyExistsException' });
    }
    policies.set(arn, { attachedUsers: [] });
    return { Policy: { Arn: arn, PolicyName: i.PolicyName } };
  });
  iamMock.on(AttachUserPolicyCommand).callsFake(async (i: { UserName: string; PolicyArn: string }) => {
    policies.get(i.PolicyArn)?.attachedUsers.push(i.UserName);
    return {};
  });
  iamMock.on(AttachRolePolicyCommand).resolves({});
  iamMock.on(ListEntitiesForPolicyCommand).callsFake(async (i: { PolicyArn: string }) => {
    const p = policies.get(i.PolicyArn);
    if (!p) throw Object.assign(new Error('missing'), { name: 'NoSuchEntityException' });
    return { PolicyUsers: p.attachedUsers.map((UserName) => ({ UserName })), PolicyRoles: [] };
  });
  iamMock.on(ListPolicyVersionsCommand).resolves({
    Versions: [{ VersionId: 'v1', IsDefaultVersion: true }],
  });
  iamMock.on(DeletePolicyCommand).callsFake(async (i: { PolicyArn: string }) => {
    if (!policies.delete(i.PolicyArn)) {
      throw Object.assign(new Error('missing'), { name: 'NoSuchEntityException' });
    }
    return {};
  });

  // Cognito: alice is mapped to the principal; an admin watches all
  // enforcement events.
  cognitoMock.on(ListUsersInGroupCommand).resolves({ Users: [{ Username: 'admin' }] });
  cognitoMock.on(ListUsersCommand).resolves({
    Users: [
      {
        Username: 'alice',
        Attributes: [
          { Name: 'email', Value: 'alice@example.com' },
          { Name: 'email_verified', Value: 'true' },
          { Name: 'custom:iam_principal', Value: ARN },
        ],
      },
      {
        Username: 'admin',
        Attributes: [
          { Name: 'email', Value: 'admin@example.com' },
          { Name: 'email_verified', Value: 'true' },
          { Name: 'custom:notify_admin_watch', Value: 'true' },
        ],
      },
    ],
  });
  sesMock.on(SendEmailCommand).resolves({ MessageId: 'm-1' });
};

const sentEmails = () =>
  sesMock.commandCalls(SendEmailCommand).map((c) => ({
    to: c.args[0].input.Destination?.ToAddresses?.[0],
    subject: c.args[0].input.Message?.Subject?.Data ?? '',
    body: c.args[0].input.Message?.Body?.Text?.Data ?? '',
  }));

beforeEach(() => {
  iamMock.reset();
  ddbMock.reset();
  sesMock.reset();
  cognitoMock.reset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  mockAccount();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const claimsDenyAttached = () =>
  sentEmails().filter(
    (e) =>
      e.subject.includes('Bedrock access blocked') ||
      e.subject.includes('Enforcement (') ||
      e.body.includes('deny policy has been attached') ||
      e.body.includes('The deny policy is attached'),
  );

// The stream record of enforcement's stamp on the spend row.
const stampRecord = () => {
  const before = { ...stored };
  const after = {
    ...stored,
    enforcementPolicyArn: policyArnFor('bbg-deny-alice'),
    enforcementReason: 'usd',
  };
  return {
    Records: [
      { eventName: 'MODIFY', dynamodb: { OldImage: marshall(before), NewImage: marshall(after) } },
    ],
  };
};

describe('blocked emails around the period boundary', () => {
  it('does not email that a deny policy was attached when enforcement takes its stamp back at the boundary', async () => {
    const enforcement = await importEnforcement();
    const notify = await importNotify();
    // The breach is evaluated 100 ms before the monthly boundary, which then
    // passes while the stamp is being written.
    vi.setSystemTime(new Date('2026-05-31T23:59:59.900Z'));

    await enforcement(breachRecord('2026-05-31T23:59:59.800Z') as never);

    // Enforcement took its stamp back and deleted the policy: no deny was
    // ever attached and the row ends up unstamped.
    expect({
      policies: [...policies.keys()],
      attaches: iamMock.commandCalls(AttachUserPolicyCommand).length,
      stamp: stored.enforcementPolicyArn,
    }).toEqual({ policies: [], attaches: 0, stamp: undefined });
    // The stream carries the stamp write and the unstamp write, in order.
    expect(streamRecords).toHaveLength(2);

    // The notify Lambda consumes the same RunningSpend stream.
    await notify({ Records: streamRecords } as never);

    expect(claimsDenyAttached()).toEqual([]);
  });

  it('does not announce a stamp written in the final seconds of the period', async () => {
    const notify = await importNotify();
    // Enforcement's invocation can still reach the boundary and take the
    // stamp back before attaching.
    vi.setSystemTime(new Date('2026-05-31T23:59:50.000Z'));

    await notify(stampRecord() as never);

    expect(claimsDenyAttached()).toEqual([]);
  });

  it('emails the user and the admin watchers about a stamp written mid-period', async () => {
    const notify = await importNotify();
    vi.setSystemTime(new Date('2026-05-20T12:00:00.000Z'));

    await notify(stampRecord() as never);

    expect(claimsDenyAttached().map((e) => e.to)).toEqual(['alice@example.com', 'admin@example.com']);
  });
});
