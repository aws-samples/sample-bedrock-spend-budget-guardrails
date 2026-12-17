/**
 * Identity join between the meter and identity-cache Lambdas.
 *
 * An invocation log that carries no `identity.arn` can only be attributed
 * through the CloudTrail join: identity-cache writes the IdentityCache row,
 * and the meter either finds it (direct commit) or parks the usage in
 * PendingMeter and waits for `bbg.identity-arrived`.
 *
 * The two Lambdas run concurrently and share nothing but DynamoDB. Whichever
 * order the CloudTrail event and the invocation log are handled in, including
 * a CloudTrail event handled between the meter's IdentityCache read and its
 * PendingMeter write, the usage is committed exactly once and no PendingMeter
 * row is left behind.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventBridgeEvent } from 'aws-lambda';
import { DeleteCommand, GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { BedrockInvocationLog } from '../src/meter/index.js';
import { ddb } from '../src/shared/ddb.js';

const bus = vi.hoisted(() => ({ published: [] as { DetailType?: string; Detail?: string }[] }));

vi.mock('../src/shared/ddb.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/shared/ddb.js')>(),
  ddb: { send: vi.fn() },
}));

vi.mock('@aws-sdk/client-eventbridge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-eventbridge')>();
  class EventBridgeClient {
    async send(command: { input: { Entries?: { DetailType?: string; Detail?: string }[] } }) {
      bus.published.push(...(command.input.Entries ?? []));
      return { FailedEntryCount: 0, Entries: [{ EventId: 'evt-1' }] };
    }
  }
  return { ...actual, EventBridgeClient };
});

vi.mock('@aws-sdk/client-iam', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-iam')>();
  class IAMClient {
    async send() {
      return { Tags: [] };
    }
  }
  return { ...actual, IAMClient };
});

process.env.RUNNING_SPEND_TABLE = 'test-bbg-running-spend';
process.env.METER_DEDUP_TABLE = 'test-bbg-meter-dedup';
process.env.IDENTITY_CACHE_TABLE = 'test-bbg-identity-cache';
process.env.PENDING_METER_TABLE = 'test-bbg-pending-meter';
process.env.PRICING_TABLE = 'test-bbg-pricing';
process.env.BUDGETS_TABLE = 'test-bbg-budgets';
process.env.AGENT_SESSIONS_TABLE = 'test-bbg-agent-sessions';
process.env.PRINCIPALS_SEEN_TABLE = 'test-bbg-principals-seen';

const { handler: meter } = await import('../src/meter/index.js');
const { handler: identityCache } = await import('../src/identity-cache/index.js');

const REQUEST_ID = 'req-join-1';
const ROLE_ARN = 'arn:aws:iam::111122223333:role/AppRole';

/** An invocation log without `identity.arn`, so only the CloudTrail join can attribute it. */
const invocationLog: BedrockInvocationLog = {
  schemaType: 'ModelInvocationLog',
  timestamp: '2026-11-17T06:46:34Z',
  region: 'us-west-2',
  requestId: REQUEST_ID,
  operation: 'Converse',
  modelId: 'anthropic.claude-3-haiku-20240307-v1:0',
  input: { inputTokenCount: 1_000 },
  output: { outputTokenCount: 200 },
};

const cloudTrailEvent = {
  'detail-type': 'AWS API Call via CloudTrail',
  source: 'aws.bedrock',
  detail: {
    eventSource: 'bedrock.amazonaws.com',
    eventName: 'Converse',
    eventTime: '2026-11-17T06:46:34Z',
    awsRegion: 'us-west-2',
    requestID: REQUEST_ID,
    userIdentity: {
      type: 'AssumedRole',
      arn: 'arn:aws:sts::111122223333:assumed-role/AppRole/session-1',
      sessionContext: { sessionIssuer: { type: 'Role', arn: ROLE_ARN } },
    },
  },
} as unknown as EventBridgeEvent<'AWS API Call via CloudTrail', never>;

const deliverLog = () => meter({
  'detail-type': 'bbg.bedrock-invocation',
  detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(invocationLog) },
});

/** Routes every published `bbg.identity-arrived` event to the meter, as the EventBridge rule does. */
const deliverIdentityArrived = async () => {
  while (bus.published.length > 0) {
    const entry = bus.published.shift()!;
    if (entry.DetailType !== 'bbg.identity-arrived') continue;
    await meter({ 'detail-type': 'bbg.identity-arrived', detail: JSON.parse(entry.Detail!) });
  }
};

/** In-memory DynamoDB: one map per table, keyed by requestId. */
let tables: Map<string, Map<string, Record<string, unknown>>>;
let beforePendingPut: () => Promise<unknown>;

const table = (name: string) => {
  if (!tables.has(name)) tables.set(name, new Map());
  return tables.get(name)!;
};

const committedSpendRows = () => vi.mocked(ddb.send).mock.calls
  .map(([command]): unknown => command)
  .filter((command): command is TransactWriteCommand => command instanceof TransactWriteCommand)
  .flatMap((command) => command.input.TransactItems ?? [])
  .filter((item) => item.Update?.TableName === process.env.RUNNING_SPEND_TABLE)
  .map((item) => item.Update!.Key);

const pendingRequestIds = () => [...table(process.env.PENDING_METER_TABLE!).keys()];

beforeEach(() => {
  tables = new Map();
  bus.published.length = 0;
  beforePendingPut = async () => undefined;
  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input;
      const requestId = Key?.requestId as string | undefined;
      if (requestId === undefined) return {};
      return { Item: table(TableName!).get(requestId) };
    }
    if (command instanceof PutCommand) {
      const { TableName, Item } = command.input;
      if (TableName === process.env.PENDING_METER_TABLE) await beforePendingPut();
      if (Item?.requestId !== undefined) table(TableName!).set(Item.requestId as string, Item);
      return {};
    }
    if (command instanceof DeleteCommand) {
      const { TableName, Key } = command.input;
      table(TableName!).delete(Key?.requestId as string);
      return {};
    }
    return {};
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('meter / identity-cache join', () => {
  it('commits the spend when the CloudTrail event lands after the log was parked', async () => {
    await deliverLog();
    expect(pendingRequestIds()).toEqual([REQUEST_ID]);

    await identityCache(cloudTrailEvent);
    await deliverIdentityArrived();

    expect({ committedSpendRows: committedSpendRows(), pendingRequestIds: pendingRequestIds() }).toEqual({
      committedSpendRows: [{ principal: `principal#${ROLE_ARN}`, sk: expect.stringContaining('target#model#') }],
      pendingRequestIds: [],
    });
  });

  it('commits the spend when the CloudTrail event lands between the identity lookup and the pending write', async () => {
    // identity-cache handles the CloudTrail event after the meter's IdentityCache
    // read missed but before its PendingMeter write lands.
    beforePendingPut = () => identityCache(cloudTrailEvent);

    await deliverLog();
    await deliverIdentityArrived();

    // identity-cache has cached the identity, so the usage is joined to it.
    expect(table(process.env.IDENTITY_CACHE_TABLE!).get(REQUEST_ID)?.principal).toBe(`principal#${ROLE_ARN}`);
    expect({ committedSpendRows: committedSpendRows(), pendingRequestIds: pendingRequestIds() }).toEqual({
      committedSpendRows: [{ principal: `principal#${ROLE_ARN}`, sk: expect.stringContaining('target#model#') }],
      pendingRequestIds: [],
    });
  });
});
