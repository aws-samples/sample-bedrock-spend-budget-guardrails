/**
 * Tests for the sibling-stamp clear and the stamped-deny re-attach around
 * POST /admin/budget/release, on a `model#*` budget whose deny is stamped on
 * two of the principal's model rows (common now that a wildcard budget
 * compares the summed spend: every other model row updated after the deny is
 * breached too).
 *
 * In-memory RunningSpend and IAM, real enforcement and budgets handlers.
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
const rows = new Map<string, Row>();
const policies = new Map<string, Set<string>>();
const captured: string[] = [];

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
const attachedDenies = () => [...policies.entries()].filter(([, u]) => u.has('alice')).map(([arn]) => arn);
const stamps = () => [...rows.values()].map((r) => r.enforcementPolicyArn).filter(Boolean) as string[];

// Hooks a test sets to interleave the two Lambdas.
let onListEntities: ((arn: string, exists: boolean) => Promise<void>) | undefined;
let onDeletePolicy: ((arn: string) => Promise<void>) | undefined;

beforeEach(() => {
  iamMock.reset();
  ddbMock.reset();
  rows.clear();
  policies.clear();
  captured.length = 0;
  onListEntities = undefined;
  onDeletePolicy = undefined;
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date('2026-05-20T10:00:00Z'));
  for (const target of [TARGET_A, TARGET_B]) {
    rows.set(skOf(target), {
      principal: PRINCIPAL, sk: skOf(target), period: PERIOD, target, spendUsd: 0,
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
  // Honours the three Query shapes in play: enforcement's
  // `begins_with(sk, :s)`, release's `target = :t` / `begins_with(target, :t)`
  // + attribute_exists filter, and the sibling `enforcementPolicyArn = :arn`.
  ddbMock.on(QueryCommand).callsFake(async (i: {
    TableName: string;
    KeyConditionExpression: string;
    FilterExpression?: string;
    ExpressionAttributeValues: Record<string, unknown>;
  }) => {
    if (i.TableName !== process.env.RUNNING_SPEND_TABLE) return { Items: [] };
    const v = i.ExpressionAttributeValues;
    const f = i.FilterExpression ?? '';
    const items = [...rows.values()]
      .filter((r) => r.principal === v[':p'])
      .filter((r) => (':s' in v ? r.sk.startsWith(String(v[':s'])) : true))
      .filter((r) => (f.includes('attribute_exists(enforcementPolicyArn)') ? Boolean(r.enforcementPolicyArn) : true))
      .filter((r) => (f.startsWith('target = :t') ? r.target === v[':t'] : true))
      .filter((r) => (f.startsWith('begins_with(target, :t)') ? String(r.target).startsWith(String(v[':t'])) : true))
      .filter((r) => (f.includes('enforcementPolicyArn = :arn') ? r.enforcementPolicyArn === v[':arn'] : true))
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
    const exists = policies.has(i.PolicyArn);
    if (onListEntities) await onListEntities(i.PolicyArn, exists);
    if (!exists) throw noSuchEntity();
    const users = policies.get(i.PolicyArn)!;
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
    if (onDeletePolicy) await onDeletePolicy(i.PolicyArn);
    return {};
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const load = async () => {
  const { metrics } = await import('../src/shared/powertools.js');
  vi.spyOn(metrics, 'publishStoredMetrics').mockImplementation(() => metrics);
  const addMetric = metrics.addMetric.bind(metrics);
  vi.spyOn(metrics, 'addMetric').mockImplementation((name, unit, value) => {
    captured.push(name);
    return addMetric(name, unit, value);
  });
  const enforcement = (await import('../src/enforcement/index.js')).handler;
  const budgets = (await import('../src/api/budgets/index.js')).handler;
  return { enforcement, budgets };
};

/** A over the limit, then one more request on B: both rows carry the one wildcard deny. */
const twoStampedRows = async (enforcement: (e: never) => Promise<unknown>) => {
  await enforcement(meter(TARGET_A, 12, '2026-05-20T10:00:01Z') as never);
  await enforcement(meter(TARGET_B, 1, '2026-05-20T10:00:02Z') as never);
  const shared = rows.get(skOf(TARGET_A))!.enforcementPolicyArn as string;
  expect(rows.get(skOf(TARGET_B))!.enforcementPolicyArn).toBe(shared);
  expect(attachedDenies()).toEqual([shared]);
  return shared;
};

describe('release of a model#* budget whose deny is stamped on two rows', () => {
  it('reports the release as done when nothing re-enforced during it', async () => {
    const { enforcement, budgets } = await load();
    const shared = await twoStampedRows(enforcement);

    const r = (await budgets(releaseEvent('model#*'))) as { statusCode: number; body: string };
    expect({
      status: r.statusCode,
      body: JSON.parse(r.body),
      stamps: stamps(),
      attached: attachedDenies(),
    }).toEqual({
      status: 200,
      body: { released: true, policyArn: shared },
      stamps: [],
      attached: [],
    });
  }, 20_000);

});
