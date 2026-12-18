/**
 * One Bedrock invocation must count once in the principal's rate buckets.
 *
 * An invocation through an inference profile is metered onto two spend rows:
 * `model#<id>` and `profile#<arn>`. Both rows are rate-limited when the
 * principal has rpm/tpm on both targets, which is exactly what default-budget
 * materialization produces (it copies the defaults row's rpm/tpm onto every
 * principal × target it creates). The RateCounters row is keyed by
 * (principal, bucket) only, and enforcement sums those buckets per principal
 * and compares the sum with rpm/tpm. So the bucket must record one request
 * and the invocation's tokens once, not once per spend row, and a rate limit
 * set only on the profile target must still be counted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GetCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { BedrockInvocationLog } from '../src/meter/index.js';
import { ddb } from '../src/shared/ddb.js';
import { bucketKeyFor } from '../src/shared/rate-limits.js';

vi.mock('../src/shared/ddb.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/shared/ddb.js')>(),
  ddb: { send: vi.fn() },
}));

process.env.RUNNING_SPEND_TABLE = 'test-bbg-running-spend';
process.env.METER_DEDUP_TABLE = 'test-bbg-meter-dedup';
process.env.IDENTITY_CACHE_TABLE = 'test-bbg-identity-cache';
process.env.PRICING_TABLE = 'test-bbg-pricing';
process.env.BUDGETS_TABLE = 'test-bbg-budgets';
process.env.RATE_COUNTERS_TABLE = 'test-bbg-rate-counters';
const { handler } = await import('../src/meter/index.js');

const ROLE = 'SomeAdminRole';
const PROFILE_ONLY_ROLE = 'ProfileRateRole';
const principalOf = (role: string) => `principal#arn:aws:iam::111122223333:role/${role}`;
const PRINCIPAL = principalOf(ROLE);
const PROFILE_ONLY_PRINCIPAL = principalOf(PROFILE_ONLY_ROLE);
const MODEL_ID = 'openai.gpt-6-astra';
const PROFILE_ARN = 'arn:aws:bedrock:us-west-2:111122223333:inference-profile/us.openai.gpt-6-astra';
const ASTRA_PRICING = { inputPer1k: 0.011, cacheWritePer1k: 0.01375, cacheReadPer1k: 0.0011, outputPer1k: 0.055 };
const INPUT_TOKENS = 1_200;
const OUTPUT_TOKENS = 600;

// The rows default-budget materialization writes for a principal when the
// defaults row carries rpm=2.
const materializedBudget = (principal: string, target: string) => ({
  principal, target, limitUsd: 100, enabled: true, action: 'deny',
  window: 'monthly', source: 'default', rpm: 2,
});
const BUDGETS: Record<string, Record<string, unknown>> = {
  [`${PRINCIPAL}|model#${MODEL_ID}`]: materializedBudget(PRINCIPAL, `model#${MODEL_ID}`),
  [`${PRINCIPAL}|profile#${PROFILE_ARN}`]: materializedBudget(PRINCIPAL, `profile#${PROFILE_ARN}`),
  // A USD-only model budget next to a profile budget with rpm.
  [`${PROFILE_ONLY_PRINCIPAL}|model#${MODEL_ID}`]: {
    principal: PROFILE_ONLY_PRINCIPAL, target: `model#${MODEL_ID}`, limitUsd: 100, enabled: true,
    action: 'deny', window: 'monthly',
  },
  [`${PROFILE_ONLY_PRINCIPAL}|profile#${PROFILE_ARN}`]:
    materializedBudget(PROFILE_ONLY_PRINCIPAL, `profile#${PROFILE_ARN}`),
};

const invocationThroughProfile = (
  requestId: string,
  timestamp: string,
  role = ROLE,
): BedrockInvocationLog => ({
  schemaType: 'ModelInvocationLog',
  timestamp,
  region: 'us-west-2',
  inferenceRegion: 'us-east-1',
  requestId,
  operation: 'Converse',
  modelId: PROFILE_ARN,
  input: { inputTokenCount: INPUT_TOKENS },
  output: { outputTokenCount: OUTPUT_TOKENS },
  identity: { arn: `arn:aws:sts::111122223333:assumed-role/${role}/some-session` },
});

const invoke = (log: BedrockInvocationLog) => handler({
  'detail-type': 'bbg.bedrock-invocation',
  detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(log) },
});

/** In-memory RateCounters table that applies the meter's ADD updates. */
let rateCounters: Map<string, { requestCount: number; tokenCount: number }>;

beforeEach(() => {
  rateCounters = new Map();
  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    // The rate-bucket ADD commits in a transaction with its replay marker.
    const rateUpdate = command instanceof TransactWriteCommand
      ? command.input.TransactItems?.find((item) => item.Update?.TableName === process.env.RATE_COUNTERS_TABLE)?.Update
      : undefined;
    if (command instanceof TransactWriteCommand && !rateUpdate) return {};
    if (rateUpdate) {
      const { Key, ExpressionAttributeValues } = rateUpdate;
      const key = `${String(Key?.principal)}|${String(Key?.bucket)}`;
      const row = rateCounters.get(key) ?? { requestCount: 0, tokenCount: 0 };
      row.requestCount += ExpressionAttributeValues?.[':one'] as number;
      row.tokenCount += ExpressionAttributeValues?.[':tok'] as number;
      rateCounters.set(key, row);
      return {};
    }
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input;
      if (TableName === process.env.IDENTITY_CACHE_TABLE) {
        const role = String(Key?.requestId).startsWith('req-profile-only') ? PROFILE_ONLY_ROLE : ROLE;
        return { Item: { requestId: Key?.requestId, principal: principalOf(role) } };
      }
      if (TableName === process.env.PRICING_TABLE && Key?.model === MODEL_ID) return { Item: { model: MODEL_ID, ...ASTRA_PRICING } };
      if (TableName === process.env.BUDGETS_TABLE) {
        const item = BUDGETS[`${String(Key?.principal)}|${String(Key?.target)}`];
        return item ? { Item: item } : {};
      }
    }
    return {};
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('meter rate-limit buckets', () => {
  it('counts an inference-profile invocation once in the principal rate bucket', async () => {
    const timestamp = new Date().toISOString();
    await invoke(invocationThroughProfile('req-profile-1', timestamp));

    const bucket = rateCounters.get(`${PRINCIPAL}|${bucketKeyFor(new Date(timestamp))}`);
    // One invocation: one request, and its input + output tokens once. With
    // rpm=2 a doubled count would already meet the limit and enforcement
    // would deny this principal after a single request.
    expect(bucket).toEqual({ requestCount: 1, tokenCount: INPUT_TOKENS + OUTPUT_TOKENS });
  });

  it('counts an inference-profile invocation once when only the profile budget has rpm', async () => {
    const timestamp = new Date().toISOString();
    await invoke(invocationThroughProfile('req-profile-only-1', timestamp, PROFILE_ONLY_ROLE));

    const bucket = rateCounters.get(`${PROFILE_ONLY_PRINCIPAL}|${bucketKeyFor(new Date(timestamp))}`);
    expect(bucket).toEqual({ requestCount: 1, tokenCount: INPUT_TOKENS + OUTPUT_TOKENS });
  });
});
