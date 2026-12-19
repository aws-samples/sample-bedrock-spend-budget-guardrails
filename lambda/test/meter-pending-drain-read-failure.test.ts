/**
 * A parked invocation survives an identity-arrived drain whose PendingMeter
 * read fails.
 *
 * When the CloudTrail join misses and the invocation log carries no identity,
 * the meter parks the payload in PendingMeter with a 1-hour TTL. identity-cache
 * then records the identity, sees the pending row and emits
 * `bbg.identity-arrived`. If the drain's PendingMeter read itself fails (a
 * throttle or a 5xx), the invocation fails and Lambda's async retries and then
 * the metering DLQ keep the event for a redrive. The pending row is the only
 * copy of the usage, so it has to outlive the DLQ's retention just as it does
 * when the commit fails: otherwise the TTL sweeper deletes it before the
 * redrive, the redrive finds nothing, and the spend is never booked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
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
const HOUR = 60 * 60;
const DAY = 24 * HOUR;
/** Retention of the metering dead-letter queue (infra/lib/metering-stack.ts). */
const DLQ_RETENTION_SECONDS = 14 * DAY;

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

/** In-memory tables keyed by `requestId` (IdentityCache, PendingMeter). */
const tables = new Map<string, Map<string, Record<string, unknown>>>();
const table = (name: string) => {
  if (!tables.has(name)) tables.set(name, new Map());
  return tables.get(name)!;
};
const pendingTable = () => table(process.env.PENDING_METER_TABLE!);
let committed: string[];
let pendingRead: (requestId: string) => Promise<unknown>;

beforeEach(() => {
  tables.clear();
  committed = [];
  pendingRead = async (requestId) => ({ Item: pendingTable().get(requestId) });
  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof TransactWriteCommand) {
      committed.push(command.input.TransactItems![0].Put!.Item!.id as string);
      return {};
    }
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input;
      if (TableName === process.env.PRICING_TABLE) {
        return Key?.model === MODEL ? { Item: { model: MODEL, ...ASTRA_PRICING } } : {};
      }
      if (TableName === process.env.PENDING_METER_TABLE) {
        return pendingRead(Key?.requestId as string);
      }
      return { Item: table(TableName!).get(Key?.requestId as string) };
    }
    if (command instanceof PutCommand) {
      const { TableName, Item } = command.input;
      table(TableName!).set(Item!.requestId as string, Item!);
      return {};
    }
    if (command instanceof UpdateCommand) {
      const { TableName, Key, ExpressionAttributeValues } = command.input;
      const row = table(TableName!).get(Key!.requestId as string);
      if (TableName === process.env.PENDING_METER_TABLE && row && ExpressionAttributeValues?.[':ttl'] !== undefined) {
        row.ttl = ExpressionAttributeValues[':ttl'];
      }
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

/** DynamoDB TTL deletes every PendingMeter row whose `ttl` is before `nowEpoch`. */
const sweepExpiredPending = (nowEpoch: number) => {
  for (const [requestId, row] of pendingTable()) {
    if ((row.ttl as number) < nowEpoch) pendingTable().delete(requestId);
  }
};

const throttled = () => Object.assign(new Error('Rate of requests exceeds the allowed throughput.'), {
  name: 'ProvisionedThroughputExceededException',
});

describe('identity-arrived drain whose PendingMeter read fails', () => {
  it('keeps the parked row long enough for a DLQ redrive to book the spend', async () => {
    const requestId = 'req-drain-read-throttled';

    // The meter parks the log (the CloudTrail join missed), then identity-cache
    // records the identity for it.
    await expect(meterLog(anonymousLog(requestId))).resolves.toEqual({ processed: 1 });
    expect(pendingTable().has(requestId)).toBe(true);
    table(process.env.IDENTITY_CACHE_TABLE!).set(requestId, { requestId, principal: PRINCIPAL });

    // The drain and both of Lambda's async retries fail on the PendingMeter read.
    pendingRead = async () => { throw throttled(); };
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(identityArrived(requestId)).rejects.toThrow('Rate of requests exceeds the allowed throughput.');
    }
    expect(committed).toHaveLength(0);

    // The parked row has to outlive the DLQ's retention.
    const parkedTtl = pendingTable().get(requestId)!.ttl as number;
    const failedAt = Math.floor(Date.now() / 1000);
    expect(parkedTtl - failedAt).toBeGreaterThanOrEqual(DLQ_RETENTION_SECONDS);

    // A day later the operator redrives the DLQ, after the TTL sweeper ran.
    sweepExpiredPending(failedAt + DAY);
    pendingRead = async (id) => ({ Item: pendingTable().get(id) });
    await expect(identityArrived(requestId)).resolves.toEqual({ processed: 1 });
    expect(committed).toHaveLength(1);
    expect(pendingTable().has(requestId)).toBe(false);
  });

  it('books the spend when a DLQ redrive replays the event after the TTL sweep', async () => {
    const requestId = 'req-drain-read-redrive';

    await expect(meterLog(anonymousLog(requestId))).resolves.toEqual({ processed: 1 });
    table(process.env.IDENTITY_CACHE_TABLE!).set(requestId, { requestId, principal: PRINCIPAL });

    pendingRead = async () => { throw throttled(); };
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(identityArrived(requestId)).rejects.toThrow('Rate of requests exceeds the allowed throughput.');
    }

    // The redrive happens a day later, well inside the DLQ's 14-day retention.
    sweepExpiredPending(Math.floor(Date.now() / 1000) + DAY);
    pendingRead = async (id) => ({ Item: pendingTable().get(id) });
    await expect(identityArrived(requestId)).resolves.toEqual({ processed: 1 });
    expect(committed).toHaveLength(1);
  });
});
