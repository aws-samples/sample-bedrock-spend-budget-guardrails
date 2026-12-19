import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The handler catches a failed record and moves on, so a failure that leaves a
// breach unenforced is visible only through EnforcementErrors. A stamp write
// can fail after it landed (the SDK retry of a committed conditional write
// gets ConditionalCheckFailed, or the response is lost), so a failed stamp
// write whose outcome cannot be read back may leave the row stamped with no
// deny attached, and every later record on the row returns at the stamp check.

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
    DeletePolicyCommand: class extends FakeCommand {
      readonly _kind = 'DeletePolicyCommand';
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

// The running-spend row as DynamoDB holds it.
let storedRow: Record<string, unknown> = {};
// Whether the stamp write commits before it reports a failure.
let stampLandsBeforeFailing = false;
// Whether the strongly consistent read of the stamp fails.
let stampReadFails = false;

const throttled = () =>
  Object.assign(new Error('Rate of requests exceeds the allowed throughput'), {
    name: 'ProvisionedThroughputExceededException',
  });

const dispatchDdb = (cmd: unknown): Promise<unknown> => {
  const ctorName = (cmd as { constructor: { name: string } }).constructor.name;
  const input = (cmd as { input: Record<string, unknown> }).input;
  if (ctorName === 'GetCommand') {
    if (input.TableName === 'test-running-spend') {
      if (stampReadFails) return Promise.reject(throttled());
      return Promise.resolve({ Item: { enforcementPolicyArn: storedRow.enforcementPolicyArn } });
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
      if (stampLandsBeforeFailing) {
        storedRow = { ...storedRow, enforcementPolicyArn: values[':a'], enforcementReason: values[':r'] };
      }
      return Promise.reject(throttled());
    }
    return Promise.resolve({});
  }
  return Promise.reject(new Error(`Unexpected DDB command in test: ${ctorName}`));
};

// Stream record for a metering write that took the row over its limit.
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

const iamCalls = (kind: string) =>
  iamSendMock.mock.calls.filter((c) => (c[0] as { _kind?: string })._kind === kind).length;

describe('enforcement when the stamp write fails', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-05-20T12:00:00Z'), toFake: ['Date'] });
    vi.resetModules();
    iamSendMock.mockReset();
    ddbSendMock.mockReset();
    captured.length = 0;
    storedRow = { principal: PRINCIPAL, sk: SK, spendUsd: 12.5, period: '2026-05', target: TARGET };
    stampLandsBeforeFailing = false;
    stampReadFails = false;
    ddbSendMock.mockImplementation(dispatchDdb);
    iamSendMock.mockImplementation((cmd: unknown) => {
      const kind = (cmd as { _kind?: string })._kind;
      if (kind === 'CreatePolicyCommand' || kind === 'DeletePolicyCommand') return Promise.resolve({});
      if (kind === 'AttachUserPolicyCommand') return Promise.resolve({});
      return Promise.reject(new Error(`Unexpected IAM command kind: ${kind}`));
    });
  });

  it('counts EnforcementErrors when the stamp cannot be read back after a failed stamp write', async () => {
    stampLandsBeforeFailing = true;
    stampReadFails = true;
    const { handler } = await import('../src/enforcement/index.js');

    await handler(meteringRecord() as never);

    expect({
      rowStamped: typeof storedRow.enforcementPolicyArn === 'string',
      attachAttempts: iamCalls('AttachUserPolicyCommand'),
      enforcementErrors: captured.filter((m) => m.name === 'EnforcementErrors').length,
    }).toEqual({
      rowStamped: true,
      attachAttempts: 0,
      enforcementErrors: 1,
    });
  });

  it('counts EnforcementErrors when the stamp write fails and the row is unstamped', async () => {
    const { handler } = await import('../src/enforcement/index.js');

    await handler(meteringRecord() as never);

    expect({
      rowStamped: storedRow.enforcementPolicyArn !== undefined,
      policyDeleted: iamCalls('DeletePolicyCommand'),
      attachAttempts: iamCalls('AttachUserPolicyCommand'),
      enforcementErrors: captured.filter((m) => m.name === 'EnforcementErrors').length,
    }).toEqual({
      rowStamped: false,
      policyDeleted: 1,
      attachAttempts: 0,
      enforcementErrors: 1,
    });
  });
});
