/**
 * Enforcement reads the RateCounters buckets of a budget with rpm/tpm before
 * it checks the budget's dollar limit. The rate signal is additive to the
 * dollar signal: a RateCounters read that fails (for example a throttled
 * BatchGet on the principal's partition) must not stop the dollar check of
 * the same stream record, which is not redelivered once the handler has
 * logged the error. That holds for the budget whose rate read failed and for
 * the wildcard budget evaluated after it.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bucketKeysForWindow } from '../src/shared/rate-limits';

beforeAll(() => {
  process.env.BUDGETS_TABLE = 'test-budgets';
  process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
  process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
  process.env.RATE_COUNTERS_TABLE = 'test-rate-counters';
  process.env.AWS_ACCOUNT_ID = '123456789012';
});

const iamSendMock = vi.fn();
vi.mock('@aws-sdk/client-iam', () => {
  class FakeCommand {
    constructor(public readonly input: unknown) {}
  }
  return {
    IAMClient: vi.fn().mockImplementation(function () { return { send: iamSendMock }; }),
    AttachUserPolicyCommand: class extends FakeCommand {
      readonly _kind = 'AttachUserPolicyCommand';
    },
    AttachRolePolicyCommand: class extends FakeCommand {
      readonly _kind = 'AttachRolePolicyCommand';
    },
    CreatePolicyCommand: class extends FakeCommand {
      readonly _kind = 'CreatePolicyCommand';
    },
    GetPolicyCommand: class extends FakeCommand {
      readonly _kind = 'GetPolicyCommand';
    },
  };
});

const ddbSendMock = vi.fn();
vi.mock('../src/shared/ddb.js', () => ({
  ddb: { send: (cmd: unknown) => ddbSendMock(cmd) },
  periodFor: () => '2026-05',
  periodEndEpochFor: () => 0,
  oneHourFromNowEpoch: () => 0,
}));

const metricNames: string[] = [];
vi.mock('../src/shared/powertools.js', async () => {
  const real = await vi.importActual<typeof import('@aws-lambda-powertools/metrics')>(
    '@aws-lambda-powertools/metrics',
  );
  return {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    metrics: {
      addMetric: (name: string) => { metricNames.push(name); },
      addDimension: vi.fn(),
      publishStoredMetrics: vi.fn(),
      singleMetric: () => ({
        addDimension: vi.fn(),
        addMetric: (name: string) => { metricNames.push(name); },
      }),
    },
    MetricUnit: real.MetricUnit,
  };
});

const NOW = new Date('2026-05-20T12:00:30Z');
const PRINCIPAL = 'principal#arn:aws:iam::123456789012:user/alice';
const TARGET = 'model#anthropic.claude-opus-4-7-v1';
const WILDCARD = 'model#*';
const RATE_TABLE = 'test-rate-counters';

// The 60 s window sums the current and the previous minute bucket.
const [CURRENT_BUCKET, PREVIOUS_BUCKET] = bucketKeysForWindow(60, NOW);
// 6 requests in the window against the budget's rpm of 5.
const BUCKET_COUNTS: Record<string, number> = { [CURRENT_BUCKET]: 2, [PREVIOUS_BUCKET]: 4 };

type Command = { constructor: { name: string }; input: Record<string, unknown> };
type BucketKey = { principal: string; bucket: string };

let batchGetFails = false;
let spendUsd = '1.5';
let exactBudget: Record<string, unknown> | undefined;
let wildcardBudget: Record<string, unknown> | undefined;

const rateAndUsdDenyBudget = {
  principal: PRINCIPAL,
  target: TARGET,
  limitUsd: 100,
  action: 'deny',
  enabled: true,
  rpm: 5,
};

const bucketItem = (bucket: string) => ({
  principal: PRINCIPAL,
  bucket,
  requestCount: BUCKET_COUNTS[bucket],
  tokenCount: 0,
});

const dispatchDdb = (cmd: Command): unknown => {
  const name = cmd.constructor.name;
  if (name === 'GetCommand') {
    const key = cmd.input.Key as { target?: string };
    if (key.target === TARGET && exactBudget) return { Item: exactBudget };
    if (key.target === WILDCARD && wildcardBudget) return { Item: wildcardBudget };
    return {};
  }
  if (name === 'BatchGetCommand') {
    if (batchGetFails) {
      throw Object.assign(new Error('Throughput exceeds the current capacity of your table or index.'), {
        name: 'ProvisionedThroughputExceededException',
      });
    }
    const requestItems = cmd.input.RequestItems as Record<string, { Keys: BucketKey[] }>;
    const keys = requestItems[RATE_TABLE].Keys;
    return {
      Responses: {
        [RATE_TABLE]: keys.filter((k) => k.bucket in BUCKET_COUNTS).map((k) => bucketItem(k.bucket)),
      },
      UnprocessedKeys: {},
    };
  }
  if (name === 'QueryCommand') return { Items: [] };
  if (name === 'UpdateCommand') return {};
  throw new Error(`Unexpected DDB command in test: ${name}`);
};

const streamEvent = () => ({
  Records: [
    {
      eventName: 'MODIFY' as const,
      dynamodb: {
        NewImage: {
          principal: { S: PRINCIPAL },
          sk: { S: `period#2026-05#target#${TARGET}` },
          spendUsd: { N: spendUsd },
          period: { S: '2026-05' },
          target: { S: TARGET },
        },
      },
    },
  ],
});

/** The enforcementReason written by the deny stamp on the spend row. */
const stampedReason = (): unknown => ddbSendMock.mock.calls
  .map(([cmd]) => cmd as Command)
  .filter((cmd) => cmd.constructor.name === 'UpdateCommand' && cmd.input.TableName === 'test-running-spend')
  .map((cmd) => (cmd.input.ExpressionAttributeValues as Record<string, unknown>)[':r'])[0];

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  batchGetFails = false;
  spendUsd = '1.5';
  exactBudget = rateAndUsdDenyBudget;
  wildcardBudget = undefined;
  metricNames.length = 0;
  ddbSendMock.mockReset();
  ddbSendMock.mockImplementation((cmd: Command) => Promise.resolve(dispatchDdb(cmd)));
  iamSendMock.mockReset();
  iamSendMock.mockImplementation((cmd: { _kind?: string }) => {
    if (cmd._kind === 'CreatePolicyCommand') return Promise.resolve({});
    if (cmd._kind === 'GetPolicyCommand') {
      return Promise.resolve({ Policy: { Arn: 'arn:aws:iam::123456789012:policy/bbg-deny-fake-2026-05' } });
    }
    if (cmd._kind === 'AttachUserPolicyCommand') return Promise.resolve({});
    throw new Error(`Unexpected IAM command kind: ${cmd._kind}`);
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('rate-limit check', () => {
  it('denies at rpm when the window holds rpm requests', async () => {
    const { handler } = await import('../src/enforcement/index.js');
    expect(await handler(streamEvent() as never)).toEqual({ processed: 1 });
    expect(metricNames).toContain('EnforcementApplied');
    expect(stampedReason()).toBe('rpm');
  });
});

describe('USD check when the RateCounters read fails', () => {
  it('still denies a row whose spend is over the dollar limit', async () => {
    // $120 on a $100 deny budget that also carries rpm; the rate read is throttled.
    spendUsd = '120';
    batchGetFails = true;
    const { handler } = await import('../src/enforcement/index.js');
    expect(await handler(streamEvent() as never)).toEqual({ processed: 1 });
    expect(metricNames).toContain('EnforcementApplied');
    expect(stampedReason()).toBe('usd');
  });

  it('still evaluates the wildcard budget after the exact budget\'s rate read fails', async () => {
    // The exact budget is alert-only with rpm; the $100 wildcard deny budget is over its limit.
    spendUsd = '120';
    batchGetFails = true;
    exactBudget = { ...rateAndUsdDenyBudget, action: 'alert' };
    wildcardBudget = { principal: PRINCIPAL, target: WILDCARD, limitUsd: 100, action: 'deny', enabled: true };
    const { handler } = await import('../src/enforcement/index.js');
    expect(await handler(streamEvent() as never)).toEqual({ processed: 1 });
    expect(metricNames).toContain('EnforcementApplied');
    expect(stampedReason()).toBe('usd');
  });

  it('does not deny a row under the dollar limit', async () => {
    spendUsd = '1.5';
    batchGetFails = true;
    const { handler } = await import('../src/enforcement/index.js');
    expect(await handler(streamEvent() as never)).toEqual({ processed: 1 });
    expect(metricNames).not.toContain('EnforcementApplied');
    expect(stampedReason()).toBeUndefined();
  });
});
