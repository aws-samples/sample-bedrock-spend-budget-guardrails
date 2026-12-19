import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// A `principal#sessionTag/...` budget has no IAM user or role to attach a
// deny to. docs/identity-coverage.md says such a budget "meters + alerts but
// does not attach a deny; enforcement emits EnforcementUnattachable". When
// the budget also carries a `condition`, the policy's aws:PrincipalTag
// Condition only narrows a policy that is attached somewhere: a
// customer-managed policy that is attached to nothing denies nothing. So the
// row must not be stamped and reported as enforced (EnforcementApplied)
// while no Attach*Policy call was ever made.

beforeAll(() => {
  process.env.BUDGETS_TABLE = 'test-budgets';
  process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
  process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
  process.env.AWS_ACCOUNT_ID = '123456789012';
});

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
  };
});

const ddbSendMock = vi.fn();
vi.mock('../src/shared/ddb.js', () => ({
  ddb: { send: async (cmd: unknown) => ddbSendMock(cmd) },
  periodFor: () => '2026-05',
  periodEndEpochFor: () => 0,
  oneHourFromNowEpoch: () => 0,
}));

interface CapturedMetric {
  name: string;
  value: number;
  dimensions: Record<string, string>;
}
const captured: CapturedMetric[] = [];

vi.mock('../src/shared/powertools.js', async () => {
  const real = await vi.importActual<typeof import('@aws-lambda-powertools/metrics')>(
    '@aws-lambda-powertools/metrics',
  );
  return {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    metrics: {
      addMetric: (name: string, _unit: string, value: number) => {
        captured.push({ name, value, dimensions: {} });
      },
      addDimension: () => undefined,
      publishStoredMetrics: () => undefined,
      singleMetric: () => {
        const dims: Record<string, string> = {};
        return {
          addDimension: (k: string, v: string) => {
            dims[k] = v;
          },
          addMetric: (name: string, _unit: string, value: number) => {
            captured.push({ name, value, dimensions: { ...dims } });
          },
        };
      },
    },
    MetricUnit: real.MetricUnit,
  };
});

const SESSION_TAG_PRINCIPAL = 'principal#sessionTag/principal=leo@example.com';
const TARGET = 'model#anthropic.claude-opus-4-7-v1';
const POLICY_ARN = 'arn:aws:iam::123456789012:policy/bbg-deny-sessiontag-2026-05';

const kindOf = (cmd: unknown): string | undefined => (cmd as { _kind?: string })._kind;
const ctorOf = (cmd: unknown): string =>
  (cmd as { constructor: { name: string } }).constructor.name;

const isStampWrite = (cmd: unknown): boolean =>
  ctorOf(cmd) === 'UpdateCommand' &&
  (cmd as { input: { ConditionExpression?: string } }).input.ConditionExpression ===
    'attribute_not_exists(enforcementPolicyArn)';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-05-20T12:00:00Z'), toFake: ['Date'] });
  iamSendMock.mockReset();
  ddbSendMock.mockReset();
  captured.length = 0;

  iamSendMock.mockImplementation((cmd: unknown) => {
    const kind = kindOf(cmd);
    if (kind === 'CreatePolicyCommand') return Promise.resolve({ Policy: { Arn: POLICY_ARN } });
    if (kind === 'GetPolicyCommand') return Promise.resolve({ Policy: { Arn: POLICY_ARN } });
    if (kind === 'AttachRolePolicyCommand') return Promise.resolve({});
    if (kind === 'AttachUserPolicyCommand') return Promise.resolve({});
    if (kind === 'DeletePolicyCommand') return Promise.resolve({});
    throw new Error(`Unexpected IAM command kind: ${kind}`);
  });

  ddbSendMock.mockImplementation((cmd: unknown) => {
    const ctorName = ctorOf(cmd);
    if (ctorName === 'GetCommand') {
      const key = ((cmd as { input: { Key?: Record<string, unknown> } }).input.Key ?? {}) as {
        principal?: string;
        target?: string;
      };
      if (key.principal === SESSION_TAG_PRINCIPAL && key.target === TARGET) {
        return {
          Item: {
            principal: SESSION_TAG_PRINCIPAL,
            target: TARGET,
            limitUsd: 10,
            action: 'deny',
            enabled: true,
            condition: { tagKey: 'principal', tagValue: 'leo@example.com' },
          },
        };
      }
      return {};
    }
    if (ctorName === 'QueryCommand') return { Items: [] };
    if (ctorName === 'UpdateCommand') return {};
    throw new Error(`Unexpected DDB command: ${ctorName}`);
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('session-tag budget with a condition and no attachable principal', () => {
  it('does not stamp the row or report EnforcementApplied when no deny was attached', async () => {
    const { handler } = await import('../src/enforcement/index.js');
    const out = await handler({
      Records: [
        {
          eventName: 'MODIFY' as const,
          dynamodb: {
            NewImage: {
              principal: { S: SESSION_TAG_PRINCIPAL },
              sk: { S: `period#2026-05#target#${TARGET}` },
              spendUsd: { N: '12.5' },
              period: { S: '2026-05' },
              target: { S: TARGET },
            },
          },
        },
      ],
    } as never);
    expect(out).toEqual({ processed: 1 });

    const iamKinds = iamSendMock.mock.calls.map(([cmd]) => kindOf(cmd));
    const attachCalls = iamKinds.filter(
      (k) => k === 'AttachRolePolicyCommand' || k === 'AttachUserPolicyCommand',
    ).length;
    const stampWrites = ddbSendMock.mock.calls.filter(([cmd]) => isStampWrite(cmd)).length;
    const applied = captured.filter((m) => m.name === 'EnforcementApplied').length;
    const unattachable = captured.filter((m) => m.name === 'EnforcementUnattachable').length;

    // Nothing can be attached for this principal...
    expect(attachCalls).toBe(0);
    // ...so the row must not claim an active deny, and the operator must be
    // told the budget is not enforceable.
    expect({ stampWrites, applied, unattachable, iamKinds }).toEqual({
      stampWrites: 0,
      applied: 0,
      unattachable: 2,
      iamKinds: [],
    });
  });
});
