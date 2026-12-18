/**
 * Rate buckets must count every request a wildcard rpm/tpm budget covers.
 *
 * Enforcement evaluates both the exact `model#<id>` budget and the
 * `model#*` wildcard for every spend row, and checks the wildcard's rpm/tpm
 * against the principal's per-minute RateCounters buckets. Those buckets are
 * only ever written by the meter. If the meter skips the bucket write for a
 * request that the wildcard's rate limit covers, the wildcard's rpm deny can
 * never fire for that model, however fast the principal calls it.
 *
 * A common setup is a USD cap on one expensive model plus a fleet-wide
 * `model#*` rpm cap that stops runaway loops on any model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GetCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { BedrockInvocationLog } from '../src/meter/index.js';
import { ddb } from '../src/shared/ddb.js';

vi.mock('../src/shared/ddb.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/shared/ddb.js')>(),
  ddb: { send: vi.fn() },
}));

process.env.RUNNING_SPEND_TABLE = 'test-bbg-running-spend';
process.env.METER_DEDUP_TABLE = 'test-bbg-meter-dedup';
process.env.IDENTITY_CACHE_TABLE = 'test-bbg-identity-cache';
process.env.PRICING_TABLE = 'test-bbg-pricing';
process.env.BUDGETS_TABLE = 'test-bbg-budgets';
process.env.RATE_COUNTERS_TABLE = 'test-bbg-rate-counters';
const { handler } = await import('../src/meter/index.js');

const PRICING = { inputPer1k: 0.011, outputPer1k: 0.055 };

const invocation = (requestId: string, modelId: string): BedrockInvocationLog => ({
  schemaType: 'ModelInvocationLog',
  timestamp: '2026-11-17T06:46:34Z',
  region: 'us-west-2',
  requestId,
  operation: 'Converse',
  modelId,
  input: { inputTokenCount: 100 },
  output: { outputTokenCount: 50 },
  identity: { arn: 'arn:aws:sts::111122223333:assumed-role/AgentRole/session' },
});

const invoke = (log: BedrockInvocationLog) => handler({
  'detail-type': 'bbg.bedrock-invocation',
  detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(log) },
});

/** Budgets table contents, keyed by `${principal} ${target}`. */
let budgets: Map<string, Record<string, unknown>>;
let principal: string;

const putBudget = (target: string, fields: Record<string, unknown>) => {
  budgets.set(`${principal} ${target}`, { principal, target, enabled: true, ...fields });
};

/** RateCounters ADDs the meter sent, per principal. */
// The rate-bucket ADD commits in a transaction with its replay marker.
const rateUpdates = () => vi.mocked(ddb.send).mock.calls
  .map(([command]) => command)
  .filter((command): command is TransactWriteCommand => command instanceof TransactWriteCommand)
  .flatMap((command) => command.input.TransactItems ?? [])
  .map((item) => item.Update)
  .filter((update) => update?.TableName === 'test-bbg-rate-counters');

const rateBucketRequests = (who: string) => rateUpdates()
  .filter((update) => update?.Key?.principal === who)
  .reduce((sum, update) => sum + Number(update?.ExpressionAttributeValues?.[':one'] ?? 0), 0);

const spendCommits = () => vi.mocked(ddb.send).mock.calls
  .filter(([command]) => command instanceof TransactWriteCommand
    && (command.input.TransactItems ?? []).some((item) => item.Update?.TableName === 'test-bbg-running-spend'))
  .length;

let roleSeq = 0;

beforeEach(() => {
  // A fresh principal per test keeps the meter's budget-meta cache cold.
  roleSeq += 1;
  principal = `principal#arn:aws:iam::111122223333:role/AgentRole${roleSeq}`;
  budgets = new Map();
  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof TransactWriteCommand) return {};
    if (command instanceof UpdateCommand) return {};
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input;
      if (TableName === process.env.IDENTITY_CACHE_TABLE) {
        return { Item: { requestId: Key?.requestId, principal } };
      }
      if (TableName === process.env.PRICING_TABLE) return { Item: { model: Key?.model, ...PRICING } };
      if (TableName === process.env.BUDGETS_TABLE) {
        const item = budgets.get(`${String(Key?.principal)} ${String(Key?.target)}`);
        return item ? { Item: item } : {};
      }
    }
    return {};
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('meter rate buckets under a model#* rpm budget', () => {
  it('counts requests to a model covered only by the wildcard rpm budget', async () => {
    putBudget('model#*', { limitUsd: 1000, rpm: 5 });

    for (let i = 0; i < 8; i++) await invoke(invocation(`wild-only-${i}`, 'us.openai.gpt-6-astra'));

    expect(spendCommits()).toBe(8);
    expect(rateBucketRequests(principal)).toBe(8);
  });

  it('still counts requests to a model that also has its own USD-only budget', async () => {
    putBudget('model#*', { limitUsd: 1000, rpm: 5 });
    putBudget('model#openai.gpt-6-astra', { limitUsd: 50 });

    for (let i = 0; i < 8; i++) await invoke(invocation(`usd-exact-${i}`, 'us.openai.gpt-6-astra'));

    expect(spendCommits()).toBe(8);
    // Enforcement checks the model#* rpm (5) against these buckets for every
    // spend row on this model, so all 8 requests must be in them.
    expect(rateBucketRequests(principal)).toBe(8);
  });
});
