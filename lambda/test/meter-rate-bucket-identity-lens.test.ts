/**
 * Rate limits on identity-lens budgets (`principal#sso-user#<email>`,
 * `principal#sourceIdentity#<value>`) must be able to trigger.
 *
 * Enforcement sums the RateCounters buckets of the budget's own principal,
 * so for a lens budget it reads the buckets under the lens principal. The
 * meter must count each request under every lens principal whose budget
 * has rpm/tpm, once per request, beside the role principal's own bucket.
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
const TARGET = 'model#anthropic.claude-haiku-4-5';

const invocation = (requestId: string): BedrockInvocationLog => ({
  schemaType: 'ModelInvocationLog',
  timestamp: '2026-11-17T06:46:34Z',
  region: 'us-west-2',
  requestId,
  operation: 'Converse',
  modelId: 'us.anthropic.claude-haiku-4-5',
  input: { inputTokenCount: 100 },
  output: { outputTokenCount: 50 },
  identity: { arn: 'arn:aws:sts::111122223333:assumed-role/AWSReservedSSO_Dev_abc/alice' },
});

const invoke = (log: BedrockInvocationLog) => handler({
  'detail-type': 'bbg.bedrock-invocation',
  detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(log) },
});

let budgets: Map<string, Record<string, unknown>>;
let role: string;
let sso: string;
let src: string;
/** Markers already committed, as DynamoDB would hold them. */
let markers: Set<string>;

const putBudget = (principal: string, target: string, fields: Record<string, unknown>) => {
  budgets.set(`${principal} ${target}`, { principal, target, enabled: true, ...fields });
};

/** Transactions that committed (a marker collision cancels one). */
let committed: TransactWriteCommand[];

/** Requests added to RateCounters under `who`, from the transactions that committed. */
const bucketRequests = (who: string) => committed
  .flatMap((command) => command.input.TransactItems ?? [])
  .map((item) => item.Update)
  .filter((update) => update?.TableName === 'test-bbg-rate-counters' && update.Key?.principal === who)
  .reduce((sum, update) => sum + Number(update?.ExpressionAttributeValues?.[':one'] ?? 0), 0);

/** The RateCounters buckets written under `who`. */
const bucketsOf = (who: string) => committed
  .flatMap((command) => command.input.TransactItems ?? [])
  .map((item) => item.Update)
  .filter((update) => update?.TableName === 'test-bbg-rate-counters' && update.Key?.principal === who)
  .map((update) => String(update?.Key?.bucket));

let seq = 0;

beforeEach(() => {
  // Fresh principals per test keep the meter's budget-meta cache cold.
  seq += 1;
  role = `principal#arn:aws:iam::111122223333:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_Dev_${seq}`;
  sso = `principal#sso-user#alice${seq}@example.com`;
  src = `principal#sourceIdentity#svc-${seq}`;
  budgets = new Map();
  markers = new Set();
  committed = [];
  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof TransactWriteCommand) {
      // Honour the replay marker's condition like DynamoDB: a marker that
      // already exists cancels the whole transaction.
      const items = command.input.TransactItems ?? [];
      const ids = items.map((item) => item.Put?.Item?.id).filter(Boolean) as string[];
      if (ids.some((id) => markers.has(id))) {
        throw Object.assign(new Error('cancelled'), {
          name: 'TransactionCanceledException',
          CancellationReasons: items.map((item) => (item.Put ? { Code: 'ConditionalCheckFailed' } : { Code: 'None' })),
        });
      }
      for (const id of ids) markers.add(id);
      committed.push(command);
      return {};
    }
    if (command instanceof UpdateCommand) return {};
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input;
      if (TableName === process.env.IDENTITY_CACHE_TABLE) {
        return {
          Item: {
            requestId: Key?.requestId,
            principal: role,
            ssoUser: sso.replace('principal#sso-user#', ''),
            sourceIdentity: src.replace('principal#sourceIdentity#', ''),
          },
        };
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

describe('meter rate buckets for identity-lens budgets', () => {
  it('counts each request under an sso-user lens principal whose budget has rpm', async () => {
    putBudget(sso, TARGET, { limitUsd: 100, rpm: 3 });

    for (let i = 0; i < 4; i++) await invoke(invocation(`sso-${seq}-${i}`));

    expect(bucketRequests(sso)).toBe(4);
    // The role has no rate-limited budget, so it gets no bucket.
    expect(bucketRequests(role)).toBe(0);
    // A lens with no rate-limited budget gets none either.
    expect(bucketRequests(src)).toBe(0);
  });

  it('counts a lens wildcard rpm budget, beside the role bucket, once per request', async () => {
    putBudget(src, 'model#*', { limitUsd: 100, tpm: 1000 });
    putBudget(role, TARGET, { limitUsd: 100, rpm: 50 });

    for (let i = 0; i < 3; i++) await invoke(invocation(`src-${seq}-${i}`));

    expect(bucketRequests(src)).toBe(3);
    expect(bucketRequests(role)).toBe(3);
    expect(bucketRequests(sso)).toBe(0);
  });

  it('counts a request metered minutes after it ran in the current minute', async () => {
    // The lens rows of a log-first request are written when the CloudTrail
    // join lands; the request ran at 06:46:34 and is metered at 06:49:40.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-17T06:49:40Z'));
    try {
      putBudget(sso, TARGET, { limitUsd: 100, rpm: 3 });
      await invoke(invocation(`late-${seq}`));
    } finally {
      vi.useRealTimers();
    }
    expect(bucketsOf(sso)).toEqual(['1m#2026-11-17T06:49']);
  });

  it('keeps an event older than an hour in its own minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-17T08:00:00Z'));
    try {
      putBudget(sso, TARGET, { limitUsd: 100, rpm: 3 });
      await invoke(invocation(`old-${seq}`));
    } finally {
      vi.useRealTimers();
    }
    expect(bucketsOf(sso)).toEqual(['1m#2026-11-17T06:46']);
  });

  it('keeps a request metered within a minute in its own minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-17T06:47:10Z'));
    try {
      putBudget(sso, TARGET, { limitUsd: 100, rpm: 3 });
      await invoke(invocation(`prompt-${seq}`));
    } finally {
      vi.useRealTimers();
    }
    expect(bucketsOf(sso)).toEqual(['1m#2026-11-17T06:46']);
  });

  it('does not count a replayed request twice under the lens principal', async () => {
    putBudget(sso, TARGET, { limitUsd: 100, rpm: 3 });

    await invoke(invocation(`replay-${seq}`));
    await invoke(invocation(`replay-${seq}`));

    expect(bucketRequests(sso)).toBe(1);
  });
});
