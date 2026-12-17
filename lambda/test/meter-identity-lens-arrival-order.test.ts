/**
 * Identity-lens rows must not depend on which event arrives first.
 *
 * A Bedrock invocation is joined to its identity from two independent
 * deliveries: the invocation log (meter) and the CloudTrail event
 * (identity-cache). Whichever lands first, a caller whose CloudTrail identity
 * carries a `sourceIdentity` gets the `principal#sourceIdentity#<value>` lens
 * row next to the role-keyed row, so a per-sourceIdentity budget sees the
 * spend. When the invocation log lands first, the role-keyed spend is
 * committed from `log.identity.arn` right away (and stays committed if
 * CloudTrail never arrives); the later CloudTrail join adds only the lens row.
 *
 * Both handlers run against one in-memory DynamoDB; any `bbg.identity-arrived`
 * event identity-cache emits is delivered to the meter, as EventBridge would.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { PutEventsCommand } from '@aws-sdk/client-eventbridge';
import type { EventBridgeEvent } from 'aws-lambda';
import type { CloudTrailUserIdentity } from '../src/shared/arn.js';
import type { BedrockInvocationLog } from '../src/meter/index.js';
import { ddb } from '../src/shared/ddb.js';

vi.mock('../src/shared/ddb.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/shared/ddb.js')>(),
  ddb: { send: vi.fn() },
}));

const eventsSend = vi.fn();
vi.mock('@aws-sdk/client-eventbridge', async (importOriginal) => ({
  ...await importOriginal<typeof import('@aws-sdk/client-eventbridge')>(),
  EventBridgeClient: vi.fn().mockImplementation(function () { return { send: eventsSend }; }),
}));

vi.mock('@aws-sdk/client-iam', async (importOriginal) => ({
  ...await importOriginal<typeof import('@aws-sdk/client-iam')>(),
  IAMClient: vi.fn().mockImplementation(function () { return { send: async () => ({ Tags: [] }) }; }),
}));

process.env.RUNNING_SPEND_TABLE = 'test-bbg-running-spend';
process.env.METER_DEDUP_TABLE = 'test-bbg-meter-dedup';
process.env.IDENTITY_CACHE_TABLE = 'test-bbg-identity-cache';
process.env.PENDING_METER_TABLE = 'test-bbg-pending-meter';
process.env.PRICING_TABLE = 'test-bbg-pricing';
process.env.BUDGETS_TABLE = 'test-bbg-budgets';
process.env.AGENT_SESSIONS_TABLE = 'test-bbg-agent-sessions';
process.env.PRINCIPALS_SEEN_TABLE = 'test-bbg-principals-seen';
const meter = await import('../src/meter/index.js');
const identityCache = await import('../src/identity-cache/index.js');

const ROLE_ARN = 'arn:aws:iam::111122223333:role/SomeAdminRole';
const PRINCIPAL = `principal#${ROLE_ARN}`;
const SOURCE_IDENTITY = 'alice';
const LENS_PRINCIPAL = `principal#sourceIdentity#${SOURCE_IDENTITY}`;
const MODEL = 'anthropic.claude-sonnet-4';
const PRICING = { inputPer1k: 0.003, outputPer1k: 0.015 };

const invocationLog = (requestId: string): BedrockInvocationLog => ({
  schemaType: 'ModelInvocationLog',
  timestamp: '2026-11-17T06:46:34Z',
  region: 'us-west-2',
  requestId,
  operation: 'Converse',
  modelId: MODEL,
  input: { inputTokenCount: 1_000 },
  output: { outputTokenCount: 500 },
  identity: { arn: `arn:aws:sts::111122223333:assumed-role/SomeAdminRole/${SOURCE_IDENTITY}-session` },
});

const userIdentity: CloudTrailUserIdentity = {
  type: 'AssumedRole',
  arn: `arn:aws:sts::111122223333:assumed-role/SomeAdminRole/${SOURCE_IDENTITY}-session`,
  principalId: `AROAEXAMPLE:${SOURCE_IDENTITY}-session`,
  accountId: '111122223333',
  sessionContext: {
    sessionIssuer: { type: 'Role', arn: ROLE_ARN, userName: 'SomeAdminRole' },
    sourceIdentity: SOURCE_IDENTITY,
  },
};

const cloudTrailEvent = (requestId: string) => ({
  'detail-type': 'AWS API Call via CloudTrail',
  detail: {
    eventTime: '2026-11-17T06:46:34Z',
    eventSource: 'bedrock.amazonaws.com',
    eventName: 'Converse',
    awsRegion: 'us-west-2',
    requestID: requestId,
    userIdentity,
    requestParameters: { modelId: MODEL },
  },
}) as unknown as Parameters<typeof identityCache.handler>[0];

/** One in-memory DynamoDB shared by both Lambdas. */
let tables: Map<string, Map<string, Record<string, unknown>>>;
const table = (name: string) => {
  if (!tables.has(name)) tables.set(name, new Map());
  return tables.get(name)!;
};
const keyOf = (key: Record<string, unknown> | undefined) => JSON.stringify(key);
const primaryKey = (name: string, item: Record<string, unknown>) =>
  name === process.env.PRICING_TABLE ? { model: item.model } : { requestId: item.requestId };

