/**
 * A retried meter event counts each request exactly once in RateCounters.
 *
 * The spend TransactWrite (MeterDedup marker + RunningSpend update) can land
 * in DynamoDB while the call that sent it fails: the SDK gives up waiting
 * for the response, or the Lambda times out right after it. The handler then
 * fails and Lambda retries the event. On the retry the marker already exists,
 * so the spend is not counted again; the per-minute rate bucket of that
 * request is still written once, so rpm/tpm enforcement sees the request.
 * A request whose bucket was already written is not counted again when its
 * batch is retried for another log's failure.
 */
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GetCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { CloudWatchLogsEvent } from 'aws-lambda';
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
process.env.RATE_COUNTERS_TABLE = 'test-bbg-rate-counters';
const { handler } = await import('../src/meter/index.js');

const PRINCIPAL = 'principal#arn:aws:iam::111122223333:role/SomeAdminRole';
const MODEL = 'anthropic.claude-sonnet-4-5-20250929-v1:0';

const invocationLog = (requestId: string): BedrockInvocationLog => ({
  schemaType: 'ModelInvocationLog',
  timestamp: '2026-11-17T06:46:34Z',
  region: 'us-west-2',
  requestId,
  operation: 'Converse',
  modelId: MODEL,
  input: { inputTokenCount: 1_200 },
  output: { outputTokenCount: 300 },
});

/** The payload CloudWatch Logs delivers to a subscription-filter Lambda. */
const cwlEvent = (...logs: BedrockInvocationLog[]): CloudWatchLogsEvent => ({
  awslogs: {
    data: gzipSync(Buffer.from(JSON.stringify({
      messageType: 'DATA_MESSAGE',
      owner: '111122223333',
      logGroup: '/aws/bedrock/test-invocations-us-west-2',
      logStream: 'aws/bedrock/modelinvocations',
      subscriptionFilters: ['MeterSubscription'],
      logEvents: logs.map((log, i) => ({
        id: String(i),
        timestamp: Date.parse(log.timestamp!),
        message: JSON.stringify(log),
      })),
    }))).toString('base64'),
  },
});

/** In-memory MeterDedup markers and RateCounters request counts. */
let markers: Set<string>;
let rateRequests: number;
/** When set, the next spend transaction is applied but its response is lost. */
let loseNextTransactResponse: boolean;
/** Request ids whose next transaction is throttled before it is applied. */
let throttleNextTransactFor: Set<string>;

const cancelled = (...codes: string[]) => Object.assign(new Error('Transaction cancelled'), {
  name: 'TransactionCanceledException',
  CancellationReasons: codes.map((Code) => ({ Code })),
});

const countRateUpdate = (update: { TableName?: string; ExpressionAttributeValues?: Record<string, unknown> }) => {
  if (update.TableName === process.env.RATE_COUNTERS_TABLE) {
    rateRequests += Number(update.ExpressionAttributeValues?.[':one'] ?? 0);
  }
};

beforeEach(() => {
  markers = new Set();
  rateRequests = 0;
  loseNextTransactResponse = false;
  throttleNextTransactFor = new Set();
  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof TransactWriteCommand) {
      const items = command.input.TransactItems ?? [];
      const ids = items.map((item) => item.Put?.Item?.id as string | undefined);
      const throttled = [...throttleNextTransactFor].find((requestId) =>
        ids.some((id) => id?.endsWith(`|${requestId}`)));
      if (throttled !== undefined) {
        throttleNextTransactFor.delete(throttled);
        throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
      }
      if (ids.some((id) => id !== undefined && markers.has(id))) {
        throw cancelled(...ids.map((id) => (id !== undefined && markers.has(id) ? 'ConditionalCheckFailed' : 'None')));
      }
      for (const id of ids) if (id !== undefined) markers.add(id);
      for (const item of items) if (item.Update) countRateUpdate(item.Update);
      if (loseNextTransactResponse) {
        loseNextTransactResponse = false;
        throw Object.assign(new Error('Connection timed out after 3000 ms'), { name: 'TimeoutError' });
      }
      return {};
    }
    if (command instanceof UpdateCommand) {
      countRateUpdate(command.input);
      return {};
    }
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input;
      if (TableName === process.env.IDENTITY_CACHE_TABLE) {
        return { Item: { requestId: Key?.requestId, principal: PRINCIPAL } };
      }
      if (TableName === process.env.BUDGETS_TABLE && Key?.principal === PRINCIPAL && Key?.target === `model#${MODEL}`) {
        return { Item: { principal: PRINCIPAL, target: Key.target, limitUsd: 100, enabled: true, window: 'monthly', rpm: 60 } };
      }
    }
    return {};
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('meter rate buckets on a retried event', () => {
  it('counts a request once in RateCounters on a normal delivery', async () => {
    await expect(handler(cwlEvent(invocationLog('req-rate-0')))).resolves.toEqual({ processed: 1 });
    expect(rateRequests).toBe(1);
  });

  it('counts a request once in RateCounters when the event is retried after its spend commit landed', async () => {
    const event = cwlEvent(invocationLog('req-rate-1'));

    // First delivery: the spend transaction is applied, but the response is
    // lost, so the handler fails and Lambda retries the event.
    loseNextTransactResponse = true;
    await expect(handler(event)).rejects.toThrow('meter failed to process 1 invocation log(s)');

    // Retry of the same event: the MeterDedup marker makes the spend a no-op.
    await expect(handler(event)).resolves.toEqual({ processed: 1 });

    expect(markers.size).toBeGreaterThan(0);
    expect(rateRequests).toBe(1);
  });

  it('does not count a request twice in RateCounters when its batch is retried after its bucket was written', async () => {
    const event = cwlEvent(invocationLog('req-rate-2'), invocationLog('req-rate-3'));

    // First delivery: the first log is fully metered, the second log's spend
    // transaction is throttled, so the handler fails and the batch is retried.
    throttleNextTransactFor.add('req-rate-3');
    await expect(handler(event)).rejects.toThrow('meter failed to process 1 invocation log(s)');
    expect(rateRequests).toBe(1);

    await expect(handler(event)).resolves.toEqual({ processed: 2 });
    expect(rateRequests).toBe(2);
  });
});
