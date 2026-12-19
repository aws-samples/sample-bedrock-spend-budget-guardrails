import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// An invocation that times out while the IAM attach is in flight leaves the
// running-spend row stamped with enforcementPolicyArn but the deny not
// attached. The stream retries the batch with the original images; when that
// retry fails to look up the deny policy (CreatePolicy reports it exists,
// GetPolicy is throttled), the handler logs the error, emits
// EnforcementErrors and the batch is checkpointed. The row's next update
// (a metered write, or the small write the EnforcementErrors runbook uses to
// re-trigger enforcement) carries the stamp and still attaches the deny.

beforeAll(() => {
  process.env.BUDGETS_TABLE = 'test-budgets';
  process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
  process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
  process.env.AWS_ACCOUNT_ID = '123456789012';
});

const PRINCIPAL = 'principal#arn:aws:iam::123456789012:user/alice';
const SK = 'period#2026-05#target#model#anthropic.claude-opus-4-7-v1';
const TARGET = 'model#anthropic.claude-opus-4-7-v1';

const iamSendMock = vi.fn();
vi.mock('@aws-sdk/client-iam', () => {
  class FakeCommand {
    constructor(public readonly input: unknown) {}
  }
  return {
    IAMClient: vi.fn().mockImplementation(function () {
      return { send: iamSendMock };
    }),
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
    DeletePolicyCommand: class extends FakeCommand {
      readonly _kind = 'DeletePolicyCommand';
    },
    ListEntitiesForPolicyCommand: class extends FakeCommand {
      readonly _kind = 'ListEntitiesForPolicyCommand';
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

interface CapturedMetric {
  name: string;
  value: number;
}
const captured: CapturedMetric[] = [];

vi.mock('../src/shared/powertools.js', async () => {
  const real = await vi.importActual<typeof import('@aws-lambda-powertools/metrics')>(
    '@aws-lambda-powertools/metrics',
  );
  const record = (name: string, _unit: string, value: number) => {
    captured.push({ name, value });
  };
  return {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    metrics: {
      addMetric: record,
      addDimension: () => undefined,
      publishStoredMetrics: () => undefined,
      singleMetric: () => ({ addDimension: () => undefined, addMetric: record }),
    },
    MetricUnit: real.MetricUnit,
  };
});

// The running-spend row as DynamoDB holds it (not as a stream image shows it).
let storedRow: Record<string, unknown> = {};
// IAM side: whether the deny policy exists and who it is attached to.
let policyExists = false;
const attachedTo: string[] = [];

const ccf = () =>
  Object.assign(new Error('The conditional request failed'), {
    name: 'ConditionalCheckFailedException',
  });

const dispatchDdb = (cmd: unknown): Promise<unknown> => {
  const ctorName = (cmd as { constructor: { name: string } }).constructor.name;
  const input = (cmd as { input: Record<string, unknown> }).input;
  if (ctorName === 'GetCommand') {
    if (input.TableName === 'test-running-spend') {
      return Promise.resolve({
        Item: { enforcementPolicyArn: storedRow.enforcementPolicyArn },
      });
    }
    const key = (input.Key ?? {}) as { target?: string };
    if (key.target === TARGET) {
      return Promise.resolve({
        Item: { principal: PRINCIPAL, target: TARGET, limitUsd: 10, action: 'deny', enabled: true },
      });
    }
    return Promise.resolve({});
  }
  if (ctorName === 'QueryCommand') return Promise.resolve({ Items: [] });
  if (ctorName === 'PutCommand') return Promise.resolve({});
  if (ctorName === 'UpdateCommand') {
    const expr = input.UpdateExpression as string;
    const values = (input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
    if (expr.startsWith('SET enforcementPolicyArn')) {
      // ConditionExpression: attribute_not_exists(enforcementPolicyArn)
      if (storedRow.enforcementPolicyArn !== undefined) return Promise.reject(ccf());
      storedRow = { ...storedRow, enforcementPolicyArn: values[':a'], enforcementReason: values[':r'] };
      return Promise.resolve({});
    }
    if (expr.startsWith('REMOVE enforcementPolicyArn')) {
      if (storedRow.enforcementPolicyArn !== values[':a']) return Promise.reject(ccf());
      const { enforcementPolicyArn: _a, enforcementReason: _r, ...rest } = storedRow;
      storedRow = rest;
      return Promise.resolve({});
    }
    return Promise.resolve({});
  }
  return Promise.reject(new Error(`Unexpected DDB command in test: ${ctorName}`));
};

type StreamImage = Record<string, { S: string } | { N: string }>;

/** Raw stream image of the running-spend row (string and number attributes). */
const image = (row: Record<string, unknown>): StreamImage => {
  const out: StreamImage = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === undefined) continue;
    out[k] = typeof v === 'number' ? { N: String(v) } : { S: String(v) };
  }
  return out;
};

const modifyEvent = (oldRow: Record<string, unknown>, newRow: Record<string, unknown>) => ({
  Records: [
    {
      eventName: 'MODIFY' as const,
      dynamodb: { OldImage: image(oldRow), NewImage: image(newRow) },
    },
  ],
});

const baseRow = { principal: PRINCIPAL, sk: SK, period: '2026-05', target: TARGET };

// The metering write that took the row over its $10 limit. Its NewImage has
// no enforcementPolicyArn: the stamp is written later, by enforcement itself.
const breachRecord = () =>
  modifyEvent(
    { ...baseRow, spendUsd: 9.5, lastUpdated: '2026-05-20T11:59:00.000Z' },
    { ...baseRow, spendUsd: 12.5, lastUpdated: '2026-05-20T12:00:00.000Z' },
  );

const freshHandler = async () => {
  // A timed-out Lambda runtime is torn down; the retry runs in a fresh one.
  vi.resetModules();
  const mod = await import('../src/enforcement/index.js');
  return mod.handler;
};

const INVOCATION_DEADLINE_MS = 200;

/** Run one invocation with a deadline, as the Lambda service would. */
const invokeWithTimeout = async (
  handler: (e: never) => Promise<unknown>,
  event: unknown,
): Promise<'completed' | 'timed out'> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timed out'>((resolve) => {
    timer = setTimeout(() => resolve('timed out'), INVOCATION_DEADLINE_MS);
  });
  try {
    return await Promise.race([
      handler(event as never).then(() => 'completed' as const),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const metricCount = (name: string) => captured.filter((m) => m.name === name).length;

describe('enforcement after a stream retry that failed to look up the deny policy', () => {
  beforeEach(() => {
    // Only Date is faked: the invocation deadline uses real timers.
    vi.useFakeTimers({ now: new Date('2026-05-20T12:00:00Z'), toFake: ['Date'] });
    iamSendMock.mockReset();
    ddbSendMock.mockReset();
    captured.length = 0;
    storedRow = { ...baseRow, spendUsd: 12.5, lastUpdated: '2026-05-20T12:00:00.000Z' };
    policyExists = false;
    attachedTo.length = 0;
    ddbSendMock.mockImplementation(dispatchDdb);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Install the IAM fake. The first attach outlives its invocation. */
  const fakeIam = () => {
    const state = { attachHangs: true, getPolicyThrottled: false };
    iamSendMock.mockImplementation((cmd: unknown) => {
      const kind = (cmd as { _kind?: string })._kind;
      const input = (cmd as { input: Record<string, string> }).input;
      if (kind === 'CreatePolicyCommand') {
        if (policyExists) {
          return Promise.reject(
            Object.assign(new Error('policy exists'), { name: 'EntityAlreadyExistsException' }),
          );
        }
        policyExists = true;
        return Promise.resolve({});
      }
      if (kind === 'GetPolicyCommand') {
        if (state.getPolicyThrottled) {
          return Promise.reject(
            Object.assign(new Error('Rate exceeded'), { name: 'Throttling' }),
          );
        }
        return Promise.resolve({ Policy: { Arn: input.PolicyArn } });
      }
      if (kind === 'AttachUserPolicyCommand') {
        if (state.attachHangs) return new Promise(() => undefined);
        attachedTo.push(input.UserName);
        return Promise.resolve({});
      }
      return Promise.reject(new Error(`Unexpected IAM command kind: ${kind}`));
    });
    return state;
  };

  /**
   * Attempt 1 stamps the row and times out in the attach; its stream retry
   * fails to read the existing policy and is checkpointed. IAM then recovers.
   * Returns the stamped policy ARN.
   */
  const stampWithoutAttach = async (): Promise<string> => {
    const iam = fakeIam();
    const first = await invokeWithTimeout(await freshHandler(), breachRecord());
    expect(first).toBe('timed out');
    const stampedArn = storedRow.enforcementPolicyArn as string;
    expect(stampedArn).toMatch(/:policy\/bbg-deny-/);
    expect(attachedTo).toEqual([]);

    iam.attachHangs = false;
    iam.getPolicyThrottled = true;
    const second = await invokeWithTimeout(await freshHandler(), breachRecord());
    expect(second).toBe('completed');
    expect(metricCount('EnforcementErrors')).toBe(1);
    expect(attachedTo).toEqual([]);

    iam.getPolicyThrottled = false;
    return stampedArn;
  };

  it('attaches the deny on the row’s next metered update once IAM recovers', async () => {
    const stampedArn = await stampWithoutAttach();

    const before = { ...storedRow };
    storedRow = { ...storedRow, spendUsd: 14, lastUpdated: '2026-05-20T12:05:00.000Z' };
    const result = await invokeWithTimeout(await freshHandler(), modifyEvent(before, storedRow));

    expect(result).toBe('completed');
    expect(storedRow.enforcementPolicyArn).toBe(stampedArn);
    expect(attachedTo).toEqual(['alice']);
    expect(metricCount('EnforcementErrors')).toBe(1);
  });

  it('attaches the deny when an operator re-triggers enforcement with a small write to the row', async () => {
    const stampedArn = await stampWithoutAttach();

    const before = { ...storedRow };
    storedRow = { ...storedRow, retryEnforcement: '1' };
    const result = await invokeWithTimeout(await freshHandler(), modifyEvent(before, storedRow));

    expect(result).toBe('completed');
    expect(storedRow.enforcementPolicyArn).toBe(stampedArn);
    expect(attachedTo).toEqual(['alice']);
  });
});
