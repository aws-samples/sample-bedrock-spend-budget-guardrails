/**
 * A request whose invocation log beats CloudTrail is keyed from the log's STS
 * session ARN, with the role path read from IAM. These cases cover the reads
 * that can fail, and a replay of the same log after CloudTrail has landed
 * (routine since the meter fails a batch on any error so Lambda retries it):
 * the request must be counted on one primary row, under its budget key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { GetRoleCommand, IAMClient } from '@aws-sdk/client-iam';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import type { EventBridgeEvent } from 'aws-lambda';
import type { BedrockInvocationLog } from '../src/meter/index.js';
import { canonicalize, type CloudTrailUserIdentity } from '../src/shared/arn.js';
import { ddb } from '../src/shared/ddb.js';
import { metrics } from '../src/shared/powertools.js';

vi.mock('../src/shared/ddb.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/shared/ddb.js')>(),
  ddb: { send: vi.fn() },
}));

const HOME = '111122223333';
const MEMBER = '444455556666';

process.env.RUNNING_SPEND_TABLE = 'test-bbg-running-spend';
process.env.METER_DEDUP_TABLE = 'test-bbg-meter-dedup';
process.env.IDENTITY_CACHE_TABLE = 'test-bbg-identity-cache';
process.env.PENDING_METER_TABLE = 'test-bbg-pending-meter';
process.env.PRINCIPALS_SEEN_TABLE = 'test-bbg-principals-seen';
process.env.AGENT_SESSIONS_TABLE = 'test-bbg-agent-sessions';
process.env.PRICING_TABLE = 'test-bbg-pricing';
process.env.BUDGETS_TABLE = 'test-bbg-budgets';
process.env.AWS_ACCOUNT_ID = HOME;
const { handler: meter } = await import('../src/meter/index.js');
const { handler: identityCache } = await import('../src/identity-cache/index.js');

const sessionArn = (acct: string, role: string) =>
  `arn:aws:sts::${acct}:assumed-role/${role}/worker`;

const userIdentity = (acct: string, role: string, roleArn: string): CloudTrailUserIdentity => ({
  type: 'AssumedRole',
  arn: sessionArn(acct, role),
  principalId: 'AROAEXAMPLE:worker',
  accountId: acct,
  sessionContext: { sessionIssuer: { type: 'Role', arn: roleArn, userName: role } },
});

const log = (acct: string, role: string, requestId: string): BedrockInvocationLog => ({
  schemaType: 'ModelInvocationLog',
  timestamp: '2026-11-17T06:46:34Z',
  region: 'us-west-2',
  requestId,
  operation: 'Converse',
  modelId: 'anthropic.claude-sonnet-4-6',
  input: { inputTokenCount: 1200 },
  output: { outputTokenCount: 300 },
  identity: { arn: sessionArn(acct, role) },
});

const cloudTrail = (ui: CloudTrailUserIdentity, requestId: string) => ({
  'detail-type': 'AWS API Call via CloudTrail',
  detail: {
    eventVersion: '1.09',
    eventTime: '2026-11-17T06:46:33Z',
    eventSource: 'bedrock.amazonaws.com',
    eventName: 'Converse',
    awsRegion: 'us-west-2',
    requestID: requestId,
    userIdentity: ui,
    requestParameters: { modelId: 'anthropic.claude-sonnet-4-6' },
  },
}) as unknown as EventBridgeEvent<'AWS API Call via CloudTrail', never>;

const deliver = (l: BedrockInvocationLog) => meter({
  'detail-type': 'bbg.bedrock-invocation',
  detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(l) },
});

const tables = new Map<string, Map<string, Record<string, unknown>>>();
const table = (name: string | undefined) => {
  const key = name ?? '';
  if (!tables.has(key)) tables.set(key, new Map());
  return tables.get(key)!;
};
/** Primary model-row commits whose markers were all accepted. */
let committedPrimary: Array<{ principal: string; requestId: string }> = [];
let failPendingPutOnce = false;
let getRole: (roleName: string) => unknown;
let assumeRole: (roleArn: string) => unknown;
let assumedRoleArns: string[] = [];

