/**
 * Identity join when the CloudTrail event reaches identity-cache only through
 * a metering DLQ redrive.
 *
 * identity-cache is the only thing that emits `bbg.identity-arrived` for a
 * log the meter parked in PendingMeter. When identity-cache fails (here its
 * IdentityCache Put is throttled on every attempt), Lambda's async retries
 * run out and the CloudTrail event lands in the 14-day metering DLQ. The
 * meter meanwhile parks the invocation log (it has no `identity.arn`) and
 * returns ok, so the log itself is never retried and the parked row is the
 * only copy of the usage. Redriving the CloudTrail event from the DLQ before
 * its retention expires is the documented recovery; when it succeeds, the
 * spend must be booked.
 *
 * Both real handlers run against an in-memory DynamoDB that applies each
 * table's `ttl` attribute, and every `bbg.identity-arrived` event
 * identity-cache emits is delivered to the meter, as the EventBridge rule does.
 */
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { IAMClient, ListRoleTagsCommand } from '@aws-sdk/client-iam';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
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
process.env.PRICING_TABLE = 'test-bbg-pricing';
process.env.BUDGETS_TABLE = 'test-bbg-budgets';
process.env.AGENT_SESSIONS_TABLE = 'test-bbg-agent-sessions';
process.env.PRINCIPALS_SEEN_TABLE = 'test-bbg-principals-seen';

const iamMock = mockClient(IAMClient);
const eventsMock = mockClient(EventBridgeClient);

const { handler: meter } = await import('../src/meter/index.js');
const { handler: identityCache } = await import('../src/identity-cache/index.js');

const IDENTITY_CACHE = 'test-bbg-identity-cache';
const PENDING_METER = 'test-bbg-pending-meter';
const RUNNING_SPEND = 'test-bbg-running-spend';
const PRINCIPAL = 'principal#arn:aws:iam::111122223333:role/SomeAdminRole';
const ASTRA_PRICING = { inputPer1k: 0.011, cacheWritePer1k: 0.01375, cacheReadPer1k: 0.0011, outputPer1k: 0.055 };

const T0 = Date.parse('2026-11-17T06:46:34Z');
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

// --- in-memory DynamoDB: IdentityCache + PendingMeter rows keyed by requestId,
//     RunningSpend commits recorded per (principal, sk).
let tables: Map<string, Map<string, Record<string, unknown>>>;
let committedSpend: { principal: string; sk: string }[];
let identityCachePutThrottled: boolean;

const table = (name: string) => {
  if (!tables.has(name)) tables.set(name, new Map());
  return tables.get(name)!;
};

/** What the DynamoDB TTL process does: delete rows whose `ttl` has passed. */
const expireRows = () => {
  const nowSec = Math.floor(Date.now() / 1000);
  for (const rows of tables.values()) {
    for (const [key, item] of rows) {
      if (typeof item.ttl === 'number' && item.ttl < nowSec) rows.delete(key);
    }
  }
};

// --- EventBridge: every identity-arrived event identity-cache puts is
//     delivered to the meter.
let busQueue: { requestId: string; principal: string; modelId?: string }[];

const deliverBus = async () => {
  while (busQueue.length > 0) {
    const detail = busQueue.shift()!;
    await meter({ 'detail-type': 'bbg.identity-arrived', source: 'bbg.metering', detail });
  }
};

const cloudTrailEvent = (requestId: string) => ({
  'detail-type': 'AWS API Call via CloudTrail',
  source: 'aws.bedrock',
  detail: {
    eventTime: new Date(T0).toISOString(),
    eventSource: 'bedrock.amazonaws.com',
    eventName: 'InvokeModel',
    awsRegion: 'us-west-2',
    requestID: requestId,
    userIdentity: {
      type: 'AssumedRole',
      arn: 'arn:aws:sts::111122223333:assumed-role/SomeAdminRole/some-session',
      accountId: '111122223333',
      sessionContext: {
        sessionIssuer: { type: 'Role', arn: 'arn:aws:iam::111122223333:role/SomeAdminRole' },
        attributes: {},
      },
    },
    requestParameters: { modelId: 'us.openai.gpt-6-astra' },
  },
}) as unknown as EventBridgeEvent<'AWS API Call via CloudTrail', never>;

/** An invocation log record without `identity.arn`. */
const invocationLog = (requestId: string): BedrockInvocationLog => ({
  schemaType: 'ModelInvocationLog',
  timestamp: new Date(T0).toISOString(),
  region: 'us-west-2',
  requestId,
  operation: 'InvokeModel',
  modelId: 'us.openai.gpt-6-astra',
  input: { inputTokenCount: 1_200 },
  output: { outputTokenCount: 600 },
});

