import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * budgets-action-sync for deny budgets whose principal AWS Budgets cannot
 * attach a policy to (SSO users, source identities). The API accepts these
 * keys for action=deny, and the sync skips the Budget Action for them. A
 * bbg-deny-cur-* policy is only useful when a Budget Action references it:
 * nothing else attaches it, and nothing stamps it for period-rollover to
 * delete. So the sync must not leave behind a policy that no action uses.
 */

beforeAll(() => {
  process.env.STAGE_PREFIX = 'test';
  process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
  process.env.BUDGETS_ACTION_ROLE_ARN = 'arn:aws:iam::123456789012:role/test-bbg-budgets-action-role';
  process.env.AWS_ACCOUNT_ID = '123456789012';
  process.env.NOTIFY_EMAIL = 'noreply@example.com';
});

interface SdkCall {
  client: 'budgets' | 'iam';
  kind: string;
  input: Record<string, unknown>;
}

const sdkCalls: SdkCall[] = [];

const budgetsSendMock = vi.fn();
const iamSendMock = vi.fn();

vi.mock('@aws-sdk/client-budgets', () => {
  class FakeCommand {
    constructor(public readonly input: Record<string, unknown>) {}
  }
  return {
    BudgetsClient: vi.fn().mockImplementation(function () {
      return {
        send: (cmd: { _kind: string; input: Record<string, unknown> }) => {
          sdkCalls.push({ client: 'budgets', kind: cmd._kind, input: cmd.input });
          return budgetsSendMock(cmd);
        },
      };
    }),
    CreateBudgetCommand: class extends FakeCommand {
      readonly _kind = 'CreateBudget';
    },
    UpdateBudgetCommand: class extends FakeCommand {
      readonly _kind = 'UpdateBudget';
    },
    DeleteBudgetCommand: class extends FakeCommand {
      readonly _kind = 'DeleteBudget';
    },
    DescribeBudgetCommand: class extends FakeCommand {
      readonly _kind = 'DescribeBudget';
    },
    CreateBudgetActionCommand: class extends FakeCommand {
      readonly _kind = 'CreateBudgetAction';
    },
    UpdateBudgetActionCommand: class extends FakeCommand {
      readonly _kind = 'UpdateBudgetAction';
    },
    DeleteBudgetActionCommand: class extends FakeCommand {
      readonly _kind = 'DeleteBudgetAction';
    },
    DescribeBudgetActionsForBudgetCommand: class extends FakeCommand {
      readonly _kind = 'DescribeBudgetActionsForBudget';
    },
  };
});

vi.mock('@aws-sdk/client-iam', () => {
  class FakeCommand {
    constructor(public readonly input: Record<string, unknown>) {}
  }
  return {
    IAMClient: vi.fn().mockImplementation(function () {
      return {
        send: (cmd: { _kind: string; input: Record<string, unknown> }) => {
          sdkCalls.push({ client: 'iam', kind: cmd._kind, input: cmd.input });
          return iamSendMock(cmd);
        },
      };
    }),
    CreatePolicyCommand: class extends FakeCommand {
      readonly _kind = 'CreatePolicy';
    },
    GetPolicyCommand: class extends FakeCommand {
      readonly _kind = 'GetPolicy';
    },
  };
});

vi.mock('../src/shared/ddb.js', () => ({
  ddb: { send: vi.fn(async () => ({ Items: [] })) },
  periodFor: () => '2026-05',
  periodEndEpochFor: () => 0,
  oneHourFromNowEpoch: () => 0,
}));

vi.mock('../src/shared/powertools.js', async () => {
  const real = await vi.importActual<typeof import('@aws-lambda-powertools/metrics')>(
    '@aws-lambda-powertools/metrics',
  );
  return {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    metrics: {
      addMetric: vi.fn(),
      addDimension: vi.fn(),
      publishStoredMetrics: vi.fn(),
      singleMetric: () => ({
        addDimension: vi.fn().mockReturnThis(),
        addMetric: vi.fn(),
      }),
    },
    MetricUnit: real.MetricUnit,
  };
});

const importHandler = async () => (await import('../src/budgets-action-sync')).handler;

const TARGET = 'model#anthropic.claude-sonnet-4-6';

const insertEvent = (principal: string) => ({
  Records: [
    {
      eventName: 'INSERT' as const,
      dynamodb: {
        NewImage: {
          principal: { S: principal },
          target: { S: TARGET },
          limitUsd: { N: '50' },
          action: { S: 'deny' },
          enabled: { BOOL: true },
        },
      },
    },
  ],
});

const dispatchBudgets = (cmd: { _kind: string; input: Record<string, unknown> }): unknown => {
  switch (cmd._kind) {
    case 'DescribeBudget':
      throw Object.assign(new Error('Budget not found'), { name: 'NotFoundException' });
    case 'CreateBudget':
    case 'UpdateBudget':
    case 'DeleteBudget':
    case 'CreateBudgetAction':
    case 'UpdateBudgetAction':
    case 'DeleteBudgetAction':
      return {};
    case 'DescribeBudgetActionsForBudget':
      return { Actions: [] };
    default:
      throw new Error(`Unhandled budgets cmd: ${cmd._kind}`);
  }
};

const dispatchIam = (cmd: { _kind: string; input: Record<string, unknown> }): unknown => {
  switch (cmd._kind) {
    case 'CreatePolicy':
      return {
        Policy: {
          Arn: `arn:aws:iam::123456789012:policy/${cmd.input.PolicyName as string}`,
        },
      };
    case 'GetPolicy':
      return { Policy: { Arn: cmd.input.PolicyArn as string } };
    default:
      throw new Error(`Unhandled iam cmd: ${cmd._kind}`);
  }
};

beforeEach(() => {
  budgetsSendMock.mockReset();
  iamSendMock.mockReset();
  sdkCalls.length = 0;
  budgetsSendMock.mockImplementation((cmd: { _kind: string; input: Record<string, unknown> }) =>
    Promise.resolve(dispatchBudgets(cmd)),
  );
  iamSendMock.mockImplementation((cmd: { _kind: string; input: Record<string, unknown> }) =>
    Promise.resolve(dispatchIam(cmd)),
  );
});

describe('budgets-action-sync deny budget on a principal Budgets cannot attach to', () => {
  it.each([
    'principal#sso-user#alice@example.com',
    'principal#sourceIdentity#alice',
  ])('%s: does not create a bbg-deny-cur policy that no Budget Action references', async (principal) => {
    const handler = await importHandler();

    const out = await handler(insertEvent(principal) as never);
    expect(out).toEqual({ processed: 1, failures: 0 });

    const kinds = sdkCalls.map((c) => `${c.client}:${c.kind}`);
    // The Budget is still mirrored (it notifies subscribers), but no
    // Budget Action can be created for this principal.
    expect(kinds).toContain('budgets:CreateBudget');
    expect(kinds).not.toContain('budgets:CreateBudgetAction');

    const createdPolicies = sdkCalls
      .filter((c) => c.kind === 'CreatePolicy')
      .map((c) => `arn:aws:iam::123456789012:policy/${c.input.PolicyName as string}`);
    const referencedByActions = sdkCalls
      .filter((c) => c.kind === 'CreateBudgetAction' || c.kind === 'UpdateBudgetAction')
      .map(
        (c) =>
          (c.input.Definition as { IamActionDefinition?: { PolicyArn?: string } } | undefined)
            ?.IamActionDefinition?.PolicyArn,
      );
    const unreferenced = createdPolicies.filter((arn) => !referencedByActions.includes(arn));
    expect(unreferenced).toEqual([]);
  });
});
