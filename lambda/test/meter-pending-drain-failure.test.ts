/**
 * A parked invocation survives a failed identity-arrived drain.
 *
 * When the CloudTrail join misses and the invocation log carries no identity,
 * the meter parks the payload in PendingMeter. identity-cache later writes the
 * IdentityCache row, sees the pending row and emits `bbg.identity-arrived`, and
 * the meter drains the row: it commits the spend and deletes the pending row.
 *
 * If the commit fails (a spend row hot enough to exhaust the TransactionConflict
 * retries, or a throttled read), the spend is not recorded and the pending row
 * is the only copy of the usage. The drain keeps the row and fails the
 * invocation, so EventBridge retries it (and sends it to the DLQ once the
 * retries run out).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeleteCommand, GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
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
process.env.PRICING_TABLE = 'test-bbg-pricing';
process.env.BUDGETS_TABLE = 'test-bbg-budgets';
const { handler } = await import('../src/meter/index.js');

const PRINCIPAL = 'principal#arn:aws:iam::111122223333:role/SomeAdminRole';
const MODEL = 'openai.gpt-6-astra';
const ASTRA_PRICING = { inputPer1k: 0.011, cacheWritePer1k: 0.01375, cacheReadPer1k: 0.0011, outputPer1k: 0.055 };

/** An invocation log with usage and no `identity` block, so the meter has to park it. */
const anonymousLog = (requestId: string): BedrockInvocationLog => ({
  schemaType: 'ModelInvocationLog',
  timestamp: '2026-11-17T06:46:34Z',
  region: 'us-west-2',
  requestId,
  operation: 'Converse',
  modelId: MODEL,
  input: { inputTokenCount: 1200 },
  output: { outputTokenCount: 300 },
});

const cancelled = (...codes: string[]) => Object.assign(new Error('Transaction cancelled'), {
  name: 'TransactionCanceledException',
  CancellationReasons: codes.map((Code) => ({ Code })),
});

/** In-memory tables keyed by `requestId` (IdentityCache, PendingMeter). */
const tables = new Map<string, Map<string, Record<string, unknown>>>();
const table = (name: string) => {
  if (!tables.has(name)) tables.set(name, new Map());
  return tables.get(name)!;
};
let committed: string[];
let transact: () => Promise<unknown>;
let pricingRead: () => Promise<unknown>;

beforeEach(() => {
  tables.clear();
  committed = [];
  transact = async () => ({});
  pricingRead = async () => ({ Item: { model: MODEL, ...ASTRA_PRICING } });
  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof TransactWriteCommand) {
      await transact();
      committed.push(command.input.TransactItems![0].Put!.Item!.id as string);
      return {};
    }
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input;
      if (TableName === process.env.PRICING_TABLE) {
        return Key?.model === MODEL ? pricingRead() : {};
      }
      return { Item: table(TableName!).get(Key?.requestId as string) };
    }
    if (command instanceof PutCommand) {
      const { TableName, Item } = command.input;
      table(TableName!).set(Item!.requestId as string, Item!);
      return {};
    }
    if (command instanceof DeleteCommand) {
      const { TableName, Key } = command.input;
      table(TableName!).delete(Key!.requestId as string);
      return {};
    }
    return {};
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const meterLog = (log: BedrockInvocationLog) => handler({
  'detail-type': 'bbg.bedrock-invocation',
  detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(log) },
});

const identityArrived = (requestId: string) => handler({
  'detail-type': 'bbg.identity-arrived',
  detail: { requestId, principal: PRINCIPAL, modelId: MODEL },
});

/** The meter parks the log, then identity-cache records the identity for it. */
const parkThenCacheIdentity = async (requestId: string) => {
  await meterLog(anonymousLog(requestId));
  expect(table(process.env.PENDING_METER_TABLE!).has(requestId)).toBe(true);
  table(process.env.IDENTITY_CACHE_TABLE!).set(requestId, { requestId, principal: PRINCIPAL });
};

const isPending = (requestId: string) => table(process.env.PENDING_METER_TABLE!).has(requestId);

describe('identity-arrived drain', () => {
  it('commits the spend and deletes the pending row', async () => {
    await parkThenCacheIdentity('req-ok');

    await expect(identityArrived('req-ok')).resolves.toEqual({ processed: 1 });

    expect(committed).toHaveLength(1);
    expect(isPending('req-ok')).toBe(false);
  });

  it('keeps the pending row and fails the invocation when the spend transaction keeps conflicting', async () => {
    await parkThenCacheIdentity('req-conflict');
    transact = async () => { throw cancelled('None', 'TransactionConflict'); };

    await expect(identityArrived('req-conflict')).rejects.toThrow('Transaction cancelled');

    expect(committed).toHaveLength(0);
    expect(isPending('req-conflict')).toBe(true);
  });

  it('keeps the pending row and fails the invocation when the pricing read is throttled', async () => {
    await parkThenCacheIdentity('req-throttled');
    pricingRead = async () => {
      throw Object.assign(new Error('Rate of requests exceeds the allowed throughput.'), {
        name: 'ProvisionedThroughputExceededException',
      });
    };

    await expect(identityArrived('req-throttled')).rejects.toThrow('Rate of requests exceeds the allowed throughput.');

    expect(committed).toHaveLength(0);
    expect(isPending('req-throttled')).toBe(true);
  });

  it('drains the row on the retry once the commit succeeds', async () => {
    await parkThenCacheIdentity('req-retry');
    transact = async () => { throw cancelled('None', 'TransactionConflict'); };
    await expect(identityArrived('req-retry')).rejects.toThrow();

    transact = async () => ({});
    await expect(identityArrived('req-retry')).resolves.toEqual({ processed: 1 });

    expect(committed).toHaveLength(1);
    expect(isPending('req-retry')).toBe(false);
  });
});