beforeEach(() => {
  tables.clear();
  committedPrimary = [];
  failPendingPutOnce = false;
  assumedRoleArns = [];
  assumeRole = () => ({
    Credentials: {
      AccessKeyId: 'AKIAEXAMPLE',
      SecretAccessKey: 'secret',
      SessionToken: 'token',
      Expiration: new Date(Date.now() + 3600_000),
    },
  });
  vi.spyOn(EventBridgeClient.prototype, 'send').mockResolvedValue({ FailedEntryCount: 0 } as never);
  vi.spyOn(STSClient.prototype, 'send').mockImplementation((async (command: unknown) => {
    if (command instanceof AssumeRoleCommand) {
      assumedRoleArns.push(command.input.RoleArn!);
      return assumeRole(command.input.RoleArn!);
    }
    return {};
  }) as never);
  vi.spyOn(IAMClient.prototype, 'send').mockImplementation((async (command: unknown) => {
    if (command instanceof GetRoleCommand) return getRole(command.input.RoleName!);
    return { Tags: [] };
  }) as never);
  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof PutCommand) {
      const { TableName, Item } = command.input;
      if (TableName === process.env.PENDING_METER_TABLE && failPendingPutOnce) {
        failPendingPutOnce = false;
        throw Object.assign(new Error('Throughput exceeded'), {
          name: 'ProvisionedThroughputExceededException',
        });
      }
      table(TableName).set(Item!.requestId as string, Item!);
      return {};
    }
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input;
      const item = Key?.requestId ? table(TableName).get(Key.requestId as string) : undefined;
      return item ? { Item: item } : {};
    }
    if (command instanceof DeleteCommand) {
      const { TableName, Key } = command.input;
      if (Key?.requestId) table(TableName).delete(Key.requestId as string);
      return {};
    }
    if (command instanceof TransactWriteCommand) {
      // Every conditional marker Put in the transaction must be new, as in
      // DynamoDB; otherwise the whole transaction is cancelled.
      const items = command.input.TransactItems!;
      const dedup = table(process.env.METER_DEDUP_TABLE);
      const codes = items.map((item) =>
        item.Put && dedup.has(item.Put.Item!.id as string) ? 'ConditionalCheckFailed' : 'None');
      if (codes.includes('ConditionalCheckFailed')) {
        throw Object.assign(new Error('cancelled'), {
          name: 'TransactionCanceledException',
          CancellationReasons: codes.map((Code) => ({ Code })),
        });
      }
      for (const item of items) if (item.Put) dedup.set(item.Put.Item!.id as string, {});
      const spend = items.find((item) => item.Update)!.Update!;
      const isLens = spend.ExpressionAttributeValues?.[':ilens'] !== undefined;
      const sk = spend.Key!.sk as string;
      if (!isLens && sk.includes('#target#model#')) {
        committedPrimary.push({
          principal: spend.Key!.principal as string,
          requestId: (items[0].Put!.Item!.id as string).split('|').pop()!,
        });
      }
      return {};
    }
    return {};
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const budgetKey = (acct: string, role: string, roleArn: string) =>
  canonicalize(userIdentity(acct, role, roleArn)).principal;

describe('meter key for a log that arrives before CloudTrail', () => {
  it('retries a throttled GetRole and counts the request once, on the budget key', async () => {
    const role = 'ThrottledPathRole';
    const roleArn = `arn:aws:iam::${HOME}:role/team/ml/${role}`;
    const requestId = 'req-throttle-replay';
    let calls = 0;
    getRole = () => {
      calls++;
      if (calls === 1) throw Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
      return { Role: { RoleName: role, Arn: roleArn } };
    };

    await expect(deliver(log(HOME, role, requestId))).rejects.toThrow();
    await identityCache(cloudTrail(userIdentity(HOME, role, roleArn), requestId));
    await deliver(log(HOME, role, requestId));

    expect(committedPrimary.filter((r) => r.requestId === requestId).map((r) => r.principal))
      .toEqual([budgetKey(HOME, role, roleArn)]);
  });

  it("reads a member account's role path through its bbg-meter-reader role", async () => {
    const role = 'MemberPathRole';
    const roleArn = `arn:aws:iam::${MEMBER}:role/team/ml/${role}`;
    const requestId = 'req-member-path';
    getRole = () => ({ Role: { RoleName: role, Arn: roleArn } });

    await deliver(log(MEMBER, role, requestId));
    await identityCache(cloudTrail(userIdentity(MEMBER, role, roleArn), requestId));

    expect(assumedRoleArns).toContain(`arn:aws:iam::${MEMBER}:role/bbg-meter-reader`);
    expect(committedPrimary.filter((r) => r.requestId === requestId).map((r) => r.principal))
      .toEqual([budgetKey(MEMBER, role, roleArn)]);
  });

  it('counts MeterIdentityKeyFallback only when the role path could not be read', async () => {
    const addMetric = vi.spyOn(metrics, 'addMetric');
    const fallbacks = () =>
      addMetric.mock.calls.filter(([name]) => name === 'MeterIdentityKeyFallback').length;
    // A role with no path: GetRole answers, and its key equals the path-less one.
    getRole = (name) => ({ Role: { RoleName: name, Arn: `arn:aws:iam::${HOME}:role/${name}` } });
    await deliver(log(HOME, 'NoPathRole', 'req-no-path-1'));
    await deliver(log(HOME, 'NoPathRole', 'req-no-path-2'));
    expect(fallbacks()).toBe(0);
    // An unreadable role: counted on the lookup and on the cached answer.
    getRole = () => {
      throw Object.assign(new Error('not authorized'), { name: 'AccessDenied' });
    };
    await deliver(log(HOME, 'HiddenRole', 'req-hidden-1'));
    await deliver(log(HOME, 'HiddenRole', 'req-hidden-2'));
    expect(fallbacks()).toBe(2);
  });

  it('counts the request once when the role path cannot be read and the log is replayed after CloudTrail', async () => {
    const role = 'UnreadablePathRole';
    const roleArn = `arn:aws:iam::${MEMBER}:role/team/ml/${role}`;
    const requestId = 'req-member-redrive';
    // A member whose bbg-meter-reader role predates the GetRole grant.
    getRole = () => {
      throw Object.assign(new Error('not authorized'), { name: 'AccessDenied' });
    };

    failPendingPutOnce = true;
    await expect(deliver(log(MEMBER, role, requestId))).rejects.toThrow();
    await identityCache(cloudTrail(userIdentity(MEMBER, role, roleArn), requestId));
    await deliver(log(MEMBER, role, requestId));

    expect(committedPrimary.filter((r) => r.requestId === requestId)).toHaveLength(1);
  });
});
