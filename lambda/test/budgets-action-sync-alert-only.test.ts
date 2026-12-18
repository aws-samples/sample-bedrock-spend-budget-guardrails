import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A budget that loses its `block` threshold (operator PUTs action=alert,
 * or replaces the thresholds with warn-only entries) must also lose its
 * AWS Budgets APPLY_IAM_POLICY action. Otherwise AWS Budgets keeps
 * attaching the bbg-deny-cur-* policy to the principal on the CUR cadence
 * even though the operator asked for an alert-only budget.
 *
 * The Budgets SDK client is backed by a small stateful fake so the test
 * can observe which actions remain on the AWS Budget after each stream
 * record is processed.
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

const PRINCIPAL = 'principal#arn:aws:iam::123456789012:user/alice';
const TARGET = 'model#anthropic.claude-sonnet-4-6';

type AttrValue = { S?: string; N?: string; BOOL?: boolean; L?: unknown[]; M?: unknown };

const makeImage = (overrides: Record<string, AttrValue> = {}) => ({
  principal: { S: PRINCIPAL },
  target: { S: TARGET },
  limitUsd: { N: '50' },
  action: { S: 'deny' },
  enabled: { BOOL: true },
  ...overrides,
});

const streamEvent = (eventName: 'INSERT' | 'MODIFY', image: ReturnType<typeof makeImage>) => ({
  Records: [{ eventName, dynamodb: { NewImage: image } }],
});

// Minimal in-memory AWS Budgets: budgets by name, actions by budget name.
interface FakeAction {
  ActionId: string;
  ActionType: string;
  Definition: unknown;
}
const fakeBudgets = new Set<string>();
const fakeActions = new Map<string, FakeAction[]>();
let nextActionId = 1;

const notFound = () => Object.assign(new Error('not found'), { name: 'NotFoundException' });

const dispatchBudgets = (cmd: { _kind: string; input: Record<string, unknown> }): unknown => {
  const name = (cmd.input.BudgetName ??
    (cmd.input.Budget as { BudgetName?: string } | undefined)?.BudgetName ??
    (cmd.input.NewBudget as { BudgetName?: string } | undefined)?.BudgetName) as string;
  switch (cmd._kind) {
    case 'DescribeBudget':
      if (!fakeBudgets.has(name)) throw notFound();
      return { Budget: { BudgetName: name } };
    case 'CreateBudget':
      fakeBudgets.add(name);
      return {};
    case 'UpdateBudget':
      if (!fakeBudgets.has(name)) throw notFound();
      return {};
    case 'DeleteBudget':
      if (!fakeBudgets.has(name)) throw notFound();
      fakeBudgets.delete(name);
      fakeActions.delete(name);
      return {};
    case 'DescribeBudgetActionsForBudget':
      if (!fakeBudgets.has(name)) throw notFound();
      return { Actions: [...(fakeActions.get(name) ?? [])] };
    case 'CreateBudgetAction': {
      const id = `action-${nextActionId++}`;
      const list = fakeActions.get(name) ?? [];
      list.push({
        ActionId: id,
        ActionType: cmd.input.ActionType as string,
        Definition: cmd.input.Definition,
      });
      fakeActions.set(name, list);
      return { ActionId: id };
    }
    case 'UpdateBudgetAction':
      return {};
    case 'DeleteBudgetAction': {
      const list = fakeActions.get(name) ?? [];
      const idx = list.findIndex((a) => a.ActionId === cmd.input.ActionId);
      if (idx < 0) throw notFound();
      list.splice(idx, 1);
      return {};
    }
    default:
      throw new Error(`Unhandled budgets cmd: ${cmd._kind}`);
  }
};

const dispatchIam = (cmd: { _kind: string; input: Record<string, unknown> }): unknown => {
  switch (cmd._kind) {
    case 'CreatePolicy':
      return {
        Policy: { Arn: `arn:aws:iam::123456789012:policy/${cmd.input.PolicyName as string}` },
      };
    case 'GetPolicy':
      return { Policy: { Arn: cmd.input.PolicyArn as string } };
    default:
      throw new Error(`Unhandled iam cmd: ${cmd._kind}`);
  }
};

const allActions = (): FakeAction[] => [...fakeActions.values()].flat();

beforeEach(() => {
  budgetsSendMock.mockReset();
  iamSendMock.mockReset();
  sdkCalls.length = 0;
  fakeBudgets.clear();
  fakeActions.clear();
  nextActionId = 1;
  budgetsSendMock.mockImplementation((cmd: { _kind: string; input: Record<string, unknown> }) =>
    Promise.resolve().then(() => dispatchBudgets(cmd)),
  );
  iamSendMock.mockImplementation((cmd: { _kind: string; input: Record<string, unknown> }) =>
    Promise.resolve(dispatchIam(cmd)),
  );
});

describe('budgets-action-sync: deny budget switched to alert-only', () => {
  it('MODIFY to action=alert deletes the existing APPLY_IAM_POLICY action', async () => {
    const handler = await importHandler();

    // Enabled deny budget with default thresholds (block at 100%).
    expect(await handler(streamEvent('INSERT', makeImage()) as never)).toEqual({
      processed: 1,
      failures: 0,
    });
    expect(allActions()).toHaveLength(1);
    expect(allActions()[0].ActionType).toBe('APPLY_IAM_POLICY');

    // Operator flips the budget to alert-only (PUT /budgets with action=alert).
    sdkCalls.length = 0;
    expect(
      await handler(streamEvent('MODIFY', makeImage({ action: { S: 'alert' } })) as never),
    ).toEqual({ processed: 1, failures: 0 });

    const kinds = sdkCalls.map((c) => `${c.client}:${c.kind}`);
    expect(kinds).toContain('budgets:UpdateBudget');
    // No action may remain that would let AWS Budgets attach the deny.
    expect(allActions()).toEqual([]);
    expect(kinds).toContain('budgets:DeleteBudgetAction');
  });

  it('MODIFY to warn-only thresholds deletes the existing APPLY_IAM_POLICY action', async () => {
    const handler = await importHandler();

    expect(await handler(streamEvent('INSERT', makeImage()) as never)).toEqual({
      processed: 1,
      failures: 0,
    });
    expect(allActions()).toHaveLength(1);

    // Operator replaces the thresholds with warn-only entries.
    const warnOnly = {
      L: [
        { M: { at: { N: '80' }, action: { S: 'warn' } } },
        { M: { at: { N: '100' }, action: { S: 'warn' } } },
      ],
    };
    sdkCalls.length = 0;
    expect(
      await handler(streamEvent('MODIFY', makeImage({ thresholds: warnOnly })) as never),
    ).toEqual({ processed: 1, failures: 0 });

    const kinds = sdkCalls.map((c) => `${c.client}:${c.kind}`);
    expect(kinds).toContain('budgets:UpdateBudget');
    expect(allActions()).toEqual([]);
    expect(kinds).toContain('budgets:DeleteBudgetAction');
  });
});
