import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * budgets-action-sync keeps the bbg-deny-cur-* policy document in step with
 * the budget row. The policy name is keyed by (principal, target, period), so
 * every sync after the first one of a period finds the policy already in
 * place. The document AWS Budgets attaches on breach must still be the one
 * built from the row's current condition and inference-profile set, and
 * repeated edits must stay within IAM's five-versions-per-policy limit.
 *
 * IAM and Budgets are faked with small in-memory stores so the test can read
 * the default policy version IAM holds after each sync.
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

interface PolicyVersion {
  id: string;
  document: string;
}

interface StoredPolicy {
  versions: PolicyVersion[];
  defaultId: string;
  nextVersion: number;
}

// IAM allows at most five versions per customer managed policy.
const MAX_POLICY_VERSIONS = 5;

const iamPolicies = new Map<string, StoredPolicy>();

const awsError = (name: string): Error => Object.assign(new Error(name), { name });

const policyFor = (arn: string): StoredPolicy => {
  const p = iamPolicies.get(arn);
  if (!p) throw awsError('NoSuchEntityException');
  return p;
};

const fakeIam = async (cmd: Cmd): Promise<unknown> => {
  switch (cmd._kind) {
    case 'CreatePolicy': {
      const arn = `arn:aws:iam::123456789012:policy/${cmd.input.PolicyName as string}`;
      if (iamPolicies.has(arn)) throw awsError('EntityAlreadyExistsException');
      iamPolicies.set(arn, {
        versions: [{ id: 'v1', document: cmd.input.PolicyDocument as string }],
        defaultId: 'v1',
        nextVersion: 2,
      });
      return { Policy: { Arn: arn, DefaultVersionId: 'v1' } };
    }
    case 'GetPolicy': {
      const arn = cmd.input.PolicyArn as string;
      return { Policy: { Arn: arn, DefaultVersionId: policyFor(arn).defaultId } };
    }
    // IAM returns a version's document URL-encoded.
    case 'GetPolicyVersion': {
      const p = policyFor(cmd.input.PolicyArn as string);
      const v = p.versions.find((x) => x.id === cmd.input.VersionId);
      if (!v) throw awsError('NoSuchEntityException');
      return {
        PolicyVersion: {
          VersionId: v.id,
          IsDefaultVersion: v.id === p.defaultId,
          Document: encodeURIComponent(v.document),
        },
      };
    }
    case 'ListPolicyVersions': {
      const p = policyFor(cmd.input.PolicyArn as string);
      return {
        Versions: p.versions.map((v) => ({
          VersionId: v.id,
          IsDefaultVersion: v.id === p.defaultId,
        })),
      };
    }
    case 'DeletePolicyVersion': {
      const p = policyFor(cmd.input.PolicyArn as string);
      if (cmd.input.VersionId === p.defaultId) throw awsError('DeleteConflictException');
      p.versions = p.versions.filter((v) => v.id !== cmd.input.VersionId);
      return {};
    }
    case 'CreatePolicyVersion': {
      const p = policyFor(cmd.input.PolicyArn as string);
      if (p.versions.length >= MAX_POLICY_VERSIONS) throw awsError('LimitExceededException');
      const id = `v${p.nextVersion++}`;
      p.versions.push({ id, document: cmd.input.PolicyDocument as string });
      if (cmd.input.SetAsDefault === true) p.defaultId = id;
      return { PolicyVersion: { VersionId: id, IsDefaultVersion: p.defaultId === id } };
    }
    default:
      throw new Error(`Unhandled iam cmd: ${cmd._kind}`);
  }
};

// In-memory Budgets: budget names and their actions.
const budgetsByName = new Map<string, { ActionId: string; PolicyArn: string }[]>();
let nextActionId = 1;

const fakeBudgets = async (cmd: Cmd): Promise<unknown> => {
  const name = cmd.input.BudgetName as string | undefined;
  switch (cmd._kind) {
    case 'DescribeBudget':
      if (!name || !budgetsByName.has(name)) throw awsError('NotFoundException');
      return { Budget: { BudgetName: name } };
    case 'CreateBudget': {
      const b = cmd.input.Budget as { BudgetName: string };
      budgetsByName.set(b.BudgetName, []);
      return {};
    }
    case 'UpdateBudget':
      return {};
    case 'DescribeBudgetActionsForBudget':
      return {
        Actions: (budgetsByName.get(name!) ?? []).map((a) => ({
          ActionId: a.ActionId,
          Definition: { IamActionDefinition: { PolicyArn: a.PolicyArn } },
        })),
      };
    case 'CreateBudgetAction': {
      const def = cmd.input.Definition as { IamActionDefinition: { PolicyArn: string } };
      budgetsByName.get(name!)!.push({
        ActionId: `aid-${nextActionId++}`,
        PolicyArn: def.IamActionDefinition.PolicyArn,
      });
      return {};
    }
    case 'UpdateBudgetAction': {
      const def = cmd.input.Definition as { IamActionDefinition: { PolicyArn: string } };
      const a = (budgetsByName.get(name!) ?? []).find((x) => x.ActionId === cmd.input.ActionId);
      if (a) a.PolicyArn = def.IamActionDefinition.PolicyArn;
      return {};
    }
    case 'DeleteBudgetAction':
    case 'DeleteBudget':
      return {};
    default:
      throw new Error(`Unhandled budgets cmd: ${cmd._kind}`);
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
      return { send: (cmd: Cmd) => fakeBudgets(cmd) };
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
  const kinds = [
    'CreatePolicy',
    'GetPolicy',
    'GetPolicyVersion',
    'CreatePolicyVersion',
    'ListPolicyVersions',
    'DeletePolicyVersion',
  ];
  const mod: Record<string, unknown> = {
    IAMClient: vi.fn().mockImplementation(function () {
      return { send: (cmd: Cmd) => fakeIam(cmd) };
    }),
  };
  for (const k of kinds) {
    mod[`${k}Command`] = class extends FakeCommand {
      readonly _kind = k;
    };
  }
  return mod;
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
      singleMetric: () => ({ addDimension: vi.fn().mockReturnThis(), addMetric: vi.fn() }),
    },
    MetricUnit: real.MetricUnit,
  };
});

