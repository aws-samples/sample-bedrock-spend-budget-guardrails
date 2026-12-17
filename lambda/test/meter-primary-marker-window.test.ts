/**
 * The primary replay marker must not depend on the period. A row's period
 * comes from the ROW principal's budget window (`lookupBudgetMeta`), so when
 * the log-ARN fallback key (no budget: monthly) and the CloudTrail key (a
 * daily budget) resolve to different windows, their primary rows have
 * different sks, and a marker keyed by sk would miss the cross-key replay.
 *
 * The fallback here is the definitive one: GetRole answers NoSuchEntity
 * (e.g. a member role read before its stack got iam:GetRole).
 *
 * Asserted: one primary row for the request.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { GetRoleCommand, IAMClient } from '@aws-sdk/client-iam';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import type { EventBridgeEvent } from 'aws-lambda';
import type { BedrockInvocationLog } from '../src/meter/index.js';
import { ddb } from '../src/shared/ddb.js';

vi.mock('../src/shared/ddb.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/shared/ddb.js')>(),
  ddb: { send: vi.fn() },
}));

process.env.RUNNING_SPEND_TABLE = 'test-bbg-running-spend';
process.env.METER_DEDUP_TABLE = 'test-bbg-meter-dedup';
process.env.IDENTITY_CACHE_TABLE = 'test-bbg-identity-cache';
process.env.PENDING_METER_TABLE = 'test-bbg-pending-meter';
process.env.PRINCIPALS_SEEN_TABLE = 'test-bbg-principals-seen';
process.env.AGENT_SESSIONS_TABLE = 'test-bbg-agent-sessions';
process.env.PRICING_TABLE = 'test-bbg-pricing';
process.env.BUDGETS_TABLE = 'test-bbg-budgets';
const { handler: meter } = await import('../src/meter/index.js');
const { handler: identityCache } = await import('../src/identity-cache/index.js');

const ACCOUNT = '111122223333';
const ROLE_NAME = 'DailyBudgetRole';
const ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/team/ml/${ROLE_NAME}`;
const SESSION_ARN = `arn:aws:sts::${ACCOUNT}:assumed-role/${ROLE_NAME}/worker`;
const BUDGET_PRINCIPAL = `principal#${ROLE_ARN}`;
const MODEL = 'anthropic.claude-sonnet-4-6';

const log = (requestId: string): BedrockInvocationLog => ({
  schemaType: 'ModelInvocationLog',
  timestamp: '2026-11-17T06:46:34Z',
  region: 'us-west-2',
  requestId,
  operation: 'Converse',
  modelId: MODEL,
  input: { inputTokenCount: 1200 },
  output: { outputTokenCount: 300 },
  identity: { arn: SESSION_ARN },
});

const cloudTrail = (requestId: string) => ({
  'detail-type': 'AWS API Call via CloudTrail',
  detail: {
    eventVersion: '1.09',
    eventTime: '2026-11-17T06:46:33Z',
    eventSource: 'bedrock.amazonaws.com',
    eventName: 'Converse',
    awsRegion: 'us-west-2',
    requestID: requestId,
    userIdentity: {
      type: 'AssumedRole',
      arn: SESSION_ARN,
      principalId: 'AROAEXAMPLE:worker',
      accountId: ACCOUNT,
      sessionContext: { sessionIssuer: { type: 'Role', arn: ROLE_ARN, userName: ROLE_NAME } },
    },
    requestParameters: { modelId: MODEL },
  },
}) as unknown as EventBridgeEvent<'AWS API Call via CloudTrail', never>;

const remote = (l: BedrockInvocationLog) => ({
  'detail-type': 'bbg.bedrock-invocation',
  detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(l) },
});

const tables = new Map<string, Map<string, Record<string, unknown>>>();
const table = (name: string | undefined) => {
  const k = name ?? '';
  if (!tables.has(k)) tables.set(k, new Map());
  return tables.get(k)!;
};
const dedup = new Set<string>();
let committedPrimary: Array<{ principal: string; sk: string }>;
let failNextPendingPut: boolean;

beforeEach(() => {
  tables.clear();
  dedup.clear();
  committedPrimary = [];
  failNextPendingPut = false;
  vi.spyOn(EventBridgeClient.prototype, 'send').mockResolvedValue({ FailedEntryCount: 0 } as never);
  vi.spyOn(IAMClient.prototype, 'send').mockImplementation((async (command: unknown) => {
    if (command instanceof GetRoleCommand) {
      throw Object.assign(new Error('not found'), { name: 'NoSuchEntityException' });
    }
    return { Tags: [] };
  }) as never);
  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof TransactWriteCommand) {
      const items = command.input.TransactItems!;
      const spend = items.find((item) => item.Update)!;
      const reasons = items.map((item) =>
        item.Put && dedup.has(item.Put.Item!.id as string) ? 'ConditionalCheckFailed' : 'None');
      if (reasons.includes('ConditionalCheckFailed')) {
        throw Object.assign(new Error('cancelled'), {
          name: 'TransactionCanceledException',
          CancellationReasons: reasons.map((Code) => ({ Code })),
        });
      }
      for (const item of items) if (item.Put) dedup.add(item.Put.Item!.id as string);
      if (spend.Update!.ExpressionAttributeValues?.[':ilens'] === undefined) {
        committedPrimary.push({
          principal: spend.Update!.Key!.principal as string,
          sk: spend.Update!.Key!.sk as string,
        });
      }
      return {};
    }
    if (command instanceof PutCommand) {
      const { TableName, Item } = command.input;
      if (TableName === process.env.PENDING_METER_TABLE && failNextPendingPut) {
        failNextPendingPut = false;
        throw Object.assign(new Error('Rate exceeded'), { name: 'ProvisionedThroughputExceededException' });
      }
      table(TableName).set(Item!.requestId as string, Item!);
      return {};
    }
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input;
      // The CloudTrail-key principal has a daily budget on this model.
      if (TableName === process.env.BUDGETS_TABLE) {
        return Key?.principal === BUDGET_PRINCIPAL && Key?.target === `model#${MODEL}`
          ? { Item: { principal: BUDGET_PRINCIPAL, target: `model#${MODEL}`, window: 'daily', limitUsd: 10, enabled: true } }
          : {};
      }
      const item = Key?.requestId ? table(TableName).get(Key.requestId as string) : undefined;
      return item ? { Item: item } : {};
    }
    return {};
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('primary replay marker across keys with different budget windows', () => {
  it('counts the request on one primary row when the two keys have different windows', async () => {
    const requestId = 'req-window-split';

    // 1st delivery: GetRole NoSuchEntity → fallback key (no budget → monthly)
    // → primary committed → PendingMeter Put throttled → handler throws.
    failNextPendingPut = true;
    await expect(meter(remote(log(requestId)))).rejects.toThrow();

    await identityCache(cloudTrail(requestId));

    // Lambda async retry: identity now hits the CloudTrail key (daily budget).
    await meter(remote(log(requestId)));

    expect(committedPrimary.map((c) => c.principal)).toEqual([committedPrimary[0].principal]);
  });
});
