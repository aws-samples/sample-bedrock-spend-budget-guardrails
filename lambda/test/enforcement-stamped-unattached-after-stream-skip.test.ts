import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The enforcement Lambda's DynamoDB stream mapping retries a failed batch
// three times (retryAttempts: 3, bisectBatchOnError) and has no onFailure
// destination (see infra/lib/enforcement-stack.ts). When every invocation of
// a breach record dies at its 30 s timeout while the IAM attach is still in
// flight, the stream skips the record after the last retry. By then the first
// invocation has stamped enforcementPolicyArn on the spend row, but the deny
// was never attached. Every later metering write on that row carries the stamp
// in its NewImage, so the next breach evaluation must still get the deny
// attached rather than treat the stamp as proof of enforcement.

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

const spendImage = (spendUsd: string, lastUpdated: string, policyArn?: string) => ({
  principal: { S: PRINCIPAL },
  sk: { S: SK },
  spendUsd: { N: spendUsd },
  period: { S: '2026-05' },
  target: { S: TARGET },
  lastUpdated: { S: lastUpdated },
  ...(policyArn ? { enforcementPolicyArn: { S: policyArn }, enforcementReason: { S: 'usd' } } : {}),
});

// Stream record for the metering write that took the row over its limit. Its
// NewImage has no enforcementPolicyArn: the stamp is written later, by the
// enforcement Lambda itself.
const breachRecord = () => ({
  Records: [
    {
      eventName: 'MODIFY' as const,
      dynamodb: {
        OldImage: spendImage('9.5', '2026-05-20T11:59:00.000Z'),
        NewImage: spendImage('12.5', '2026-05-20T12:00:00.000Z'),
      },
    },
  ],
});

// Stream record for the principal's next metered request on the same row,
// written after the stamp: both images carry it.
const laterMeteringRecord = (policyArn: string) => ({
  Records: [
    {
      eventName: 'MODIFY' as const,
      dynamodb: {
        OldImage: spendImage('12.5', '2026-05-20T12:00:00.000Z', policyArn),
        NewImage: spendImage('13.25', '2026-05-20T12:05:00.000Z', policyArn),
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

const attachCalls = () =>
  iamSendMock.mock.calls.filter(
    (c) => (c[0] as { _kind?: string })._kind === 'AttachUserPolicyCommand',
  ).length;

// One invocation plus the stream mapping's three retries.
const STREAM_DELIVERY_ATTEMPTS = 4;

describe('enforcement after the stream skipped a breach record whose invocations all timed out', () => {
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

  it('attaches the deny on the next metering write when the row is stamped but the deny was never attached', async () => {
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
        // IAM is slow: every attach outlives the invocation that made it.
        if (attachHangs) return new Promise(() => undefined);
        attachedTo.push(input.UserName);
        return Promise.resolve({});
      }
      return Promise.reject(new Error(`Unexpected IAM command kind: ${kind}`));
    });

    // Every delivery of the breach record times out during the attach; after
    // the last retry the stream mapping skips the record.
    for (let attempt = 0; attempt < STREAM_DELIVERY_ATTEMPTS; attempt++) {
      const outcome = await invokeWithTimeout(await freshHandler(), breachRecord());
      expect(outcome).toBe('timed out');
    }
    const policyArn = storedRow.enforcementPolicyArn as string;
    expect(policyArn).toMatch(/:policy\/bbg-deny-/);
    expect(attachedTo).toEqual([]);

    // IAM is healthy again and the principal keeps calling Bedrock.
    attachHangs = false;
    const attachesBefore = attachCalls();
    const next = await invokeWithTimeout(await freshHandler(), laterMeteringRecord(policyArn));
    expect(next).toBe('completed');

    // The row still says the principal is enforced for the rest of the period,
    // so the deny must be attached to alice now.
    expect({
      rowStampedWith: storedRow.enforcementPolicyArn,
      attachAttempts: attachCalls() - attachesBefore,
      denyAttachedTo: attachedTo,
    }).toEqual({
      rowStampedWith: policyArn,
      attachAttempts: 1,
      denyAttachedTo: ['alice'],
    });
    // The re-attach of a stamped deny is not counted as EnforcementApplied:
    // it runs on every metered update of a stamped row, and IAM cannot tell a
    // repair from a no-op re-attach.
    expect(captured.filter((m) => m.name === 'EnforcementApplied')).toHaveLength(0);
  });
});
