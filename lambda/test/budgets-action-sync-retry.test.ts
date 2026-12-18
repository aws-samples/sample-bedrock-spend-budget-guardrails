import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * budgets-action-sync is wired to the Budgets table stream with
 * `retryAttempts: 3` and `bisectBatchOnError: true`
 * (infra/lib/budgets-action-stack.ts). Lambda's DynamoDB event source only
 * retries a batch when the handler invocation fails; a resolved invocation
 * checkpoints the shard past every record in the batch.
 *
 * These tests deliver a stream record the way the event source does and
 * check that a transient AWS error part-way through syncing a deny budget
 * (after the Budget and the bbg-deny-cur-* policy exist, before the
 * Budgets Action does) is retried until the Budgets Action is created.
 */

beforeAll(() => {
  process.env.STAGE_PREFIX = 'test';
  process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
  process.env.BUDGETS_ACTION_ROLE_ARN = 'arn:aws:iam::123456789012:role/test-bbg-budgets-action-role';
  process.env.AWS_ACCOUNT_ID = '123456789012';
  process.env.NOTIFY_EMAIL = 'noreply@example.com';
});

interface Cmd {
  _kind: string;
  input: Record<string, unknown>;
}

const budgetsSendMock = vi.fn();
const iamSendMock = vi.fn();

