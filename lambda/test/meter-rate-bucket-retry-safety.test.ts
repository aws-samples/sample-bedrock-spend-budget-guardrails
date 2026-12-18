/**
 * meter rate buckets and default budgets across failed and retried
 * invocations, simulating Lambda's retry of a failed invocation the way the
 * CloudWatch Logs / EventBridge async invoke does: a request is counted once
 * in RateCounters, and a failed defaults read is retried rather than metered
 * to the monthly row.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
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
process.env.PRICING_TABLE = 'test-bbg-pricing';
process.env.BUDGETS_TABLE = 'test-bbg-budgets';
process.env.RATE_COUNTERS_TABLE = 'test-bbg-rate-counters';
const { handler } = await import('../src/meter/index.js');

const ACCOUNT = '111122223333';
const principalOf = (role: string) => `principal#arn:aws:iam::${ACCOUNT}:role/${role}`;
const MODEL_ID = 'openai.gpt-6-astra';
const MODEL_TARGET = `model#${MODEL_ID}`;
const PROFILE_ARN = `arn:aws:bedrock:us-west-2:${ACCOUNT}:inference-profile/us.openai.gpt-6-astra`;
const PROFILE_TARGET = `profile#${PROFILE_ARN}`;
const PRICING = { inputPer1k: 0.011, cacheWritePer1k: 0.01375, cacheReadPer1k: 0.0011, outputPer1k: 0.055 };

const log = (role: string, requestId: string, modelId = MODEL_ID): BedrockInvocationLog => ({
  schemaType: 'ModelInvocationLog',
  timestamp: '2026-11-17T06:46:34Z',
  region: 'us-west-2',
  requestId,
  operation: 'Converse',
  modelId,
  input: { inputTokenCount: 1_200 },
  output: { outputTokenCount: 300 },
  identity: { arn: `arn:aws:sts::${ACCOUNT}:assumed-role/${role}/worker` },
});

const remote = (l: BedrockInvocationLog) => ({
  'detail-type': 'bbg.bedrock-invocation',
  detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(l) },
});

/** One delivery plus Lambda's async retries (2) while the invocation fails. */
const deliver = async (event: unknown): Promise<number> => {
  let attempts = 0;
  for (let i = 0; i < 3; i++) {
    attempts++;
    try {
      await handler(event);
      return attempts;
    } catch {
      // Lambda retries a failed async invocation.
    }
  }
  return attempts;
};

const budgets = new Map<string, Record<string, unknown>>();
const budgetKey = (p: unknown, t: unknown) => `${String(p)}|${String(t)}`;
const putBudget = (item: Record<string, unknown>) => budgets.set(budgetKey(item.principal, item.target), item);
const dedup = new Set<string>();
const rateCounts = new Map<string, number>();
let spendSks: string[];
/** Inject failures into transactions: return an error to throw, or undefined. */
let injectTransact: (items: NonNullable<TransactWriteCommand['input']['TransactItems']>) => Error | undefined;
let failDefaultsReads: number;

const cancelled = (codes: string[]) => Object.assign(new Error('Transaction cancelled'), {
  name: 'TransactionCanceledException',
  CancellationReasons: codes.map((Code) => ({ Code })),
});

beforeEach(() => {
  budgets.clear();
  dedup.clear();
  rateCounts.clear();
  spendSks = [];
  injectTransact = () => undefined;
  failDefaultsReads = 0;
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
      const injected = injectTransact(items);
      if (injected) throw injected;
      const codes = items.map((item) =>
        item.Put && dedup.has(item.Put.Item!.id as string) ? 'ConditionalCheckFailed' : 'None');
      if (codes.includes('ConditionalCheckFailed')) throw cancelled(codes);
      for (const item of items) if (item.Put) dedup.add(item.Put.Item!.id as string);
      const update = items.find((item) => item.Update)!.Update!;
      if (update.TableName === process.env.RATE_COUNTERS_TABLE) {
        const p = String(update.Key!.principal);
        rateCounts.set(p, (rateCounts.get(p) ?? 0) + Number(update.ExpressionAttributeValues![':one']));
      } else if (update.TableName === process.env.RUNNING_SPEND_TABLE) {
        spendSks.push(String(update.Key!.sk));
      }
      return {};
    }
    if (command instanceof PutCommand) {
      const { TableName, Item, ConditionExpression } = command.input;
      if (TableName === process.env.BUDGETS_TABLE) {
        const key = budgetKey(Item!.principal, Item!.target);
        if (ConditionExpression === 'attribute_not_exists(principal)' && budgets.has(key)) {
          throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
        }
        budgets.set(key, Item!);
      }
      return {};
    }
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input;
      if (TableName === process.env.IDENTITY_CACHE_TABLE) {
        const role = String(Key!.requestId).split(':')[0];
        return { Item: { requestId: Key!.requestId, principal: principalOf(role) } };
      }
      if (TableName === process.env.PRICING_TABLE && Key!.model === MODEL_ID) {
        return { Item: { model: MODEL_ID, ...PRICING } };
      }
      if (TableName === process.env.BUDGETS_TABLE) {
        if (failDefaultsReads > 0 && Key!.principal === DEFAULTS_PRINCIPAL && Key!.target === DEFAULTS_TARGET) {
          failDefaultsReads -= 1;
          throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
        }
        const item = budgets.get(budgetKey(Key!.principal, Key!.target));
        return item ? { Item: { ...item } } : {};
      }
    }
    return {};
  }) as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('meter rate buckets and default budgets on a normal delivery', () => {
  it('counts a request once with no injected failure', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2030-12-01T00:00:00Z'));
    const role = 'ControlRole';
    putBudget({ principal: principalOf(role), target: MODEL_TARGET, limitUsd: 100, enabled: true, action: 'deny', rpm: 5 });
    expect(await deliver(remote(log(role, `${role}:req-1`)))).toBe(1);
    expect(rateCounts.get(principalOf(role))).toBe(1);
  });

  it('books a first-seen principal to the default daily row when the defaults read succeeds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2030-12-02T00:00:00Z'));
    putBudget({
      principal: DEFAULTS_PRINCIPAL, target: DEFAULTS_TARGET, enabled: true, limitUsd: 50, window: 'daily', rpm: 2,
    });
    const role = 'ControlFirstSeen';
    await deliver(remote(log(role, `${role}:req-1`)));
    expect({ spendSks, rate: rateCounts.get(principalOf(role)) ?? 0 }).toEqual({
      spendSks: [`period#daily:2026-11-17#target#${MODEL_TARGET}`],
      rate: 1,
    });
  });
});

