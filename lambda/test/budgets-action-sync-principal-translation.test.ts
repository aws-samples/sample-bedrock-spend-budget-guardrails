import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { principalToAttachTarget } from '../src/shared/policies';

/**
 * How budgets-action-sync translates a Budgets row's principal into the
 * AWS Budget it creates (CostFilters) and into the Budgets Action that
 * attaches the bbg-deny-cur-* policy (IamActionDefinition Users/Roles).
 *
 * IAM AttachUserPolicy / AttachRolePolicy take a bare UserName / RoleName,
 * which cannot contain `/`. The real-time channel strips the ARN path
 * (shared/policies.ts principalToAttachTarget); the Budgets Action must
 * name the same entity.
 */

beforeAll(() => {
  process.env.STAGE_PREFIX = 'test';
  process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
  process.env.BUDGETS_ACTION_ROLE_ARN = 'arn:aws:iam::123456789012:role/test-bbg-budgets-action-role';
  process.env.AWS_ACCOUNT_ID = '123456789012';
  process.env.NOTIFY_EMAIL = 'noreply@example.com';
});

interface SdkCall {
  kind: string;
  input: Record<string, unknown>;
}

const sdkCalls: SdkCall[] = [];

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
  const commands: Record<string, unknown> = {};
  for (const kind of kinds) {
    commands[`${kind}Command`] = class extends FakeCommand {
      readonly _kind = kind;
    };
  }
  return {
    ...commands,
    BudgetsClient: vi.fn().mockImplementation(function () {
      return {
        send: (cmd: { _kind: string; input: Record<string, unknown> }) => {
          sdkCalls.push({ kind: cmd._kind, input: cmd.input });
          if (cmd._kind === 'DescribeBudget') {
            return Promise.reject(Object.assign(new Error('Budget not found'), { name: 'NotFoundException' }));
          }
          if (cmd._kind === 'DescribeBudgetActionsForBudget') return Promise.resolve({ Actions: [] });
          return Promise.resolve({});
        },
      };
    }),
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
          sdkCalls.push({ kind: cmd._kind, input: cmd.input });
          return Promise.resolve({ Policy: { Arn: `arn:aws:iam::123456789012:policy/${String(cmd.input.PolicyName)}` } });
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

vi.mock('../src/shared/powertools.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  metrics: {
    addMetric: vi.fn(),
    addDimension: vi.fn(),
    publishStoredMetrics: vi.fn(),
    singleMetric: () => ({ addDimension: vi.fn().mockReturnThis(), addMetric: vi.fn() }),
  },
  MetricUnit: { Count: 'Count', Milliseconds: 'Milliseconds' },
}));

const importHandler = async () => (await import('../src/budgets-action-sync')).handler;

const TARGET = 'model#anthropic.claude-sonnet-4-6';

const insertFor = (principal: string) => ({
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

type IamDefinition = { IamActionDefinition: { Users?: string[]; Roles?: string[]; PolicyArn: string } };

const createdActionDefinition = (): IamDefinition => {
  const call = sdkCalls.find((c) => c.kind === 'CreateBudgetAction');
  expect(call).toBeDefined();
  return call!.input.Definition as IamDefinition;
};

beforeEach(() => {
  sdkCalls.length = 0;
});

describe('budgets-action-sync principal translation', () => {
  it('names a path-qualified role (SSO reserved role) by its bare role name in the Budgets Action', async () => {
    const principal =
      'principal#arn:aws:iam::123456789012:role/aws-reserved/sso.amazonaws.com/us-west-2/AWSReservedSSO_Admin_abc123';
    const handler = await importHandler();
    const out = await handler(insertFor(principal) as never);
    expect(out).toEqual({ processed: 1, failures: 0 });

    // The real-time channel attaches its deny to this role name.
    expect(principalToAttachTarget(principal)).toEqual({ attachKind: 'role', name: 'AWSReservedSSO_Admin_abc123' });
    expect(createdActionDefinition().IamActionDefinition.Roles).toEqual(['AWSReservedSSO_Admin_abc123']);
  });

  it('names a path-qualified user by its bare user name in the Budgets Action', async () => {
    const principal = 'principal#arn:aws:iam::123456789012:user/engineering/alice';
    const handler = await importHandler();
    const out = await handler(insertFor(principal) as never);
    expect(out).toEqual({ processed: 1, failures: 0 });

    expect(principalToAttachTarget(principal)).toEqual({ attachKind: 'user', name: 'alice' });
    expect(createdActionDefinition().IamActionDefinition.Users).toEqual(['alice']);
  });

  it('filters the AWS Budget on the IAM principal ARN, not on the Budgets-table key prefix', async () => {
    const principal = 'principal#arn:aws:iam::123456789012:user/alice';
    const handler = await importHandler();
    await handler(insertFor(principal) as never);

    const createBudget = sdkCalls.find((c) => c.kind === 'CreateBudget');
    expect(createBudget).toBeDefined();
    const filters = (createBudget!.input.Budget as { CostFilters: Record<string, string[]> }).CostFilters;
    // `principal#` is the Budgets table's key prefix; billing data carries
    // the bare ARN, so a filter value containing it matches no cost.
    for (const value of filters.TagKeyValue ?? []) {
      expect(value).not.toContain('principal#');
    }
  });
});
