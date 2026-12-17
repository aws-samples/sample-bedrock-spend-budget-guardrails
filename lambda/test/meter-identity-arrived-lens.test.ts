/**
 * The identity-arrived drain must meter the identity-lens rows.
 *
 * When the meter sees an invocation log before CloudTrail, it parks the
 * payload in PendingMeter. identity-cache then Puts the IdentityCache row and
 * immediately emits `bbg.identity-arrived`. The drain re-reads that row to
 * recover `ssoUser` / `sourceIdentity`, which drive the
 * `principal#sso-user#<email>` and `principal#sourceIdentity#<value>` rows.
 *
 * DynamoDB GetItem is eventually consistent unless `ConsistentRead` is set,
 * so a read issued right after the Put may not see the row yet. The fake
 * table below models that: a write is visible to strongly consistent reads
 * at once, and to eventually consistent reads only after `replicate()`.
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

const putEvents = vi.fn();
vi.mock('@aws-sdk/client-eventbridge', () => ({
  EventBridgeClient: vi.fn().mockImplementation(function () { return { send: putEvents }; }),
  PutEventsCommand: class { constructor(public readonly input: unknown) {} },
}));

vi.mock('@aws-sdk/client-iam', () => ({
  IAMClient: vi.fn().mockImplementation(function () { return { send: async () => ({ Tags: [] }) }; }),
  ListRoleTagsCommand: class { constructor(public readonly input: unknown) {} },
  ListUserTagsCommand: class { constructor(public readonly input: unknown) {} },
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

const REQUEST_ID = 'req-sso-1';
const ROLE_PRINCIPAL =
  'principal#arn:aws:iam::123456789012:role/aws-reserved/sso.amazonaws.com/us-west-2/AWSReservedSSO_Admin_abc';

/** Keyed items for the two join tables: `primary` holds every acknowledged
 *  write; `replica` is what an eventually consistent GetItem returns. */
type Table = Map<string, Record<string, unknown>>;
let primary: Record<string, Table>;
let replica: Record<string, Table>;
const replicate = () => {
  for (const name of Object.keys(primary)) replica[name] = new Map(primary[name]);
};
const joinTables = () => [process.env.IDENTITY_CACHE_TABLE!, process.env.PENDING_METER_TABLE!];

const invocationLog: BedrockInvocationLog = {
  schemaType: 'ModelInvocationLog',
  timestamp: '2026-11-17T06:46:34Z',
  region: 'us-west-2',
  requestId: REQUEST_ID,
  operation: 'Converse',
  modelId: 'anthropic.claude-3-haiku-20240307-v1:0',
  input: { inputTokenCount: 100 },
  output: { outputTokenCount: 50 },
};

const cloudTrailEvent = {
  'detail-type': 'AWS API Call via CloudTrail',
  detail: {
    eventTime: '2026-11-17T06:46:34Z',
    eventSource: 'bedrock.amazonaws.com',
    eventName: 'Converse',
    awsRegion: 'us-west-2',
    requestID: REQUEST_ID,
    userIdentity: {
      type: 'AssumedRole',
      arn: 'arn:aws:sts::123456789012:assumed-role/AWSReservedSSO_Admin_abc/alice@example.com',
      principalId: 'AROAEXAMPLE:alice@example.com',
      sessionContext: {
        sessionIssuer: {
          type: 'Role',
          arn: 'arn:aws:iam::123456789012:role/aws-reserved/sso.amazonaws.com/us-west-2/AWSReservedSSO_Admin_abc',
          userName: 'AWSReservedSSO_Admin_abc',
        },
      },
    },
  },
} as unknown as Parameters<typeof identityCache.handler>[0];

const spendRowPrincipals = () => vi.mocked(ddb.send).mock.calls
  .map(([command]): unknown => command)
  .filter((command): command is TransactWriteCommand => command instanceof TransactWriteCommand)
  .map((command) => command.input.TransactItems![1].Update!.Key!.principal as string);

beforeEach(() => {
  primary = Object.fromEntries(joinTables().map((name) => [name, new Map()]));
  replica = Object.fromEntries(joinTables().map((name) => [name, new Map()]));
  putEvents.mockResolvedValue({ FailedEntryCount: 0, Entries: [{ EventId: 'e-1' }] });
  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof PutCommand) {
      const { TableName, Item } = command.input;
      primary[TableName!]?.set(Item!.requestId as string, Item!);
      return {};
    }
    if (command instanceof DeleteCommand) {
      const { TableName, Key } = command.input;
      primary[TableName!]?.delete(Key!.requestId as string);
      return {};
    }
    if (command instanceof GetCommand) {
      const { TableName, Key, ConsistentRead } = command.input;
      const source = ConsistentRead ? primary : replica;
      const table = source[TableName!];
      return { Item: table?.get(Key!.requestId as string) };
    }
    if (command instanceof TransactWriteCommand || command instanceof UpdateCommand) return {};
    return {};
  }) as never);
});

afterEach(() => {
  vi.mocked(ddb.send).mockReset();
  putEvents.mockReset();
});

describe('identity-arrived drain', () => {
  it('writes the sso-user lens row when the drain runs right after identity-cache wrote the identity', async () => {
    // 1. Invocation log lands first: no identity yet, payload is parked.
    await meter.handler({
      'detail-type': 'bbg.bedrock-invocation',
      detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(invocationLog) },
    });
    expect(primary[process.env.PENDING_METER_TABLE!].has(REQUEST_ID)).toBe(true);
    // The parked row has had time to replicate before CloudTrail delivers.
    replicate();

    // 2. CloudTrail event: identity-cache Puts IdentityCache, sees the parked
    //    row and emits identity-arrived straight away.
    await identityCache.handler(cloudTrailEvent);
    expect(primary[process.env.IDENTITY_CACHE_TABLE!].get(REQUEST_ID)?.ssoUser).toBe('alice@example.com');
    expect(putEvents).toHaveBeenCalledTimes(1);
    const entry = (putEvents.mock.calls[0][0] as { input: { Entries: Array<{ DetailType: string; Detail: string }> } })
      .input.Entries[0];

    // 3. The meter drains the parked row before the IdentityCache Put has
    //    reached every replica.
    await meter.handler({ 'detail-type': entry.DetailType, detail: JSON.parse(entry.Detail) });

    expect(primary[process.env.PENDING_METER_TABLE!].has(REQUEST_ID)).toBe(false);
    expect(spendRowPrincipals()).toEqual([
      ROLE_PRINCIPAL,
      'principal#sso-user#alice@example.com',
    ]);
  });
});