const importHandler = async () => (await import('../src/budgets-action-sync')).handler;

const PRINCIPAL = 'principal#arn:aws:iam::123456789012:role/research-agents';
const TARGET = 'model#anthropic.claude-sonnet-4-6';

const rowImage = (condition?: { tagKey: string; tagValue: string }) => ({
  principal: { S: PRINCIPAL },
  target: { S: TARGET },
  limitUsd: { N: '50' },
  action: { S: 'deny' },
  enabled: { BOOL: true },
  ...(condition
    ? {
        condition: {
          M: { tagKey: { S: condition.tagKey }, tagValue: { S: condition.tagValue } },
        },
      }
    : {}),
});

const streamEvent = (eventName: 'INSERT' | 'MODIFY', image: Record<string, unknown>) => ({
  Records: [{ eventName, dynamodb: { NewImage: image } }],
});

/** Default version document of the policy the Budgets Action attaches. */
const attachedPolicyDocument = (): Record<string, unknown> => {
  const actions = [...budgetsByName.values()].flat();
  expect(actions).toHaveLength(1);
  const p = iamPolicies.get(actions[0].PolicyArn);
  expect(p).toBeDefined();
  const current = p!.versions.find((v) => v.id === p!.defaultId);
  expect(current).toBeDefined();
  return JSON.parse(current!.document) as Record<string, unknown>;
};

beforeEach(() => {
  iamPolicies.clear();
  budgetsByName.clear();
  nextActionId = 1;
});

describe('budgets-action-sync policy document on budget edit', () => {
  it('a condition edit within the period updates the attached bbg-deny-cur policy document', async () => {
    const handler = await importHandler();
    const { buildDenyPolicy } = await import('../src/shared/policies.js');

    // Deny budget created without a condition: policy, Budget, Action.
    const first = await handler(streamEvent('INSERT', rowImage()) as never);
    expect(first).toEqual({ processed: 1, failures: 0 });
    expect(attachedPolicyDocument()).toEqual(
      buildDenyPolicy({ target: TARGET, associatedProfileArns: [] }),
    );

    // Operator scopes the deny to one session tag in the same period.
    const edited = await handler(
      streamEvent('MODIFY', rowImage({ tagKey: 'team', tagValue: 'research' })) as never,
    );
    expect(edited).toEqual({ processed: 1, failures: 0 });
    expect(attachedPolicyDocument()).toEqual(
      buildDenyPolicy({
        target: TARGET,
        associatedProfileArns: [],
        sessionTagKey: 'team',
        sessionTagValue: 'research',
      }),
    );

    // Operator removes the condition again: the deny covers every session.
    const cleared = await handler(streamEvent('MODIFY', rowImage()) as never);
    expect(cleared).toEqual({ processed: 1, failures: 0 });
    expect(attachedPolicyDocument()).toEqual(
      buildDenyPolicy({ target: TARGET, associatedProfileArns: [] }),
    );
  });

  it('repeated edits within the period stay within the IAM policy version limit', async () => {
    const handler = await importHandler();
    const { buildDenyPolicy } = await import('../src/shared/policies.js');

    await handler(streamEvent('INSERT', rowImage()) as never);
    for (let i = 1; i <= MAX_POLICY_VERSIONS + 2; i++) {
      const out = await handler(
        streamEvent('MODIFY', rowImage({ tagKey: 'team', tagValue: `team-${i}` })) as never,
      );
      expect(out).toEqual({ processed: 1, failures: 0 });
    }

    expect(attachedPolicyDocument()).toEqual(
      buildDenyPolicy({
        target: TARGET,
        associatedProfileArns: [],
        sessionTagKey: 'team',
        sessionTagValue: `team-${MAX_POLICY_VERSIONS + 2}`,
      }),
    );
    for (const p of iamPolicies.values()) {
      expect(p.versions.length).toBeLessThanOrEqual(MAX_POLICY_VERSIONS);
    }
  });
});
