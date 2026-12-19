/**
 * Releasing one model of a wildcard budget keeps the principal's other models
 * enforceable.
 *
 * denyPolicyName(principal, budget.target, period) uses the budget's target,
 * so every spend row of one principal that a `model#*` budget covers stamps
 * the same deny policy. POST /admin/budget/release for one of those models
 * (the documented curl takes the concrete model target) detaches and deletes
 * that shared policy, so it also clears the stamp on every other row that
 * points at it. Enforcement treats a stamped row as already enforced, so
 * further spend on another model over the wildcard limit is denied again:
 * "The budget itself stays active and will re-enforce if spend climbs back
 * over the limit."
 */
import {
  AttachRolePolicyCommand,
  AttachUserPolicyCommand,
  CreatePolicyCommand,
  DeletePolicyCommand,
  DetachRolePolicyCommand,
  DetachUserPolicyCommand,
  GetPolicyCommand,
  IAMClient,
  ListEntitiesForPolicyCommand,
  ListPolicyVersionsCommand,
} from '@aws-sdk/client-iam';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.BUDGETS_TABLE = 'test-budgets';
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
process.env.AWS_ACCOUNT_ID = '123456789012';

const iamMock = mockClient(IAMClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

const PRINCIPAL = 'principal#arn:aws:iam::123456789012:user/alice';
const PERIOD = '2026-05';
const TARGET_A = 'model#anthropic.claude-opus-4-7-v1';
const TARGET_B = 'model#anthropic.claude-sonnet-4-6';
const skOf = (t: string) => `period#${PERIOD}#target#${t}`;

type Row = Record<string, unknown> & { sk: string; spendUsd: number; lastUpdated: string };

// RunningSpend rows keyed by sk, and IAM policies keyed by ARN with the users
// they are attached to.
const rows = new Map<string, Row>();
const policies = new Map<string, Set<string>>();

/** A metered request on `target`: adds spend and emits the MODIFY record. */
const meter = (target: string, addUsd: number, at: string) => {
  const sk = skOf(target);
  const old = rows.get(sk)!;
  const next: Row = { ...old, spendUsd: old.spendUsd + addUsd, lastUpdated: at };
  rows.set(sk, next);
  return {
    Records: [{
      eventName: 'MODIFY',
      dynamodb: {
        OldImage: marshall(old, { removeUndefinedValues: true }),
        NewImage: marshall(next, { removeUndefinedValues: true }),
      },
    }],
  };
};

const releaseEvent = (target: string): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'POST /admin/budget/release',
    requestContext: {
      authorizer: { jwt: { claims: { 'bbg:scope': '["*"]', 'cognito:groups': ['BBG-Admin-Wildcard'] } } },
    },
    queryStringParameters: { principal: PRINCIPAL, target },
    isBase64Encoded: false,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

const ccf = () => Object.assign(new Error('conditional check failed'), { name: 'ConditionalCheckFailedException' });
const noSuchEntity = () => Object.assign(new Error('missing'), { name: 'NoSuchEntityException' });

/** Policies that exist and are attached to alice. */
const attachedDenies = () => [...policies.entries()].filter(([, users]) => users.has('alice')).map(([arn]) => arn);

beforeEach(() => {
  iamMock.reset();
  ddbMock.reset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date('2026-05-20T10:00:00Z'));
  rows.clear();
  policies.clear();
  for (const target of [TARGET_A, TARGET_B]) {
    rows.set(skOf(target), {
      principal: PRINCIPAL,
      sk: skOf(target),
      period: PERIOD,
      target,
      spendUsd: 0,
      lastUpdated: '2026-05-20T09:00:00Z',
    });
  }

  ddbMock.on(GetCommand).callsFake(async (i: { TableName: string; Key: Record<string, string> }) => {
    if (i.TableName === process.env.BUDGETS_TABLE) {
      return i.Key.target === 'model#*'
        ? { Item: { principal: PRINCIPAL, target: 'model#*', limitUsd: 10, action: 'deny', enabled: true } }
        : {};
    }
    const row = rows.get(i.Key.sk);
    return { Item: row ? { ...row } : undefined };
  });
  ddbMock.on(QueryCommand).callsFake(async (i: { TableName: string; ExpressionAttributeValues: Record<string, unknown> }) => {
    if (i.TableName !== process.env.RUNNING_SPEND_TABLE) return { Items: [] };
    const v = i.ExpressionAttributeValues;
    // FilterExpression: `target = :t AND attribute_exists(enforcementPolicyArn)`
    // or `enforcementPolicyArn = :arn`.
    const items = [...rows.values()]
      .filter((r) => r.principal === v[':p'] && r.enforcementPolicyArn)
      .filter((r) => (':t' in v ? r.target === v[':t'] : true))
      .filter((r) => (':arn' in v ? r.enforcementPolicyArn === v[':arn'] : true))
      .map((r) => ({ ...r }));
    return { Items: items };
  });
  ddbMock.on(UpdateCommand).callsFake(async (i: {
    Key: { sk: string };
    UpdateExpression: string;
    ExpressionAttributeValues: Record<string, unknown>;
  }) => {
    const row = rows.get(i.Key.sk)!;
    if (i.UpdateExpression.startsWith('SET enforcementPolicyArn')) {
      if (row.enforcementPolicyArn) throw ccf();
      rows.set(i.Key.sk, {
        ...row,
        enforcementPolicyArn: i.ExpressionAttributeValues[':a'],
        enforcementReason: i.ExpressionAttributeValues[':r'],
      });
      return {};
    }
    if (i.UpdateExpression.startsWith('REMOVE enforcementPolicyArn')) {
      const expected = i.ExpressionAttributeValues[':arn'] ?? i.ExpressionAttributeValues[':a'];
      if (row.enforcementPolicyArn !== expected) throw ccf();
      const { enforcementPolicyArn: _arn, ...rest } = row;
      rows.set(i.Key.sk, rest as Row);
      return {};
    }
    return {};
  });
  ddbMock.on(PutCommand).resolves({});

  iamMock.on(CreatePolicyCommand).callsFake(async (i: { PolicyName: string }) => {
    const arn = `arn:aws:iam::123456789012:policy/${i.PolicyName}`;
    if (policies.has(arn)) throw Object.assign(new Error('exists'), { name: 'EntityAlreadyExistsException' });
    policies.set(arn, new Set());
    return { Policy: { Arn: arn } };
  });
  iamMock.on(GetPolicyCommand).callsFake(async (i: { PolicyArn: string }) => {
    if (!policies.has(i.PolicyArn)) throw noSuchEntity();
    return { Policy: { Arn: i.PolicyArn } };
  });
  iamMock.on(AttachUserPolicyCommand).callsFake(async (i: { UserName: string; PolicyArn: string }) => {
    const users = policies.get(i.PolicyArn);
    if (!users) throw noSuchEntity();
    users.add(i.UserName);
    return {};
  });
  iamMock.on(AttachRolePolicyCommand).resolves({});
  iamMock.on(ListEntitiesForPolicyCommand).callsFake(async (i: { PolicyArn: string }) => {
    const users = policies.get(i.PolicyArn);
    if (!users) throw noSuchEntity();
    return { PolicyUsers: [...users].map((UserName) => ({ UserName })), PolicyRoles: [] };
  });
  iamMock.on(DetachUserPolicyCommand).callsFake(async (i: { UserName: string; PolicyArn: string }) => {
    policies.get(i.PolicyArn)?.delete(i.UserName);
    return {};
  });
  iamMock.on(DetachRolePolicyCommand).resolves({});
  iamMock.on(ListPolicyVersionsCommand).resolves({ Versions: [] });
  iamMock.on(DeletePolicyCommand).callsFake(async (i: { PolicyArn: string }) => {
    const users = policies.get(i.PolicyArn);
    if (!users) throw noSuchEntity();
    if (users.size > 0) throw Object.assign(new Error('attached'), { name: 'DeleteConflictException' });
    policies.delete(i.PolicyArn);
    return {};
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('POST /admin/budget/release for one model of a wildcard budget', () => {
  it('re-denies further over-limit spend on another model of the same wildcard budget', async () => {
    const enforcement = (await import('../src/enforcement/index.js')).handler;
    const budgets = (await import('../src/api/budgets/index.js')).handler;

    // Both models breach the $10 model#* budget; both rows stamp the one
    // shared wildcard deny, which is attached to alice.
    await enforcement(meter(TARGET_A, 12, '2026-05-20T10:00:01Z') as never);
    await enforcement(meter(TARGET_B, 12, '2026-05-20T10:00:02Z') as never);
    const shared = rows.get(skOf(TARGET_A))!.enforcementPolicyArn as string;
    expect(shared).toBeDefined();
    expect(rows.get(skOf(TARGET_B))!.enforcementPolicyArn).toBe(shared);
    expect(attachedDenies()).toEqual([shared]);

    // The admin releases the deny for model A.
    const r = (await budgets(releaseEvent(TARGET_A))) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ released: true, policyArn: shared });

    // Alice keeps spending on model B, still over the wildcard limit.
    await enforcement(meter(TARGET_B, 5, '2026-05-20T10:05:00Z') as never);
    await enforcement(meter(TARGET_B, 5, '2026-05-20T10:06:00Z') as never);

    const stampB = rows.get(skOf(TARGET_B))!.enforcementPolicyArn as string | undefined;
    expect({
      spendB: rows.get(skOf(TARGET_B))!.spendUsd,
      stampBPolicyExists: stampB !== undefined && policies.has(stampB),
      attachedDenies: attachedDenies().length,
    }).toEqual({ spendB: 22, stampBPolicyExists: true, attachedDenies: 1 });
  }, 20_000);
});