/** `bbg.identity-arrived` events emitted by identity-cache, awaiting delivery to the meter. */
let emitted: Array<EventBridgeEvent<'bbg.identity-arrived', Record<string, unknown>>>;

const deliverIdentityArrived = async () => {
  while (emitted.length > 0) await meter.handler(emitted.shift());
};

const spendRowPrincipals = () => [...table(process.env.RUNNING_SPEND_TABLE!).values()]
  .map((row) => row.principal as string);

beforeEach(() => {
  tables = new Map();
  emitted = [];
  table(process.env.PRICING_TABLE!).set(keyOf({ model: MODEL }), { model: MODEL, ...PRICING });
  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input;
      const item = table(TableName!).get(keyOf(Key));
      return item ? { Item: { ...item } } : {};
    }
    if (command instanceof PutCommand) {
      const { TableName, Item } = command.input;
      table(TableName!).set(keyOf(primaryKey(TableName!, Item!)), { ...Item });
      return {};
    }
    if (command instanceof DeleteCommand) {
      const { TableName, Key } = command.input;
      table(TableName!).delete(keyOf(Key));
      return {};
    }
    if (command instanceof UpdateCommand) {
      const { TableName, Key } = command.input;
      const rows = table(TableName!);
      rows.set(keyOf(Key), { ...rows.get(keyOf(Key)), ...Key });
      return {};
    }
    if (command instanceof TransactWriteCommand) {
      for (const op of command.input.TransactItems ?? []) {
        if (op.Put) table(op.Put.TableName!).set(keyOf({ id: op.Put.Item!.id }), { ...op.Put.Item });
        if (op.Update) {
          const rows = table(op.Update.TableName!);
          const key = keyOf(op.Update.Key);
          rows.set(key, { ...rows.get(key), ...op.Update.Key });
        }
      }
      return {};
    }
    return {};
  }) as never);
  eventsSend.mockImplementation(async (command: PutEventsCommand) => {
    for (const entry of command.input.Entries ?? []) {
      emitted.push({
        'detail-type': entry.DetailType,
        source: entry.Source,
        detail: JSON.parse(entry.Detail!),
      } as EventBridgeEvent<'bbg.identity-arrived', Record<string, unknown>>);
    }
    return { FailedEntryCount: 0, Entries: [{ EventId: 'evt-1' }] };
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('identity-lens rows and event arrival order', () => {
  it('writes the sourceIdentity lens row when CloudTrail arrives before the invocation log', async () => {
    await identityCache.handler(cloudTrailEvent('req-ct-first'));
    await deliverIdentityArrived();
    await meter.handler({
      'detail-type': 'bbg.bedrock-invocation',
      detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(invocationLog('req-ct-first')) },
    });
    await deliverIdentityArrived();

    expect(spendRowPrincipals()).toContain(PRINCIPAL);
    expect(spendRowPrincipals()).toContain(LENS_PRINCIPAL);
  });

  it('writes the sourceIdentity lens row when the invocation log arrives before CloudTrail', async () => {
    await meter.handler({
      'detail-type': 'bbg.bedrock-invocation',
      detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(invocationLog('req-log-first')) },
    });
    await deliverIdentityArrived();
    await identityCache.handler(cloudTrailEvent('req-log-first'));
    await deliverIdentityArrived();

    // identity-cache stored the sourceIdentity for this request...
    expect(table(process.env.IDENTITY_CACHE_TABLE!).get(keyOf({ requestId: 'req-log-first' })))
      .toMatchObject({ principal: PRINCIPAL, sourceIdentity: SOURCE_IDENTITY });
    // ...so the per-identity view of the role-keyed spend must exist too.
    expect(spendRowPrincipals()).toEqual(expect.arrayContaining([PRINCIPAL, LENS_PRINCIPAL]));
  });

  it('commits the role-keyed row once when the invocation log arrives before CloudTrail', async () => {
    await meter.handler({
      'detail-type': 'bbg.bedrock-invocation',
      detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(invocationLog('req-once')) },
    });
    await identityCache.handler(cloudTrailEvent('req-once'));
    await deliverIdentityArrived();

    const roleRowCommits = vi.mocked(ddb.send).mock.calls
      .map(([command]): unknown => command)
      .filter((command): command is TransactWriteCommand => command instanceof TransactWriteCommand)
      .filter((command) => command.input.TransactItems?.some((op) =>
        op.Update?.TableName === process.env.RUNNING_SPEND_TABLE && op.Update?.Key?.principal === PRINCIPAL));
    expect(roleRowCommits).toHaveLength(1);
    expect(table(process.env.PENDING_METER_TABLE!).size).toBe(0);
  });

  it('keeps the role-keyed spend from the invocation log when CloudTrail never arrives', async () => {
    await meter.handler({
      'detail-type': 'bbg.bedrock-invocation',
      detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(invocationLog('req-log-only')) },
    });
    await deliverIdentityArrived();

    expect(spendRowPrincipals()).toEqual([PRINCIPAL]);
  });
});
