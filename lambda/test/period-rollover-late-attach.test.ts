import {
  AttachRolePolicyCommand,
  AttachUserPolicyCommand,
  CreatePolicyCommand,
  DeletePolicyCommand,
  DetachUserPolicyCommand,
  IAMClient,
  ListEntitiesForPolicyCommand,
  ListPolicyVersionsCommand,
} from '@aws-sdk/client-iam';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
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
process.env.PRINCIPAL_ACTIVITY_TABLE = 'test-principal-activity';
process.env.AWS_ACCOUNT_ID = '123456789012';

const iamMock = mockClient(IAMClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

const importRollover = async () => (await import('../src/period-rollover')).handler;
const importEnforcement = async () => (await import('../src/enforcement')).handler;

const PRINCIPAL = 'principal#arn:aws:iam::123456789012:user/alice';
const TARGET = 'model#anthropic.claude-opus-4-7-v1';
const PERIOD = '2026-05';
const SK = `period#${PERIOD}#target#${TARGET}`;

const awsError = (name: string, message: string): Error => Object.assign(new Error(message), { name });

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

beforeEach(() => {
  iamMock.reset();
  ddbMock.reset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('period rollover racing a throttled deny attach', () => {
  it('releases the closed period deny when the retried attach lands between the entity list and the delete', async () => {
    const rollover = await importRollover();
    const enforcement = await importEnforcement();
    // The breach is evaluated just before the monthly boundary, so both
    // closed-period checks in enforcement pass and the row is stamped.
    vi.setSystemTime(new Date('2026-05-31T23:59:59.500Z'));

    // In-memory RunningSpend row and IAM account.
    const stored: Record<string, unknown> = { principal: PRINCIPAL, sk: SK, period: PERIOD, target: TARGET, spendUsd: 12.5 };
    const attachedTo = new Map<string, Set<string>>(); // policy ARN -> attached user names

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
            throw awsError('ConditionalCheckFailedException', 'The conditional request failed');
          }
          stored.enforcementPolicyArn = i.ExpressionAttributeValues[':a'];
        } else if (i.UpdateExpression.startsWith('REMOVE enforcementPolicyArn')) {
          const expected = i.ExpressionAttributeValues[':arn'] ?? i.ExpressionAttributeValues[':a'];
          if (stored.enforcementPolicyArn !== expected) {
            throw awsError('ConditionalCheckFailedException', 'The conditional request failed');
          }
          delete stored.enforcementPolicyArn;
        }
        return {};
      },
    );
    ddbMock.on(PutCommand).resolves({});

    let policyArn = '';
    iamMock.on(CreatePolicyCommand).callsFake(async (input: { PolicyName: string }) => {
      policyArn = `arn:aws:iam::123456789012:policy/${input.PolicyName}`;
      attachedTo.set(policyArn, new Set());
      return {};
    });

    // The first AttachUserPolicy is throttled. While enforcement backs off
    // before its retry, the boundary passes and the scheduled rollover for
    // the closed month starts; its byPeriod query already sees the stamp.
    let rolloverRun: Promise<{ rolledOver: number }> | undefined;
    let attachLanded!: () => void;
    const retriedAttachLanded = new Promise<void>((resolve) => {
      attachLanded = resolve;
    });
    // With the attach retry now checking the period before each attempt,
    // a retry no longer goes out after the boundary. The same race remains for an attach that is already in
    // flight at the boundary: it was sent at 23:59:59.5 and IAM applies it
    // only after the rollover has listed the policy's entities.
    let entitiesListed!: () => void;
    const rolloverListedEntities = new Promise<void>((resolve) => {
      entitiesListed = resolve;
    });
    let attachCalls = 0;
    iamMock.on(AttachUserPolicyCommand).callsFake(async (input: { UserName: string; PolicyArn: string }) => {
      attachCalls += 1;
      vi.setSystemTime(new Date('2026-06-01T00:00:00.200Z'));
      rolloverRun = rollover({});
      await rolloverListedEntities;
      attachedTo.get(input.PolicyArn)?.add(input.UserName);
      attachLanded();
      return {};
    });
    iamMock.on(AttachRolePolicyCommand).resolves({});

    iamMock.on(ListEntitiesForPolicyCommand).callsFake(async (input: { PolicyArn: string }) => {
      const users = attachedTo.get(input.PolicyArn);
      if (!users) throw awsError('NoSuchEntityException', `Policy ${input.PolicyArn} does not exist`);
      const listed = { PolicyUsers: [...users].map((UserName) => ({ UserName })), PolicyRoles: [] };
      entitiesListed();
      return listed;
    });
    // The rollover lists the policy's entities before the retried attach
    // lands (nothing attached yet); the attach then lands before the
    // rollover gets to DeletePolicy.
    iamMock.on(ListPolicyVersionsCommand).callsFake(async () => {
      await retriedAttachLanded;
      return { Versions: [] };
    });
    iamMock.on(DetachUserPolicyCommand).callsFake(async (input: { UserName: string; PolicyArn: string }) => {
      attachedTo.get(input.PolicyArn)?.delete(input.UserName);
      return {};
    });
    // IAM refuses to delete a policy that is still attached to an entity.
    iamMock.on(DeletePolicyCommand).callsFake(async (input: { PolicyArn: string }) => {
      if ((attachedTo.get(input.PolicyArn)?.size ?? 0) > 0) {
        throw awsError('DeleteConflictException', 'Cannot delete a policy attached to entities.');
      }
      attachedTo.delete(input.PolicyArn);
      return {};
    });

    expect(await enforcement(breachRecord('2026-05-31T23:59:59.400Z') as never)).toEqual({ processed: 1 });
    expect(await rolloverRun).toEqual({ rolledOver: 1 });

    expect(policyArn).toContain(PERIOD);
    expect(attachCalls).toBe(1);
    // Once the closed month's rollover has finished, its deny no longer
    // blocks alice in the new period and the stamp is released.
    expect({
      period: PERIOD,
      policyStillExists: attachedTo.has(policyArn),
      stillAttachedTo: [...(attachedTo.get(policyArn) ?? [])],
      stampOnClosedRow: stored.enforcementPolicyArn,
    }).toEqual({
      period: PERIOD,
      policyStillExists: false,
      stillAttachedTo: [],
      stampOnClosedRow: undefined,
    });
  }, 10_000);
});
