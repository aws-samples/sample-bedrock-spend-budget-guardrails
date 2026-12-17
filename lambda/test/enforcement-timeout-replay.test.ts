import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The enforcement Lambda's DynamoDB stream mapping retries a batch whose
// invocation failed (retryAttempts: 3, bisectBatchOnError — see
// infra/lib/enforcement-stack.ts). The handler catches every per-record error,
// so a batch fails only when the invocation itself dies, e.g. at its 30 s
// timeout while an IAM attach is still in flight. The retried batch carries
// the original stream images, which predate the enforcementPolicyArn stamp
// written by the failed invocation.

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

// The running-spend row as DynamoDB holds it (not as the stream image shows it).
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

// Stream record for a metering write that took the row over its limit. Its
// NewImage has no enforcementPolicyArn: the stamp is written later, by the
// enforcement Lambda itself.
const meteringRecord = () => ({
  Records: [
    {
      eventName: 'MODIFY' as const,
      dynamodb: {
        OldImage: {
          principal: { S: PRINCIPAL },
          sk: { S: SK },
          spendUsd: { N: '9.5' },
          period: { S: '2026-05' },
          target: { S: TARGET },
          lastUpdated: { S: '2026-05-20T11:59:00.000Z' },
        },
        NewImage: {
          principal: { S: PRINCIPAL },
          sk: { S: SK },
          spendUsd: { N: '12.5' },
          period: { S: '2026-05' },
          target: { S: TARGET },
          lastUpdated: { S: '2026-05-20T12:00:00.000Z' },
        },
      },
    },
  ],
});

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
): Promise<'completed' | 'timed out'> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timed out'>((resolve) => {
    timer = setTimeout(() => resolve('timed out'), INVOCATION_DEADLINE_MS);
  });
  try {
    return await Promise.race([
      handler(meteringRecord() as never).then(() => 'completed' as const),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const attachCalls = () =>
  iamSendMock.mock.calls.filter(
    (c) => (c[0] as { _kind?: string })._kind === 'AttachUserPolicyCommand',
  ).length;

describe('enforcement on a stream retry after an invocation died during the deny attach', () => {
  beforeEach(() => {
    // Only Date is faked: the deadline above uses real timers.
    vi.useFakeTimers({ now: new Date('2026-05-20T12:00:00Z'), toFake: ['Date'] });
    iamSendMock.mockReset();
    ddbSendMock.mockReset();
    captured.length = 0;
    storedRow = { principal: PRINCIPAL, sk: SK, spendUsd: 12.5, period: '2026-05', target: TARGET };
    policyExists = false;
    attachedTo.length = 0;
    ddbSendMock.mockImplementation(dispatchDdb);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('attaches the deny when the row carries the stamp the timed-out invocation wrote', async () => {
    let attachHangs = true;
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
        return Promise.resolve({ Policy: { Arn: input.PolicyArn } });
      }
      if (kind === 'AttachUserPolicyCommand') {
        // First invocation: IAM is slow and the call outlives the invocation.
        if (attachHangs) return new Promise(() => undefined);
        attachedTo.push(input.UserName);
        return Promise.resolve({});
      }
      return Promise.reject(new Error(`Unexpected IAM command kind: ${kind}`));
    });

    // Attempt 1: policy created, row stamped, attach still in flight at the deadline.
    const first = await invokeWithTimeout(await freshHandler());
    expect(first).toBe('timed out');
    expect(storedRow.enforcementPolicyArn).toMatch(/:policy\/bbg-deny-/);
    expect(attachedTo).toEqual([]);

    // The stream retries the same record; IAM is healthy again.
    attachHangs = false;
    const attachesBeforeRetry = attachCalls();
    const second = await invokeWithTimeout(await freshHandler());
    expect(second).toBe('completed');

    // The row says the principal is enforced for the rest of the period...
    expect(storedRow.enforcementPolicyArn).toMatch(/:policy\/bbg-deny-/);
    // ...so the retry must actually attach the deny to alice.
    expect({
      attachAttemptsOnRetry: attachCalls() - attachesBeforeRetry,
      denyAttachedTo: attachedTo,
      enforcementApplied: captured.filter((m) => m.name === 'EnforcementApplied').length,
      enforcementAttachStuck: captured.filter((m) => m.name === 'EnforcementAttachStuck').length,
    }).toEqual({
      attachAttemptsOnRetry: 1,
      denyAttachedTo: ['alice'],
      enforcementApplied: 1,
      enforcementAttachStuck: 0,
    });
  });

  it('does not attach when the row carries the stamp of another policy', async () => {
    const otherArn = 'arn:aws:iam::123456789012:policy/bbg-deny-000000000000-2026-05';
    storedRow = { ...storedRow, enforcementPolicyArn: otherArn };
    policyExists = true;
    iamSendMock.mockImplementation((cmd: unknown) => {
      const kind = (cmd as { _kind?: string })._kind;
      const input = (cmd as { input: Record<string, string> }).input;
      if (kind === 'CreatePolicyCommand') {
        return Promise.resolve({});
      }
      if (kind === 'AttachUserPolicyCommand') {
        attachedTo.push(input.UserName);
        return Promise.resolve({});
      }
      return Promise.reject(new Error(`Unexpected IAM command kind: ${kind}`));
    });

    const result = await invokeWithTimeout(await freshHandler());

    expect(result).toBe('completed');
    expect(storedRow.enforcementPolicyArn).toBe(otherArn);
    expect(attachCalls()).toBe(0);
    expect(attachedTo).toEqual([]);
    expect(captured.filter((m) => m.name === 'EnforcementApplied')).toHaveLength(0);
  });
});