/** The CloudWatch Logs subscription payload the meter receives. */
const cwlEvent = (log: BedrockInvocationLog) => ({
  awslogs: {
    data: gzipSync(JSON.stringify({
      messageType: 'DATA_MESSAGE',
      logGroup: '/aws/bedrock/modelinvocations',
      logStream: 'aws/bedrock/modelinvocations',
      logEvents: [{ id: '1', timestamp: T0, message: JSON.stringify(log) }],
    })).toString('base64'),
  },
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  tables = new Map();
  committedSpend = [];
  busQueue = [];
  identityCachePutThrottled = false;

  iamMock.reset();
  iamMock.on(ListRoleTagsCommand).resolves({ Tags: [] });
  eventsMock.reset();
  eventsMock.on(PutEventsCommand).callsFake((input: { Entries?: { DetailType?: string; Detail?: string }[] }) => {
    for (const entry of input.Entries ?? []) {
      if (entry.DetailType === 'bbg.identity-arrived') busQueue.push(JSON.parse(entry.Detail!));
    }
    return { FailedEntryCount: 0, Entries: [{ EventId: 'e-1' }] };
  });

  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof PutCommand) {
      const { TableName, Item } = command.input;
      if (TableName === IDENTITY_CACHE && identityCachePutThrottled) {
        throw Object.assign(new Error('Rate of requests exceeds the allowed throughput.'), {
          name: 'ProvisionedThroughputExceededException',
        });
      }
      if (TableName === IDENTITY_CACHE || TableName === PENDING_METER) {
        table(TableName).set(Item!.requestId as string, { ...Item });
      }
      return {};
    }
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input;
      if (TableName === IDENTITY_CACHE || TableName === PENDING_METER) {
        const item = table(TableName).get(Key!.requestId as string);
        return item ? { Item: { ...item } } : {};
      }
      if (TableName === process.env.PRICING_TABLE && Key?.model === 'openai.gpt-6-astra') {
        return { Item: { model: Key.model, ...ASTRA_PRICING } };
      }
      return {};
    }
    if (command instanceof DeleteCommand) {
      const { TableName, Key } = command.input;
      table(TableName!).delete(Key!.requestId as string);
      return {};
    }
    if (command instanceof TransactWriteCommand) {
      for (const item of command.input.TransactItems ?? []) {
        if (item.Update?.TableName === RUNNING_SPEND) {
          committedSpend.push(item.Update.Key as { principal: string; sk: string });
        }
      }
      return {};
    }
    return {};
  }) as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const committedPrincipals = () => committedSpend.map((k) => k.principal);

describe('identity-cache DLQ redrive', () => {
  it('books the spend when the failed CloudTrail event is redriven near the end of the DLQ retention', async () => {
    const requestId = 'req-ct-dlq';

    // The CloudTrail event's first invocation and both async retries fail on
    // the IdentityCache Put, so Lambda routes it to the metering DLQ.
    identityCachePutThrottled = true;
    for (const attemptAt of [0, 1 * MINUTE, 3 * MINUTE]) {
      vi.setSystemTime(T0 + attemptAt);
      await expect(identityCache(cloudTrailEvent(requestId))).rejects.toThrow(/throughput/);
    }
    identityCachePutThrottled = false;
    expect(table(IDENTITY_CACHE).has(requestId)).toBe(false);

    // The invocation log arrives, misses IdentityCache and is parked. The
    // meter invocation succeeds, so the log is not retried.
    vi.setSystemTime(T0 + 4 * MINUTE);
    await meter(cwlEvent(invocationLog(requestId)));
    await deliverBus();
    expect(table(PENDING_METER).has(requestId)).toBe(true);
    expect(committedPrincipals()).toEqual([]);

    // The operator redrives the metering DLQ an hour before its 14-day
    // retention runs out; DynamoDB TTL has swept every expired row by then.
    vi.setSystemTime(T0 + 14 * DAY - 60 * MINUTE);
    expireRows();
    const redrive = await identityCache(cloudTrailEvent(requestId));
    await deliverBus();

    expect({
      redrive,
      identityRow: table(IDENTITY_CACHE).has(requestId),
      identityArrivedEvents: eventsMock.commandCalls(PutEventsCommand).length,
      committed: committedPrincipals(),
      pendingRow: table(PENDING_METER).has(requestId),
    }).toEqual({
      redrive: { ok: true },
      identityRow: true,
      identityArrivedEvents: 1,
      committed: [PRINCIPAL],
      pendingRow: false,
    });
  });
});
