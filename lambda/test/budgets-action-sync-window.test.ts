import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The CUR channel mirrors monthly Budgets rows only. A row's `limitUsd` is a
 * cap per `window` (monthly / weekly / daily / 5h), and AWS Budgets cannot
 * enforce the shorter windows: its data "is updated up to three times a
 * day. Updates typically occur 8–12 hours after the previous update"
 * (https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html),
 * longer than a 5h window and most of a day, and the CUR deny is named and
 * released per month, so a daily breach would deny until the month ends.
 * A daily, weekly or 5h row therefore gets no AWS Budget, and a mirror an
 * earlier sync made for it (the row was monthly before) is removed. The
 * removal touches only the budget the guard named for that row, never any
 * other budget in the account. The guard's own meter enforces those windows.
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

const awsError = (name: string): Error => Object.assign(new Error(name), { name });

// In-memory AWS Budgets: every budget in the account (the guard's and the
// customer's own) and the actions on each.
const accountBudgets = new Map<string, Record<string, unknown>>();
const actionsByBudget = new Map<string, { ActionId: string; ActionType: string }[]>();
let nextActionId = 1;

const fakeBudgets = (kind: string, input: Record<string, unknown>): unknown => {
  const body = (input.Budget ?? input.NewBudget) as { BudgetName?: string } | undefined;
  const name = (input.BudgetName ?? body?.BudgetName) as string;
  switch (kind) {
    case 'DescribeBudget': {
      const b = accountBudgets.get(name);
      if (!b) throw awsError('NotFoundException');
      return { Budget: b };
    }
    case 'CreateBudget':
    case 'UpdateBudget':
      accountBudgets.set(name, body as Record<string, unknown>);
      return {};
    case 'DeleteBudget':
      if (!accountBudgets.delete(name)) throw awsError('NotFoundException');
      actionsByBudget.delete(name);
      return {};
    case 'DescribeBudgetActionsForBudget':
      if (!accountBudgets.has(name)) throw awsError('NotFoundException');
      return { Actions: [...(actionsByBudget.get(name) ?? [])] };
    case 'CreateBudgetAction': {
      const list = actionsByBudget.get(name) ?? [];
      const ActionId = `aid-${nextActionId++}`;
      list.push({ ActionId, ActionType: input.ActionType as string });
      actionsByBudget.set(name, list);
      return { ActionId };
    }
    case 'UpdateBudgetAction':
      return {};
    case 'DeleteBudgetAction':
      actionsByBudget.set(
        name,
        (actionsByBudget.get(name) ?? []).filter((a) => a.ActionId !== input.ActionId),
      );
      return {};
    default:
      throw new Error(`Unhandled budgets cmd: ${kind}`);
  }
};

vi.mock('@aws-sdk/client-budgets', () => {
  class FakeCommand {
    constructor(public readonly input: Record<string, unknown>) {}
  }
  const kinds = [
    'CreateBudget',
    'UpdateBudget',
    'DeleteBudget',
    'DescribeBudget',
    'CreateBudgetAction',
    'UpdateBudgetAction',
    'DeleteBudgetAction',
    'DescribeBudgetActionsForBudget',
  ];
  const mod: Record<string, unknown> = {
    BudgetsClient: vi.fn().mockImplementation(function () {
      return {
        send: async (cmd: { _kind: string; input: Record<string, unknown> }) => {
          sdkCalls.push({ client: 'budgets', kind: cmd._kind, input: cmd.input });
          return fakeBudgets(cmd._kind, cmd.input);
        },
      };
    }),
  };
  for (const k of kinds) {
    mod[`${k}Command`] = class extends FakeCommand {
      readonly _kind = k;
    };
  }
  return mod;
});

