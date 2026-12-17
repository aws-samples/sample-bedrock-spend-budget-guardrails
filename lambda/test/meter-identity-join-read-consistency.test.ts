/**
 * Identity join between the meter and identity-cache Lambdas, under
 * DynamoDB read consistency.
 *
 * An invocation log that carries no `identity.arn` is parked by the meter in
 * PendingMeter (1h TTL). When the CloudTrail event arrives, identity-cache
 * writes the IdentityCache row and then reads PendingMeter: only if it sees
 * the parked row does it emit `bbg.identity-arrived`, which is the meter's
 * only cue to drain the row and commit the spend.
 *
 * DynamoDB GetItem is eventually consistent unless `ConsistentRead: true` is
 * set: a read issued shortly after a successful (acknowledged) write may
 * still return the item as it was before the write. The in-memory table
 * below models that: writes land on the leader, plain reads are served from
 * a replica that catches up when `replicate()` is called, and
 * `ConsistentRead: true` reads go to the leader.
 *
 * Once the meter's PendingMeter write has completed, both PendingMeter reads
 * on the join path (identity-cache's lookup and the meter's drain) see the
 * parked row, so the spend is committed without waiting for replication.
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

const REQUEST_ID = 'req-join-consistency-1';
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

type Table = Map<string, Record<string, unknown>>;

/** In-memory DynamoDB keyed by requestId: a leader copy and a lagging read replica per table. */
let leader: Map<string, Table>;
let replica: Map<string, Table>;

const tableOf = (copy: Map<string, Table>, name: string) => {
  if (!copy.has(name)) copy.set(name, new Map());
  return copy.get(name)!;
};

/** Brings every replica up to date with its leader (replication lag has elapsed). */
const replicate = () => {
  replica = new Map([...leader].map(([name, rows]) => [name, new Map(rows)]));
};

const committedSpendRows = () => vi.mocked(ddb.send).mock.calls
  .map(([command]): unknown => command)
  .filter((command): command is TransactWriteCommand => command instanceof TransactWriteCommand)
  .flatMap((command) => command.input.TransactItems ?? [])
  .filter((item) => item.Update?.TableName === process.env.RUNNING_SPEND_TABLE)
  .map((item) => item.Update!.Key);

const pendingRequestIds = () => [...tableOf(leader, process.env.PENDING_METER_TABLE!).keys()];

beforeEach(() => {
  leader = new Map();
  replica = new Map();
  bus.published.length = 0;
  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof GetCommand) {
      const { TableName, Key, ConsistentRead } = command.input;
      const requestId = Key?.requestId as string | undefined;
      if (requestId === undefined) return {};
      return { Item: tableOf(ConsistentRead ? leader : replica, TableName!).get(requestId) };
    }
    if (command instanceof PutCommand) {
      const { TableName, Item } = command.input;
      if (Item?.requestId !== undefined) tableOf(leader, TableName!).set(Item.requestId as string, Item);
      return {};
    }
    if (command instanceof DeleteCommand) {
      const { TableName, Key } = command.input;
      tableOf(leader, TableName!).delete(Key?.requestId as string);
      return {};
    }
    return {};
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('meter / identity-cache join under eventually consistent reads', () => {
  it('commits the spend when the pending row has replicated before the CloudTrail event', async () => {
    await deliverLog();
    replicate();

    await identityCache(cloudTrailEvent);
    replicate();
    await deliverIdentityArrived();

    expect({ committedSpendRows: committedSpendRows(), pendingRequestIds: pendingRequestIds() }).toEqual({
      committedSpendRows: [{ principal: `principal#${ROLE_ARN}`, sk: expect.stringContaining('target#model#') }],
      pendingRequestIds: [],
    });
  });

  it('commits the spend when the CloudTrail event follows the completed pending write within replication lag', async () => {
    // The PendingMeter write is acknowledged; the read replicas still lag.
    await deliverLog();
    expect(pendingRequestIds()).toEqual([REQUEST_ID]);

    await identityCache(cloudTrailEvent);
    replicate();
    await deliverIdentityArrived();

    expect(tableOf(leader, process.env.IDENTITY_CACHE_TABLE!).get(REQUEST_ID)?.principal)
      .toBe(`principal#${ROLE_ARN}`);
    expect({ committedSpendRows: committedSpendRows(), pendingRequestIds: pendingRequestIds() }).toEqual({
      committedSpendRows: [{ principal: `principal#${ROLE_ARN}`, sk: expect.stringContaining('target#model#') }],
      pendingRequestIds: [],
    });
  });

  it('commits the spend when the identity-arrived event is drained within replication lag', async () => {
    await deliverLog();
    await identityCache(cloudTrailEvent);
    await deliverIdentityArrived();

    expect({ committedSpendRows: committedSpendRows(), pendingRequestIds: pendingRequestIds() }).toEqual({
      committedSpendRows: [{ principal: `principal#${ROLE_ARN}`, sk: expect.stringContaining('target#model#') }],
      pendingRequestIds: [],
    });
  });
});
