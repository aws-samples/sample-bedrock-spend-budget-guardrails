/**
 * meter with a failing RateCounters table. A failed rate-bucket write fails
 * the invocation for a retry, but only after the dollar spend of every row
 * of the request (model, profile, identity lens) is booked, so a
 * RateCounters fault never turns off USD metering.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { GetRoleCommand, IAMClient } from '@aws-sdk/client-iam';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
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

const ACCOUNT = '111122223333';
const principalOf = (role: string) => `principal#arn:aws:iam::${ACCOUNT}:role/${role}`;
const MODEL_ID = 'openai.gpt-6-astra';
const MODEL_TARGET = `model#${MODEL_ID}`;
const PROFILE_ARN = `arn:aws:bedrock:us-west-2:${ACCOUNT}:inference-profile/us.openai.gpt-6-astra`;
const PROFILE_TARGET = `profile#${PROFILE_ARN}`;
const PRICING = { inputPer1k: 0.011, cacheWritePer1k: 0.01375, cacheReadPer1k: 0.0011, outputPer1k: 0.055 };
const SSO_USER = 'alice@example.com';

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
let spendRows: string[];
let rateTableDown: boolean;

const cancelled = (codes: string[]) => Object.assign(new Error('Transaction cancelled'), {
  name: 'TransactionCanceledException',
  CancellationReasons: codes.map((Code) => ({ Code })),
});

beforeEach(() => {
  budgets.clear();
  dedup.clear();
  spendRows = [];
  rateTableDown = false;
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
      const update = items.find((item) => item.Update)!.Update!;
      if (rateTableDown && update.TableName === process.env.RATE_COUNTERS_TABLE) {
        throw Object.assign(new Error('Throughput exceeds the current capacity'), {
          name: 'ProvisionedThroughputExceededException',
        });
      }
      const codes = items.map((item) =>
        item.Put && dedup.has(item.Put.Item!.id as string) ? 'ConditionalCheckFailed' : 'None');
      if (codes.includes('ConditionalCheckFailed')) throw cancelled(codes);
      for (const item of items) if (item.Put) dedup.add(item.Put.Item!.id as string);
      if (update.TableName === process.env.RUNNING_SPEND_TABLE) {
        spendRows.push(`${String(update.Key!.principal)}|${String(update.Key!.sk)}`);
      }
      return {};
    }
    if (command instanceof PutCommand) return {};
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input;
      if (TableName === process.env.IDENTITY_CACHE_TABLE) {
        const role = String(Key!.requestId).split(':')[0];
        return { Item: { requestId: Key!.requestId, principal: principalOf(role), ssoUser: SSO_USER } };
      }
      if (TableName === process.env.PRICING_TABLE && Key!.model === MODEL_ID) {
        return { Item: { model: MODEL_ID, ...PRICING } };
      }
      if (TableName === process.env.BUDGETS_TABLE) {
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

const rowsOf = (principal: string) => spendRows.filter((r) => r.startsWith(`${principal}|`)).map((r) => r.split('|')[1]);

describe('meter with a healthy RateCounters table', () => {
  it('books model, profile and lens rows', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2032-01-01T00:00:00Z'));
    const role = 'HealthyRole';
    putBudget({ principal: principalOf(role), target: MODEL_TARGET, limitUsd: 100, enabled: true, action: 'deny', rpm: 5 });
    await deliver(remote(log(role, `${role}:req-1`, PROFILE_ARN)));
    expect({
      role: rowsOf(principalOf(role)),
      lens: rowsOf(`principal#sso-user#${SSO_USER}`).length,
    }).toEqual({
      role: [`period#2026-11#target#${MODEL_TARGET}`, `period#2026-11#target#${PROFILE_TARGET}`],
      lens: 1,
    });
  });
});

describe('meter with a failing RateCounters table', () => {
  it('still books the profile and identity-lens spend when every rate-bucket write fails', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2032-01-02T00:00:00Z'));
    const role = 'ThrottledRateRole';
    putBudget({ principal: principalOf(role), target: MODEL_TARGET, limitUsd: 100, enabled: true, action: 'deny', rpm: 5 });
    rateTableDown = true;

    await deliver(remote(log(role, `${role}:req-1`, PROFILE_ARN)));

    expect({
      role: rowsOf(principalOf(role)),
      lens: rowsOf(`principal#sso-user#${SSO_USER}`).length,
    }).toEqual({
      role: [`period#2026-11#target#${MODEL_TARGET}`, `period#2026-11#target#${PROFILE_TARGET}`],
      lens: 1,
    });
  });
});
