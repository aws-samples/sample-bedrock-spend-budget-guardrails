import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * budgets-action-sync across a calendar-month boundary.
 *
 * The CUR deny policy name carries the period (`bbg-deny-cur-<hash>-<period>`),
 * while the AWS Budget itself is keyed only by (principal, target) and is
 * MONTHLY. A budget row that is synced in May and modified again in June must
 * still end up with exactly one Budget Action on its AWS Budget: the June sync
 * updates the May action to the June policy instead of adding a second one.
 *
 * The Budgets and IAM SDK clients are replaced by a small in-memory fake that
 * keeps the actions per budget, so the test observes what AWS Budgets would
 * hold after each stream record.
 */

beforeAll(() => {
  process.env.STAGE_PREFIX = 'test';
  process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
  process.env.BUDGETS_ACTION_ROLE_ARN = 'arn:aws:iam::123456789012:role/test-bbg-budgets-action-role';
  process.env.AWS_ACCOUNT_ID = '123456789012';
  process.env.NOTIFY_EMAIL = 'noreply@example.com';
});

interface FakeAction {
  ActionId: string;
  Definition: { IamActionDefinition: { PolicyArn: string; Users?: string[]; Roles?: string[] } };
}

// In-memory AWS Budgets / IAM state.
const budgetsByName = new Map<string, Record<string, unknown>>();
const actionsByBudget = new Map<string, FakeAction[]>();
const policies = new Set<string>();
let nextActionId = 1;

const budgetsSend = (cmd: { _kind: string; input: Record<string, unknown> }): unknown => {
  const body = (cmd.input.Budget ?? cmd.input.NewBudget) as { BudgetName?: string } | undefined;
  const name = (cmd.input.BudgetName ?? body?.BudgetName) as string;
  switch (cmd._kind) {
    case 'DescribeBudget': {
      const b = budgetsByName.get(name);
      if (!b) throw Object.assign(new Error('Budget not found'), { name: 'NotFoundException' });
      return { Budget: b };
    }
    case 'CreateBudget':
      budgetsByName.set(name, cmd.input.Budget as Record<string, unknown>);
      return {};
    case 'UpdateBudget':
      budgetsByName.set(name, cmd.input.NewBudget as Record<string, unknown>);
      return {};
    case 'DeleteBudget':
      budgetsByName.delete(name);
      actionsByBudget.delete(name);
      return {};
    case 'DescribeBudgetActionsForBudget':
      return { Actions: [...(actionsByBudget.get(name) ?? [])] };
    case 'CreateBudgetAction': {
      const list = actionsByBudget.get(name) ?? [];
      const action: FakeAction = {
        ActionId: `aid-${nextActionId++}`,
        Definition: cmd.input.Definition as FakeAction['Definition'],
      };
      list.push(action);
      actionsByBudget.set(name, list);
      return { ActionId: action.ActionId };
    }
    case 'UpdateBudgetAction': {
      const list = actionsByBudget.get(name) ?? [];
      const a = list.find((x) => x.ActionId === cmd.input.ActionId);
      if (!a) throw Object.assign(new Error('Action not found'), { name: 'NotFoundException' });
      a.Definition = cmd.input.Definition as FakeAction['Definition'];
      return {};
    }
    case 'DeleteBudgetAction': {
      const list = actionsByBudget.get(name) ?? [];
      actionsByBudget.set(
        name,
        list.filter((x) => x.ActionId !== cmd.input.ActionId),
      );
      return {};
    }
    default:
      throw new Error(`Unhandled budgets cmd: ${cmd._kind}`);
  }
};

const iamSend = (cmd: { _kind: string; input: Record<string, unknown> }): unknown => {
  switch (cmd._kind) {
    case 'CreatePolicy': {
      const arn = `arn:aws:iam::123456789012:policy/${cmd.input.PolicyName as string}`;
      if (policies.has(arn)) {
        throw Object.assign(new Error('exists'), { name: 'EntityAlreadyExistsException' });
      }
      policies.add(arn);
      return { Policy: { Arn: arn } };
    }
    case 'GetPolicy':
      return { Policy: { Arn: cmd.input.PolicyArn as string } };
    default:
      throw new Error(`Unhandled iam cmd: ${cmd._kind}`);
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
        send: async (cmd: { _kind: string; input: Record<string, unknown> }) => budgetsSend(cmd),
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
        send: async (cmd: { _kind: string; input: Record<string, unknown> }) => iamSend(cmd),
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

// Keep the real `periodFor` (driven by the system clock) and stub only the
// DynamoDB client used for the inference-profile lookup.
vi.mock('../src/shared/ddb.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/shared/ddb.js')>()),
  ddb: { send: vi.fn(async () => ({ Items: [] })) },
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
      singleMetric: () => ({ addDimension: vi.fn().mockReturnThis(), addMetric: vi.fn() }),
    },
    MetricUnit: real.MetricUnit,
  };
});

const importHandler = async () => (await import('../src/budgets-action-sync')).handler;

const PRINCIPAL = 'principal#arn:aws:iam::123456789012:user/alice';
const TARGET = 'model#anthropic.claude-sonnet-4-6';

const record = (eventName: 'INSERT' | 'MODIFY', limit: string) => ({
  Records: [
    {
      eventName,
      dynamodb: {
        NewImage: {
          principal: { S: PRINCIPAL },
          target: { S: TARGET },
          limitUsd: { N: limit },
          action: { S: 'deny' },
          enabled: { BOOL: true },
        },
      },
    },
  ],
});

beforeEach(() => {
  budgetsByName.clear();
  actionsByBudget.clear();
  policies.clear();
  nextActionId = 1;
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('budgets-action-sync across a month boundary', () => {
  it('a MODIFY in a later month updates the existing Budget Action instead of creating a second one', async () => {
    const handler = await importHandler();

    // May: the row is created and synced.
    vi.setSystemTime(new Date('2026-05-20T12:00:00Z'));
    expect(await handler(record('INSERT', '50') as never)).toEqual({ processed: 1, failures: 0 });
    expect(budgetsByName.size).toBe(1);
    const [budgetName] = [...budgetsByName.keys()];
    const mayActions = actionsByBudget.get(budgetName) ?? [];
    expect(mayActions).toHaveLength(1);
    expect(mayActions[0].Definition.IamActionDefinition.PolicyArn).toMatch(/-2026-05$/);

    // June: the operator raises the limit on the same row.
    vi.setSystemTime(new Date('2026-06-03T09:00:00Z'));
    expect(await handler(record('MODIFY', '80') as never)).toEqual({ processed: 1, failures: 0 });

    const actions = actionsByBudget.get(budgetName) ?? [];
    const policyArns = actions.map((a) => a.Definition.IamActionDefinition.PolicyArn);
    // One budget, one deny action: the May action now carries the June policy.
    expect(policyArns).toEqual([expect.stringMatching(/-2026-06$/)]);
    expect(actions[0].ActionId).toBe(mayActions[0].ActionId);
  });
});