vi.mock('@aws-sdk/client-iam', () => {
  class FakeCommand {
    constructor(public readonly input: Record<string, unknown>) {}
  }
  return {
    IAMClient: vi.fn().mockImplementation(function () {
      return {
        send: async (cmd: { _kind: string; input: Record<string, unknown> }) => {
          sdkCalls.push({ client: 'iam', kind: cmd._kind, input: cmd.input });
          if (cmd._kind === 'GetPolicy') return { Policy: { Arn: cmd.input.PolicyArn as string } };
          return {
            Policy: { Arn: `arn:aws:iam::123456789012:policy/${cmd.input.PolicyName as string}` },
          };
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

const budgetRecord = (eventName: 'INSERT' | 'MODIFY', limitUsd: string, window?: string) => ({
  Records: [
    {
      eventName,
      dynamodb: {
        NewImage: {
          principal: { S: PRINCIPAL },
          target: { S: TARGET },
          limitUsd: { N: limitUsd },
          action: { S: 'deny' },
          enabled: { BOOL: true },
          ...(window ? { window: { S: window } } : {}),
        },
      },
    },
  ],
});

const insertBudget = (limitUsd: string, window?: string) => budgetRecord('INSERT', limitUsd, window);

const createdBudget = () => {
  const create = sdkCalls.find((c) => c.client === 'budgets' && c.kind === 'CreateBudget');
  expect(create).toBeDefined();
  const budget = create!.input.Budget as {
    TimeUnit: string;
    BudgetLimit: { Amount: string; Unit: string };
  };
  return { TimeUnit: budget.TimeUnit, BudgetLimit: budget.BudgetLimit };
};

const writes = () =>
  sdkCalls
    .filter((c) => /^(Create|Update)/.test(c.kind))
    .map((c) => `${c.client}:${c.kind}`);

// Budgets the account's owner made by hand. One even starts with `bbg-`.
const CUSTOMER_BUDGETS = ['S3 Budget', 'team-bedrock-monthly', 'bbg-team-budget'];

beforeEach(() => {
  sdkCalls.length = 0;
  accountBudgets.clear();
  actionsByBudget.clear();
  nextActionId = 1;
  for (const name of CUSTOMER_BUDGETS) {
    accountBudgets.set(name, { BudgetName: name, TimeUnit: 'MONTHLY' });
    actionsByBudget.set(name, [{ ActionId: `customer-${name}`, ActionType: 'APPLY_IAM_POLICY' }]);
  }
});

describe('budgets-action-sync budget window', () => {
  it.each(['daily', 'weekly', '5h'])(
    'does not mirror a %s-window row to AWS Budgets',
    async (window) => {
      const handler = await importHandler();
      const out = await handler(insertBudget('50', window) as never);
      expect(out).toEqual({ processed: 1, failures: 0 });
      // No AWS Budget, no Budgets Action, no bbg-deny-cur-* policy.
      expect(writes()).toEqual([]);
      expect([...accountBudgets.keys()].sort()).toEqual([...CUSTOMER_BUDGETS].sort());
    },
  );

  it('mirrors a row without a window as a MONTHLY AWS Budget', async () => {
    const handler = await importHandler();
    const out = await handler(insertBudget('50') as never);
    expect(out).toEqual({ processed: 1, failures: 0 });
    expect(createdBudget()).toEqual({
      TimeUnit: 'MONTHLY',
      BudgetLimit: { Amount: '50', Unit: 'USD' },
    });
  });

  it('mirrors a monthly-window row as a MONTHLY AWS Budget', async () => {
    const handler = await importHandler();
    const out = await handler(insertBudget('50', 'monthly') as never);
    expect(out).toEqual({ processed: 1, failures: 0 });
    expect(createdBudget()).toEqual({
      TimeUnit: 'MONTHLY',
      BudgetLimit: { Amount: '50', Unit: 'USD' },
    });
  });

  it("removes the guard's own mirror when a monthly row becomes daily, and no other budget", async () => {
    const handler = await importHandler();

    // A monthly deny row is mirrored: one guard budget with one action.
    expect(await handler(budgetRecord('INSERT', '50', 'monthly') as never)).toEqual({
      processed: 1,
      failures: 0,
    });
    const guardBudgets = [...accountBudgets.keys()].filter((n) => !CUSTOMER_BUDGETS.includes(n));
    expect(guardBudgets).toHaveLength(1);
    const [guardName] = guardBudgets;
    expect(guardName).toMatch(/^bbg-[0-9a-f]{16}-/);
    expect(actionsByBudget.get(guardName)).toHaveLength(1);

    // The operator switches the row to a daily window.
    sdkCalls.length = 0;
    expect(await handler(budgetRecord('MODIFY', '50', 'daily') as never)).toEqual({
      processed: 1,
      failures: 0,
    });

    // The guard's mirror and its action are gone.
    expect(accountBudgets.has(guardName)).toBe(false);
    // Every customer budget and its action is untouched.
    expect([...accountBudgets.keys()].sort()).toEqual([...CUSTOMER_BUDGETS].sort());
    for (const name of CUSTOMER_BUDGETS) {
      expect(actionsByBudget.get(name)).toEqual([
        { ActionId: `customer-${name}`, ActionType: 'APPLY_IAM_POLICY' },
      ]);
    }
    // Every budget call named the guard's own budget, none other, and none
    // listed the account's budgets to pick what to delete.
    const named = sdkCalls
      .filter((c) => c.client === 'budgets')
      .map((c) => c.input.BudgetName as string);
    expect(new Set(named)).toEqual(new Set([guardName]));
    expect(writes()).toEqual([]);
  });
});
