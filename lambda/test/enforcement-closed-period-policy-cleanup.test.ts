import {
  AttachRolePolicyCommand,
  AttachUserPolicyCommand,
  CreatePolicyCommand,
  DeletePolicyCommand,
  IAMClient,
  ListEntitiesForPolicyCommand,
  ListPolicyVersionsCommand,
} from '@aws-sdk/client-iam';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Both Lambdas read their table names at module load; set them before the
// dynamic imports below. AWS_ACCOUNT_ID matches the principal's account so
// the cross-account helper uses the in-process (mocked) IAMClient.
process.env.BUDGETS_TABLE = 'test-budgets';
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
process.env.AWS_ACCOUNT_ID = '123456789012';

const iamMock = mockClient(IAMClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

const importRollover = async () => (await import('../src/period-rollover')).handler;
const importEnforcement = async () => (await import('../src/enforcement')).handler;

const PRINCIPAL = 'principal#arn:aws:iam::123456789012:user/alice';
const TARGET = 'model#anthropic.claude-opus-4-7-v1';
const PERIOD = '2026-05';
const SK = `period#${PERIOD}#target#${TARGET}`;

const breachRecord = (lastUpdated: string) => ({
  Records: [
    {
      eventName: 'MODIFY',
      dynamodb: {
        NewImage: {
          principal: { S: PRINCIPAL },
          sk: { S: SK },
          spendUsd: { N: '12.5' },
          period: { S: PERIOD },
          target: { S: TARGET },
          lastUpdated: { S: lastUpdated },
        },
      },
    },
  ],
});

// In-memory stand-ins for the spend row and the account's customer-managed
// policies, so the test can check what is left behind once both Lambdas ran.
let stored: Record<string, unknown>;
let policies: Map<string, { attachedUsers: string[] }>;

const policyArnFor = (name: string) => `arn:aws:iam::123456789012:policy/${name}`;

const mockAccount = () => {
  stored = { principal: PRINCIPAL, sk: SK, period: PERIOD, target: TARGET, spendUsd: 12.5 };
  policies = new Map();

  // Exact-target $10 deny budget; no wildcard budget.
  ddbMock.on(GetCommand).callsFake((input: { Key: { target: string } }) =>
    input.Key.target === TARGET
      ? { Item: { principal: PRINCIPAL, target: TARGET, limitUsd: 10, action: 'deny', enabled: true } }
      : {},
  );
  ddbMock.on(QueryCommand).callsFake(async (i: { IndexName?: string }) =>
    i.IndexName === 'byPeriod' ? { Items: [{ ...stored }] } : { Items: [] },
  );
  ddbMock.on(UpdateCommand).callsFake(
    async (i: { UpdateExpression: string; ExpressionAttributeValues: Record<string, unknown> }) => {
      if (i.UpdateExpression.startsWith('SET enforcementPolicyArn')) {
        if (stored.enforcementPolicyArn !== undefined) {
          throw Object.assign(new Error('ccf'), { name: 'ConditionalCheckFailedException' });
        }
        stored.enforcementPolicyArn = i.ExpressionAttributeValues[':a'];
      } else if (i.UpdateExpression.startsWith('REMOVE enforcementPolicyArn')) {
        const expected = i.ExpressionAttributeValues[':a'] ?? i.ExpressionAttributeValues[':arn'];
        if (stored.enforcementPolicyArn !== expected) {
          throw Object.assign(new Error('ccf'), { name: 'ConditionalCheckFailedException' });
        }
        delete stored.enforcementPolicyArn;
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
};

// Load both Lambdas first so module loading does not eat into the 100 ms
// before the boundary, then put the clock 100 ms before the monthly boundary,
// when the breach is checked.
const loadLambdas = async () => {
  const lambdas = { rollover: await importRollover(), enforcement: await importEnforcement() };
  vi.setSystemTime(new Date('2026-05-31T23:59:59.900Z'));
  return lambdas;
};

const leftovers = () => ({
  policies: [...policies.keys()],
  attaches: iamMock.commandCalls(AttachUserPolicyCommand).length,
  stamp: stored.enforcementPolicyArn,
});

beforeEach(() => {
  iamMock.reset();
  ddbMock.reset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  mockAccount();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('deny policy created for a period that closes before it is attached', () => {
  it('does not leave the deny policy behind when the period closes while it is being created', async () => {
    // The scheduled rollover for May runs while CreatePolicy is in flight.
    const { rollover, enforcement } = await loadLambdas();
    let rolloverResult: unknown;
    iamMock.on(CreatePolicyCommand).callsFake(async (i: { PolicyName: string }) => {
      const arn = policyArnFor(i.PolicyName);
      policies.set(arn, { attachedUsers: [] });
      vi.setSystemTime(new Date('2026-06-01T00:00:00.200Z'));
      rolloverResult = await rollover({});
      return { Policy: { Arn: arn, PolicyName: i.PolicyName } };
    });
    await enforcement(breachRecord('2026-05-31T23:59:59.800Z') as never);
    expect(rolloverResult).toEqual({ rolledOver: 1 });

    // A later manual rollover of the same month finds no stamp either.
    expect(await rollover({ period: PERIOD })).toEqual({ rolledOver: 1 });

    expect(leftovers()).toEqual({ policies: [], attaches: 0, stamp: undefined });
  });

  it('does not leave the deny policy behind when the period closes while the stamp is being written', async () => {
    // The checks pass at 23:59:59.900; the rollover queries at 00:00:00.400,
    // before the stamp commits, so it sees nothing to release. Enforcement
    // then takes its stamp back.
    const { rollover, enforcement } = await loadLambdas();
    let rolloverResult: unknown;
    ddbMock.on(UpdateCommand).callsFake(
      async (i: { UpdateExpression: string; ExpressionAttributeValues: Record<string, unknown> }) => {
        if (i.UpdateExpression.startsWith('SET enforcementPolicyArn')) {
          vi.setSystemTime(new Date('2026-06-01T00:00:00.400Z'));
          rolloverResult = await rollover({});
          stored.enforcementPolicyArn = i.ExpressionAttributeValues[':a'];
        } else if (i.UpdateExpression.startsWith('REMOVE enforcementPolicyArn')) {
          if (stored.enforcementPolicyArn !== i.ExpressionAttributeValues[':a']) {
            throw Object.assign(new Error('ccf'), { name: 'ConditionalCheckFailedException' });
          }
          delete stored.enforcementPolicyArn;
        }
        return {};
      },
    );
    await enforcement(breachRecord('2026-05-31T23:59:59.800Z') as never);
    expect(rolloverResult).toEqual({ rolledOver: 1 });

    expect(await rollover({ period: PERIOD })).toEqual({ rolledOver: 1 });

    expect(leftovers()).toEqual({ policies: [], attaches: 0, stamp: undefined });
  });

  it('does not leave the deny policy behind when the stamp write fails and the period then closes', async () => {
    // A throttled stamp write: the record fails inside the handler (logged,
    // not retried) after the policy was created.
    ddbMock.on(UpdateCommand).callsFake(async (i: { UpdateExpression: string }) => {
      if (i.UpdateExpression.startsWith('SET enforcementPolicyArn')) {
        throw Object.assign(new Error('Rate exceeded'), {
          name: 'ProvisionedThroughputExceededException',
        });
      }
      return {};
    });
    const { rollover, enforcement } = await loadLambdas();
    await enforcement(breachRecord('2026-05-31T23:59:59.800Z') as never);
    expect(iamMock.commandCalls(CreatePolicyCommand)).toHaveLength(1);

    // No further usage before midnight; the scheduled rollover runs for May.
    vi.setSystemTime(new Date('2026-06-01T00:00:00.200Z'));
    expect(await rollover({})).toEqual({ rolledOver: 1 });

    expect(leftovers()).toEqual({ policies: [], attaches: 0, stamp: undefined });
  });
});
