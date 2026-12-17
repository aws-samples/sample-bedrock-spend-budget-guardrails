/**
 * A transient DynamoDB failure must fail the meter invocation.
 *
 * The CloudWatch Logs subscription (and the cross-region forwarder) invoke the
 * meter asynchronously. When the handler fails, Lambda retries the event twice
 * and then hands it to the metering DLQ, whose alarm tells the operator to
 * redrive it. Replaying an event is safe because every spend write is guarded
 * by a MeterDedup marker, so the handler reports a failed log by failing,
 * after metering the rest of the batch.
 */
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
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

/** What the SDK surfaces once its own retries on a throttled call are exhausted. */
const throttled = () => Object.assign(new Error('Throughput exceeds the current capacity of your table or index.'), {
  name: 'ProvisionedThroughputExceededException',
  $retryable: { throttling: true },
});

const throttledTransaction = () => Object.assign(new Error('Transaction cancelled'), {
  name: 'TransactionCanceledException',
  CancellationReasons: [{ Code: 'None' }, { Code: 'ThrottlingError' }],
});

let identityRow: Record<string, unknown> | undefined;
let failIdentityRead: boolean;
let failSpendTransaction: boolean;
let spendCommits: number;
let pendingRows: number;

beforeEach(() => {
  identityRow = undefined;
  failIdentityRead = false;
  failSpendTransaction = false;
  spendCommits = 0;
  pendingRows = 0;
  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof TransactWriteCommand) {
      if (failSpendTransaction) throw throttledTransaction();
      spendCommits++;
      return {};
    }
    if (command instanceof PutCommand && command.input.TableName === process.env.PENDING_METER_TABLE) {
      pendingRows++;
      return {};
    }
    if (command instanceof GetCommand && command.input.TableName === process.env.IDENTITY_CACHE_TABLE) {
      if (failIdentityRead) throw throttled();
      return { Item: identityRow };
    }
    return {};
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

/** Runs the handler and reports whether it failed (so Lambda would retry) and what it wrote. */
const deliver = async (event: CloudWatchLogsEvent) => {
  const handlerOutcome = await handler(event).then(
    (result) => `returned ${JSON.stringify(result)}`,
    () => 'failed',
  );
  return { handlerOutcome, spendCommits, pendingRows };
};

describe('meter on a transient DynamoDB failure', () => {
  it('fails the invocation when the IdentityCache read is throttled, so the batch is retried', async () => {
    failIdentityRead = true;

    const outcome = await deliver(cwlEvent(invocationLog('req-throttled-identity')));

    expect(outcome).toEqual({ handlerOutcome: 'failed', spendCommits: 0, pendingRows: 0 });
  });

  it('fails the invocation when the spend transaction is throttled, so the batch is retried', async () => {
    identityRow = { requestId: 'req-throttled-spend', principal: PRINCIPAL };
    failSpendTransaction = true;

    const outcome = await deliver(cwlEvent(invocationLog('req-throttled-spend')));

    expect(outcome).toEqual({ handlerOutcome: 'failed', spendCommits: 0, pendingRows: 0 });
  });

  it('meters the rest of the batch before failing on a throttled log', async () => {
    identityRow = { requestId: 'req-ok', principal: PRINCIPAL };
    let transactions = 0;
    vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
      if (command instanceof TransactWriteCommand) {
        transactions++;
        if (transactions === 1) throw throttledTransaction();
        spendCommits++;
        return {};
      }
      if (command instanceof GetCommand && command.input.TableName === process.env.IDENTITY_CACHE_TABLE) {
        return { Item: identityRow };
      }
      return {};
    }) as never);

    const outcome = await deliver(cwlEvent(invocationLog('req-throttled-spend'), invocationLog('req-ok')));

    expect(outcome).toEqual({ handlerOutcome: 'failed', spendCommits: 1, pendingRows: 0 });
  });

  it('fails a forwarded cross-region invocation when the IdentityCache read is throttled', async () => {
    failIdentityRead = true;

    await expect(handler({
      'detail-type': 'bbg.bedrock-invocation',
      detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(invocationLog('req-remote')) },
    })).rejects.toThrow();
    expect({ spendCommits, pendingRows }).toEqual({ spendCommits: 0, pendingRows: 0 });
  });

  it('meters the invocation when the retried batch succeeds', async () => {
    identityRow = { requestId: 'req-ok', principal: PRINCIPAL };

    const outcome = await deliver(cwlEvent(invocationLog('req-ok')));

    expect(outcome).toEqual({ handlerOutcome: 'returned {"processed":1}', spendCommits: 1, pendingRows: 0 });
  });
});