vi.mock('@aws-sdk/client-budgets', () => {
  class FakeCommand {
    constructor(public readonly input: Record<string, unknown>) {}
  }
  return {
    BudgetsClient: vi.fn().mockImplementation(function () {
      return { send: (cmd: Cmd) => budgetsSendMock(cmd) };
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
      return { send: (cmd: Cmd) => iamSendMock(cmd) };
    }),
    CreatePolicyCommand: class extends FakeCommand {
      readonly _kind = 'CreatePolicy';
    },
    GetPolicyCommand: class extends FakeCommand {
      readonly _kind = 'GetPolicy';
    },
    GetPolicyVersionCommand: class extends FakeCommand {
      readonly _kind = 'GetPolicyVersion';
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

const importHandler = async () => (await import('../src/budgets-action-sync/index.js')).handler;

const PRINCIPAL = 'principal#arn:aws:iam::123456789012:user/alice';
const TARGET = 'model#anthropic.claude-sonnet-4-6';

const denyInsertEvent = () => ({
  Records: [
    {
      eventName: 'INSERT' as const,
      dynamodb: {
        NewImage: {
          principal: { S: PRINCIPAL },
          target: { S: TARGET },
          limitUsd: { N: '50' },
          action: { S: 'deny' },
          enabled: { BOOL: true },
        },
      },
    },
  ],
});

/** Simulated AWS Budgets / IAM account state. */
interface Account {
  budgets: Set<string>;
  policies: Set<string>;
  actions: { budgetName: string; policyArn: string }[];
}

let account: Account;
/** policy ARN -> the document CreatePolicy stored. */
const policyDocuments = new Map<string, string>();

const throttling = () =>
  Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });

/**
 * Installs AWS fakes backed by `account`. `throttleOnce` names one Budgets
 * command that fails with ThrottlingException on its first call only.
 */
const installAwsFakes = (throttleOnce: string) => {
  let throttled = false;
  budgetsSendMock.mockImplementation(async (cmd: Cmd) => {
    if (cmd._kind === throttleOnce && !throttled) {
      throttled = true;
      throw throttling();
    }
    switch (cmd._kind) {
      case 'DescribeBudget': {
        if (!account.budgets.has(cmd.input.BudgetName as string)) {
          throw Object.assign(new Error('Budget not found'), { name: 'NotFoundException' });
        }
        return { Budget: { BudgetName: cmd.input.BudgetName } };
      }
      case 'CreateBudget': {
        const b = cmd.input.Budget as { BudgetName: string };
        account.budgets.add(b.BudgetName);
        return {};
      }
      case 'UpdateBudget':
        return {};
      case 'DescribeBudgetActionsForBudget':
        return {
          Actions: account.actions
            .filter((a) => a.budgetName === cmd.input.BudgetName)
            .map((a, i) => ({
              ActionId: `aid-${i}`,
              Definition: { IamActionDefinition: { PolicyArn: a.policyArn } },
            })),
        };
      case 'CreateBudgetAction': {
        const def = cmd.input.Definition as { IamActionDefinition: { PolicyArn: string } };
        account.actions.push({
          budgetName: cmd.input.BudgetName as string,
          policyArn: def.IamActionDefinition.PolicyArn,
        });
        return { ActionId: `aid-${account.actions.length - 1}` };
      }
      case 'UpdateBudgetAction':
        return {};
      default:
        throw new Error(`Unhandled budgets cmd: ${cmd._kind}`);
    }
  });
  iamSendMock.mockImplementation(async (cmd: Cmd) => {
    switch (cmd._kind) {
      case 'CreatePolicy': {
        const name = cmd.input.PolicyName as string;
        if (account.policies.has(name)) {
          throw Object.assign(new Error('exists'), { name: 'EntityAlreadyExistsException' });
        }
        account.policies.add(name);
        policyDocuments.set(`arn:aws:iam::123456789012:policy/${name}`, cmd.input.PolicyDocument as string);
        return { Policy: { Arn: `arn:aws:iam::123456789012:policy/${name}` } };
      }
      case 'GetPolicy':
        return { Policy: { Arn: cmd.input.PolicyArn as string, DefaultVersionId: 'v1' } };
      // IAM returns the default version's document URL-encoded.
      case 'GetPolicyVersion':
        return {
          PolicyVersion: {
            VersionId: 'v1',
            Document: encodeURIComponent(policyDocuments.get(cmd.input.PolicyArn as string) ?? ''),
          },
        };
      default:
        throw new Error(`Unhandled iam cmd: ${cmd._kind}`);
    }
  });
};

/**
 * Delivers one batch the way Lambda's DynamoDB event source does with
 * `retryAttempts: 3`: a failed invocation is retried (up to 3 more times);
 * a resolved invocation checkpoints the batch and it is never seen again.
 * Returns the number of invocations made.
 */
const deliverFromStream = async (
  handler: (e: never) => Promise<unknown>,
  event: unknown,
  retryAttempts = 3,
): Promise<number> => {
  let invocations = 0;
  for (let attempt = 0; attempt <= retryAttempts; attempt++) {
    invocations++;
    try {
      await handler(event as never);
      return invocations;
    } catch {
      // Invocation failed: the event source retries the batch.
    }
  }
  return invocations;
};

beforeEach(() => {
  budgetsSendMock.mockReset();
  iamSendMock.mockReset();
  account = { budgets: new Set(), policies: new Set(), actions: [] };
  policyDocuments.clear();
});

describe('budgets-action-sync stream retry', () => {
  it('a throttled CreateBudgetAction is retried until the deny budget has its Budgets Action', async () => {
    const handler = await importHandler();
    installAwsFakes('CreateBudgetAction');

    const invocations = await deliverFromStream(handler, denyInsertEvent());

    // Budget and bbg-deny-cur-* policy were created on the first attempt.
    expect(account.budgets.size).toBe(1);
    expect([...account.policies][0]).toMatch(/^bbg-deny-cur-[0-9a-f]{12}-2026-05$/);
    // The transient throttle must not leave the deny budget without the
    // Budgets Action that attaches that policy on breach.
    expect({ invocations, actions: account.actions.length }).toEqual({
      invocations: 2,
      actions: 1,
    });
  });

  it('a throttled DescribeBudgetActionsForBudget is retried until the deny budget has its Budgets Action', async () => {
    const handler = await importHandler();
    installAwsFakes('DescribeBudgetActionsForBudget');

    const invocations = await deliverFromStream(handler, denyInsertEvent());

    expect(account.budgets.size).toBe(1);
    expect(account.policies.size).toBe(1);
    expect({ invocations, actions: account.actions.length }).toEqual({
      invocations: 2,
      actions: 1,
    });
  });
});
