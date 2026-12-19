/**
 * Tests for the sibling-stamp clear in POST /admin/budget/release.
 *
 * 1. The v1.9.0 wildcard release (`target=model#*`) when two model rows carry
 *    the one shared wildcard deny. Row 1's sibling clear removes row 2's
 *    stamp, so row 2's own guarded clear then fails its condition and the
 *    handler reports a concurrent re-enforcement that never happened.
 * 2. A re-enforcement of an unstamped sibling row that lands between the
 *    release's DeletePolicy and its sibling Query re-creates the same
 *    deterministic policy name; the sibling clear (`= :arn`) cannot tell it
 *    from the deleted one and removes its stamp, leaving an attached deny no
 *    spend row records.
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
const TARGET_C = 'model#anthropic.claude-haiku-4-5';
const skOf = (t: string) => `period#${PERIOD}#target#${t}`;

type Row = Record<string, unknown> & { sk: string; target: string; spendUsd: number; lastUpdated: string };

const rows = new Map<string, Row>();
const policies = new Map<string, Set<string>>();
let afterDelete: (() => Promise<void>) | undefined;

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
const attachedDenies = () => [...policies.entries()].filter(([, users]) => users.has('alice')).map(([arn]) => arn);
const stampsNaming = (arn: string) => [...rows.values()].filter((r) => r.enforcementPolicyArn === arn).map((r) => r.target);

beforeEach(() => {
  iamMock.reset();
  ddbMock.reset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date('2026-05-20T10:00:00Z'));
  rows.clear();
  policies.clear();
  afterDelete = undefined;
  for (const target of [TARGET_A, TARGET_B, TARGET_C]) {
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
  // Honour every RunningSpend Query shape the release and enforcement use.
  ddbMock.on(QueryCommand).callsFake(async (i: {
    TableName: string;
    KeyConditionExpression: string;
    FilterExpression?: string;
    ExpressionAttributeValues: Record<string, unknown>;
  }) => {
    if (i.TableName !== process.env.RUNNING_SPEND_TABLE) return { Items: [] };
    const v = i.ExpressionAttributeValues;
    let items = [...rows.values()].filter((r) => r.principal === v[':p']);
    if (i.KeyConditionExpression.includes('begins_with(sk, :s)')) {
      items = items.filter((r) => r.sk.startsWith(String(v[':s'])));
    }
    const f = i.FilterExpression ?? '';
    if (f.includes('attribute_exists(enforcementPolicyArn)')) items = items.filter((r) => r.enforcementPolicyArn);
    if (f.startsWith('begins_with(target, :t)')) items = items.filter((r) => r.target.startsWith(String(v[':t'])));
    else if (f.startsWith('target = :t')) items = items.filter((r) => r.target === v[':t']);
    if (f.includes('enforcementPolicyArn = :arn')) items = items.filter((r) => r.enforcementPolicyArn === v[':arn']);
    return { Items: items.map((r) => ({ ...r })) };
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
    const hook = afterDelete;
    afterDelete = undefined;
    if (hook) await hook();
    return {};
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('release sibling clear', () => {
  it('a model#* release of a deny stamped on two rows reports released: true', async () => {
    const enforcement = (await import('../src/enforcement/index.js')).handler;
    const budgets = (await import('../src/api/budgets/index.js')).handler;

    await enforcement(meter(TARGET_A, 12, '2026-05-20T10:00:01Z') as never);
    // An in-flight request on model B lands after the deny: the summed
    // spend is over the wildcard limit, so B stamps the same shared deny.
    await enforcement(meter(TARGET_B, 1, '2026-05-20T10:00:02Z') as never);
    const shared = rows.get(skOf(TARGET_A))!.enforcementPolicyArn as string;
    expect(rows.get(skOf(TARGET_B))!.enforcementPolicyArn).toBe(shared);

    const r = (await budgets(releaseEvent('model#*'))) as { statusCode: number; body: string };
    expect(stampsNaming(shared)).toEqual([]);
    expect(attachedDenies()).toEqual([]);
    expect({ status: r.statusCode, body: JSON.parse(r.body) }).toMatchObject({
      status: 200,
      body: { released: true },
    });
  }, 30_000);

  it('does not clear the stamp of a deny re-applied on another row during the release', async () => {
    const enforcement = (await import('../src/enforcement/index.js')).handler;
    const budgets = (await import('../src/api/budgets/index.js')).handler;

    await enforcement(meter(TARGET_A, 12, '2026-05-20T10:00:01Z') as never);
    const shared = rows.get(skOf(TARGET_A))!.enforcementPolicyArn as string;
    expect(attachedDenies()).toEqual([shared]);

    // A delayed log for model C (unstamped, summed spend still over the
    // limit) is enforced right after the release deleted the shared policy,
    // before the release's sibling Query.
    afterDelete = async () => {
      await enforcement(meter(TARGET_C, 1, '2026-05-20T10:05:00Z') as never);
    };
    await budgets(releaseEvent(TARGET_A));

    // Whatever deny is attached must be named by some spend row, or no
    // release or rollover can ever find it.
    const unrecorded = attachedDenies().filter((arn) => stampsNaming(arn).length === 0);
    expect(unrecorded).toEqual([]);
  }, 30_000);

});