describe('meter rate buckets and default budgets across retries', () => {
  it('counts a request once when its rate-bucket transaction keeps losing to concurrent writers', async () => {
    // Every meter invocation of a hot principal now commits the bucket ADD in
    // a transaction; concurrent transactions on the same (principal, minute)
    // item cancel each other with TransactionConflict. A plain ADD never did.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2031-01-01T00:00:00Z'));
    const role = 'HotRole';
    putBudget({ principal: principalOf(role), target: MODEL_TARGET, limitUsd: 100, enabled: true, action: 'deny', rpm: 5 });
    let conflicts = 4; // commitOnce's TRANSACTION_ATTEMPTS
    injectTransact = (items) => {
      const isRate = items.some((item) => item.Update?.TableName === process.env.RATE_COUNTERS_TABLE);
      if (isRate && conflicts > 0) {
        conflicts--;
        return cancelled(['None', 'TransactionConflict']);
      }
      return undefined;
    };

    await deliver(remote(log(role, `${role}:req-1`)));

    expect(spendSks).toHaveLength(1);
    expect(rateCounts.get(principalOf(role)) ?? 0).toBe(1);
  });

  it('counts a profile invocation once when the model budget loses rpm between two attempts', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2031-02-01T00:00:00Z'));
    const role = 'ChangeRole';
    const p = principalOf(role);
    putBudget({ principal: p, target: MODEL_TARGET, limitUsd: 100, enabled: true, action: 'deny', rpm: 5 });
    putBudget({ principal: p, target: PROFILE_TARGET, limitUsd: 100, enabled: true, action: 'deny', rpm: 5 });
    // Attempt 1: the model spend commits, then the profile spend commit
    // fails (5xx after the SDK's retries), so the invocation fails before
    // the bucket, which is written after every spend row.
    let failProfileOnce = true;
    injectTransact = (items) => {
      const sk = items.find((item) => item.Update?.TableName === process.env.RUNNING_SPEND_TABLE)?.Update?.Key?.sk;
      if (failProfileOnce && String(sk ?? '').endsWith(PROFILE_TARGET)) {
        failProfileOnce = false;
        return Object.assign(new Error('Internal server error'), { name: 'InternalServerError' });
      }
      return undefined;
    };
    await expect(handler(remote(log(role, `${role}:req-1`, PROFILE_ARN)))).rejects.toThrow();
    expect(rateCounts.get(p)).toBeUndefined();

    // Before the retry an operator makes the model budget USD-only; the retry
    // lands on a container whose 5-minute meta cache has expired.
    putBudget({ principal: p, target: MODEL_TARGET, limitUsd: 100, enabled: true, action: 'deny' });
    vi.setSystemTime(new Date('2031-02-01T00:06:00Z'));
    await handler(remote(log(role, `${role}:req-1`, PROFILE_ARN)));

    expect(rateCounts.get(p)).toBe(1);
  });

  it('counts a profile invocation once when it is delivered again after the model budget lost rpm', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2031-02-02T00:00:00Z'));
    const role = 'RedeliverRole';
    const p = principalOf(role);
    putBudget({ principal: p, target: MODEL_TARGET, limitUsd: 100, enabled: true, action: 'deny', rpm: 5 });
    putBudget({ principal: p, target: PROFILE_TARGET, limitUsd: 100, enabled: true, action: 'deny', rpm: 5 });
    // First delivery: every row and the model-owned bucket are written.
    await handler(remote(log(role, `${role}:req-1`, PROFILE_ARN)));
    expect(rateCounts.get(p)).toBe(1);

    // The same log is delivered again after the model budget became
    // USD-only, on a container whose 5-minute meta cache has expired: the
    // profile row now owns the bucket.
    putBudget({ principal: p, target: MODEL_TARGET, limitUsd: 100, enabled: true, action: 'deny' });
    vi.setSystemTime(new Date('2031-02-02T00:06:00Z'));
    await handler(remote(log(role, `${role}:req-1`, PROFILE_ARN)));

    expect(rateCounts.get(p)).toBe(1);
  });

  it('meters a first-seen principal into the default window when one defaults read fails', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2031-03-01T00:00:00Z'));
    putBudget({
      principal: DEFAULTS_PRINCIPAL, target: DEFAULTS_TARGET, enabled: true, limitUsd: 50, window: 'daily', rpm: 2,
    });
    const role = 'FirstSeenRole';
    failDefaultsReads = 1;

    await deliver(remote(log(role, `${role}:req-1`)));

    // The request's spend belongs to the default budget's daily row and
    // counts toward its rpm, as it does when the defaults read succeeds.
    expect({ spendSks, rate: rateCounts.get(principalOf(role)) ?? 0 }).toEqual({
      spendSks: [`period#daily:2026-11-17#target#${MODEL_TARGET}`],
      rate: 1,
    });
  });
});
