/**
 * A default budget materialized from the defaults row carries the defaults'
 * `rpm`/`tpm` (BBG-RATELIMITS-DEFAULTS) so principals without an explicit
 * budget get the same runaway-loop protection. Enforcement can only act on
 * that rpm/tpm if the meter writes the per-minute RateCounters buckets for
 * the principal's invocations.
 *
 * Once the meter has materialized a rate-limited default budget, every
 * invocation it meters for that principal lands in a rate bucket, starting
 * with the invocation that triggered the materialization, exactly as for a
 * principal with an explicit rpm budget.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { GetRoleCommand, IAMClient } from '@aws-sdk/client-iam';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import type { BedrockInvocationLog } from '../src/meter/index.js';
import { ddb } from '../src/shared/ddb.js';
import { DEFAULTS_PRINCIPAL, DEFAULTS_TARGET } from '../src/shared/defaults.js';

vi.mock('../src/shared/ddb.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/shared/ddb.js')>(),
  ddb: { send: vi.fn() },
}));

process.env.RUNNING_SPEND_TABLE = 'test-bbg-running-spend';
process.env.METER_DEDUP_TABLE = 'test-bbg-meter-dedup';
process.env.IDENTITY_CACHE_TABLE = 'test-bbg-identity-cache';
process.env.PENDING_METER_TABLE = 'test-bbg-pending-meter';
process.env.PRINCIPALS_SEEN_TABLE = 'test-bbg-principals-seen';
process.env.AGENT_SESSIONS_TABLE = 'test-bbg-agent-sessions';
process.env.PRICING_TABLE = 'test-bbg-pricing';
process.env.BUDGETS_TABLE = 'test-bbg-budgets';
process.env.RATE_COUNTERS_TABLE = 'test-bbg-rate-counters';
const { handler: meter } = await import('../src/meter/index.js');

const ACCOUNT = '111122223333';
const MODEL = 'anthropic.claude-sonnet-4-6';
const TARGET = `model#${MODEL}`;
const RPM = 2;

const sessionArn = (role: string) => `arn:aws:sts::${ACCOUNT}:assumed-role/${role}/worker`;
const principalOf = (role: string) => `principal#arn:aws:iam::${ACCOUNT}:role/${role}`;

const log = (role: string, requestId: string): BedrockInvocationLog => ({
  schemaType: 'ModelInvocationLog',
  timestamp: '2026-11-17T06:46:34Z',
  region: 'us-west-2',
  requestId,
  operation: 'Converse',
  modelId: MODEL,
  input: { inputTokenCount: 1200 },
  output: { outputTokenCount: 300 },
  identity: { arn: sessionArn(role) },
});

const remote = (l: BedrockInvocationLog) => ({
  'detail-type': 'bbg.bedrock-invocation',
  detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(l) },
});

const budgetKey = (principal: unknown, target: unknown) => `${String(principal)}|${String(target)}`;

const tables = new Map<string, Map<string, Record<string, unknown>>>();
const table = (name: string | undefined) => {
  const k = name ?? '';
  if (!tables.has(k)) tables.set(k, new Map());
  return tables.get(k)!;
};
const budgets = () => table(process.env.BUDGETS_TABLE);
const dedup = new Set<string>();
let committedPrimary: string[];
let rateBucketRequests: Map<string, number>;

const putBudget = (item: Record<string, unknown>) => {
  budgets().set(budgetKey(item.principal, item.target), item);
};

beforeEach(() => {
  tables.clear();
  dedup.clear();
  committedPrimary = [];
  rateBucketRequests = new Map();
  // Default-deny baseline is on, with runaway-loop protection (rpm).
  putBudget({
    principal: DEFAULTS_PRINCIPAL,
    target: DEFAULTS_TARGET,
    enabled: true,
    limitUsd: 50,
    rpm: RPM,
  });
  vi.spyOn(EventBridgeClient.prototype, 'send').mockResolvedValue({ FailedEntryCount: 0 } as never);
  vi.spyOn(IAMClient.prototype, 'send').mockImplementation((async (command: unknown) => {
    if (command instanceof GetRoleCommand) {
      return { Role: { Arn: `arn:aws:iam::${ACCOUNT}:role/${command.input.RoleName}` } };
    }
    return { Tags: [] };
  }) as never);
  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof TransactWriteCommand) {
      const items = command.input.TransactItems!;
      const spend = items.find((item) => item.Update)!;
      const reasons = items.map((item) =>
        item.Put && dedup.has(item.Put.Item!.id as string) ? 'ConditionalCheckFailed' : 'None');
      if (reasons.includes('ConditionalCheckFailed')) {
        throw Object.assign(new Error('cancelled'), {
          name: 'TransactionCanceledException',
          CancellationReasons: reasons.map((Code) => ({ Code })),
        });
      }
      for (const item of items) if (item.Put) dedup.add(item.Put.Item!.id as string);
      // The rate-bucket ADD commits in a transaction with its replay marker.
      if (spend.Update!.TableName === process.env.RATE_COUNTERS_TABLE) {
        const principal = spend.Update!.Key!.principal as string;
        rateBucketRequests.set(
          principal,
          (rateBucketRequests.get(principal) ?? 0) + (spend.Update!.ExpressionAttributeValues![':one'] as number),
        );
        return {};
      }
      if (spend.Update!.ExpressionAttributeValues?.[':ilens'] === undefined) {
        committedPrimary.push(spend.Update!.Key!.principal as string);
      }
      return {};
    }
    if (command instanceof UpdateCommand) {
      const { TableName, Key, ExpressionAttributeValues } = command.input;
      if (TableName === process.env.RATE_COUNTERS_TABLE) {
        const principal = Key!.principal as string;
        rateBucketRequests.set(
          principal,
          (rateBucketRequests.get(principal) ?? 0) + (ExpressionAttributeValues![':one'] as number),
        );
      }
      return {};
    }
    if (command instanceof PutCommand) {
      const { TableName, Item, ConditionExpression } = command.input;
      if (TableName === process.env.BUDGETS_TABLE) {
        const key = budgetKey(Item!.principal, Item!.target);
        if (ConditionExpression === 'attribute_not_exists(principal)' && budgets().has(key)) {
          throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
        }
        budgets().set(key, Item!);
        return {};
      }
      table(TableName).set(Item!.requestId as string, Item!);
      return {};
    }
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input;
      if (TableName === process.env.BUDGETS_TABLE) {
        const item = budgets().get(budgetKey(Key!.principal, Key!.target));
        return item ? { Item: item } : {};
      }
      const item = Key?.requestId ? table(TableName).get(Key.requestId as string) : undefined;
      return item ? { Item: item } : {};
    }
    return {};
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('rate buckets for rate-limited budgets', () => {
  it('writes a rate bucket per invocation for a principal with an explicit rpm budget', async () => {
    const role = 'ExplicitRpmRole';
    putBudget({
      principal: principalOf(role), target: TARGET, limitUsd: 100, enabled: true, action: 'deny', rpm: RPM,
    });

    for (let i = 0; i < 3; i += 1) await meter(remote(log(role, `explicit-${i}`)));

    expect(committedPrimary.filter((p) => p === principalOf(role))).toHaveLength(3);
    expect(rateBucketRequests.get(principalOf(role))).toBe(3);
  });

  it('writes a rate bucket per invocation once a default budget with rpm is materialized', async () => {
    const role = 'FirstSeenRole';

    // A burst above rpm from a principal with no budget of its own.
    for (let i = 0; i < 3; i += 1) await meter(remote(log(role, `burst-${i}`)));

    // The meter materialized a default budget carrying the defaults' rpm...
    expect(budgets().get(budgetKey(principalOf(role), TARGET)))
      .toMatchObject({ source: 'default', rpm: RPM });
    expect(committedPrimary.filter((p) => p === principalOf(role))).toHaveLength(3);

    // ...so every metered invocation must count toward that rpm.
    expect(rateBucketRequests.get(principalOf(role)) ?? 0).toBe(3);
  });
});
