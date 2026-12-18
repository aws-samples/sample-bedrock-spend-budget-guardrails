/**
 * A throttled Budgets read must not switch off rate metering.
 *
 * The meter looks up the principal's budget for each target to learn its
 * spend window and whether it carries rpm/tpm limits, and caches the answer
 * for five minutes. When that read is throttled, the meter must not cache
 * "no budget" (monthly window, not rate-limited): the next invocations in the
 * same container would skip the RateCounters write, so enforcement would
 * never see the principal's requests and its rpm limit would not trip, and
 * their spend would land on the monthly row instead of the budget's window.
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

const PRINCIPAL = 'principal#arn:aws:iam::111122223333:role/RateLimitedRole';
const MODEL = 'anthropic.claude-sonnet-4-5-20250929-v1:0';
const MODEL_TARGET = `model#${MODEL}`;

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

/** What the SDK surfaces once its own retries on a throttled call are exhausted. */
const throttled = () => Object.assign(new Error('Throughput exceeds the current capacity of your table or index.'), {
  name: 'ProvisionedThroughputExceededException',
  $retryable: { throttling: true },
});

/** An explicit per-model budget with a daily window and an rpm limit. */
const BUDGET = {
  principal: PRINCIPAL,
  target: MODEL_TARGET,
  limitUsd: 100,
  enabled: true,
  action: 'deny',
  window: 'daily',
  rpm: 10,
};

let throttleBudgetReads: boolean;
let rateBucketWrites: string[];
let spendRowKeys: string[];

beforeEach(() => {
  throttleBudgetReads = false;
  rateBucketWrites = [];
  spendRowKeys = [];
  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof TransactWriteCommand) {
      for (const item of command.input.TransactItems ?? []) {
        if (item.Update?.TableName === process.env.RUNNING_SPEND_TABLE) {
          spendRowKeys.push(String(item.Update.Key?.sk));
        }
        // The rate-bucket ADD commits in a transaction with its replay marker.
        if (item.Update?.TableName === process.env.RATE_COUNTERS_TABLE) {
          rateBucketWrites.push(String(item.Update.Key?.principal));
        }
      }
      return {};
    }
    if (command instanceof GetCommand && command.input.TableName === process.env.IDENTITY_CACHE_TABLE) {
      return { Item: { requestId: command.input.Key?.requestId, principal: PRINCIPAL } };
    }
    if (command instanceof GetCommand && command.input.TableName === process.env.BUDGETS_TABLE) {
      if (throttleBudgetReads) throw throttled();
      const key = command.input.Key as { principal: string; target: string };
      return key.principal === PRINCIPAL && key.target === MODEL_TARGET ? { Item: BUDGET } : {};
    }
    return {};
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('meter when the Budgets read is throttled', () => {
  it('still counts later requests against the rpm limit once the throttle clears', async () => {
    // One throttled Budgets read. The meter may fail this invocation so Lambda
    // retries it; either way it must not remember "no budget" for the target.
    throttleBudgetReads = true;
    await handler(cwlEvent(invocationLog('req-during-throttle'))).catch(() => undefined);

    // The throttle has cleared; the next request from the same principal
    // arrives in the same container well inside five minutes.
    throttleBudgetReads = false;
    rateBucketWrites = [];
    spendRowKeys = [];
    await handler(cwlEvent(invocationLog('req-after-throttle')));

    expect({ rateBucketWrites, spendRowKeys }).toEqual({
      rateBucketWrites: [PRINCIPAL],
      spendRowKeys: [`period#daily:2026-11-17#target#${MODEL_TARGET}`],
    });
  });
});
