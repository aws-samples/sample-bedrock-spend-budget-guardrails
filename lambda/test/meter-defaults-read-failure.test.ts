/**
 * Default-deny baseline: with the defaults row enabled, the meter
 * materializes a default budget for every principal × target that has no
 * budget yet. A failed read of the defaults row (throttle, timeout, network
 * error) must not be remembered: the next invocation, for the same or for a
 * different principal, reads the defaults row again and materializes the
 * default budget.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { GetRoleCommand, IAMClient } from '@aws-sdk/client-iam';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import type { BedrockInvocationLog } from '../src/meter/index.js';
import { ddb } from '../src/shared/ddb.js';
import { DEFAULTS_PRINCIPAL, DEFAULTS_TARGET } from '../src/shared/defaults.js';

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
process.env.RATE_COUNTERS_TABLE = 'test-bbg-rate-counters';
const { handler: meter } = await import('../src/meter/index.js');

const ACCOUNT = '111122223333';
const MODEL = 'anthropic.claude-sonnet-4-6';
const TARGET = `model#${MODEL}`;

const sessionArn = (role: string) => `arn:aws:sts::${ACCOUNT}:assumed-role/${role}/worker`;
const principalOf = (role: string) => `principal#arn:aws:iam::${ACCOUNT}:role/${role}`;

const log = (role: string, requestId: string): BedrockInvocationLog => ({
  schemaType: 'ModelInvocationLog',
  timestamp: '2026-11-17T06:46:34Z',
  region: 'us-west-2',
  requestId,
  operation: 'Converse',
  modelId: MODEL,
  input: { inputTokenCount: 1200 },
  output: { outputTokenCount: 300 },
  identity: { arn: sessionArn(role) },
});

const remote = (l: BedrockInvocationLog) => ({
  'detail-type': 'bbg.bedrock-invocation',
  detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(l) },
});

const budgetKey = (principal: unknown, target: unknown) => `${String(principal)}|${String(target)}`;

const tables = new Map<string, Map<string, Record<string, unknown>>>();
const table = (name: string | undefined) => {
  const k = name ?? '';
  if (!tables.has(k)) tables.set(k, new Map());
  return tables.get(k)!;
};
const budgets = () => table(process.env.BUDGETS_TABLE);
const dedup = new Set<string>();
let failDefaultsReads = 0;

beforeEach(() => {
  tables.clear();
  dedup.clear();
  failDefaultsReads = 0;
  budgets().set(budgetKey(DEFAULTS_PRINCIPAL, DEFAULTS_TARGET), {
    principal: DEFAULTS_PRINCIPAL,
    target: DEFAULTS_TARGET,
    enabled: true,
    limitUsd: 50,
    rpm: 2,
  });
  vi.spyOn(EventBridgeClient.prototype, 'send').mockResolvedValue({ FailedEntryCount: 0 } as never);
  vi.spyOn(IAMClient.prototype, 'send').mockImplementation((async (command: unknown) => {
    if (command instanceof GetRoleCommand) {
      return { Role: { Arn: `arn:aws:iam::${ACCOUNT}:role/${command.input.RoleName}` } };
    }
    return { Tags: [] };
  }) as never);
  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof TransactWriteCommand) {
      const items = command.input.TransactItems!;
      const reasons = items.map((item) =>
        item.Put && dedup.has(item.Put.Item!.id as string) ? 'ConditionalCheckFailed' : 'None');
      if (reasons.includes('ConditionalCheckFailed')) {
        throw Object.assign(new Error('cancelled'), {
          name: 'TransactionCanceledException',
          CancellationReasons: reasons.map((Code) => ({ Code })),
        });
      }
      for (const item of items) if (item.Put) dedup.add(item.Put.Item!.id as string);
      return {};
    }
    if (command instanceof PutCommand) {
      const { TableName, Item, ConditionExpression } = command.input;
      if (TableName === process.env.BUDGETS_TABLE) {
        const key = budgetKey(Item!.principal, Item!.target);
        if (ConditionExpression === 'attribute_not_exists(principal)' && budgets().has(key)) {
          throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
        }
        budgets().set(key, Item!);
        return {};
      }
      table(TableName).set(Item!.requestId as string, Item!);
      return {};
    }
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input;
      if (TableName === process.env.BUDGETS_TABLE) {
        if (failDefaultsReads > 0 && Key!.principal === DEFAULTS_PRINCIPAL && Key!.target === DEFAULTS_TARGET) {
          failDefaultsReads -= 1;
          throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
        }
        const item = budgets().get(budgetKey(Key!.principal, Key!.target));
        return item ? { Item: item } : {};
      }
      const item = Key?.requestId ? table(TableName).get(Key.requestId as string) : undefined;
      return item ? { Item: item } : {};
    }
    return {};
  }) as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const sourceOf = (role: string) => budgets().get(budgetKey(principalOf(role), TARGET))?.source;

describe('default budget materialization when the defaults row read fails', () => {
  // The meter's defaults and budget caches live 5 minutes; each case runs an hour apart.
  it('materializes a default budget for a new principal when the defaults read succeeds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    await meter(remote(log('ControlRole', 'c-1')));
    expect(sourceOf('ControlRole')).toBe('default');
  });

  it('materializes default budgets on the next invocations after one failed defaults read', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2030-01-01T01:00:00Z'));
    failDefaultsReads = 1;
    // The invocation that hits the failed read may fail (Lambda retries it).
    await meter(remote(log('FirstRole', 'r-1'))).catch(() => undefined);
    expect(failDefaultsReads).toBe(0);
    await meter(remote(log('SecondRole', 'r-2')));
    await meter(remote(log('FirstRole', 'r-3')));
    expect({ second: sourceOf('SecondRole'), first: sourceOf('FirstRole') })
      .toEqual({ second: 'default', first: 'default' });
  });
});
