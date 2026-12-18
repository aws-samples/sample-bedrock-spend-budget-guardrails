import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';

// POST /admin/budget/release for a budget whose deny came from the CUR +
// Budgets channel (docs/parallel-enforcement.md). budgets-action-sync mirrors
// the Budgets row to an AWS Budget + APPLY_IAM_POLICY Budget Action on a
// bbg-deny-cur-* policy; on a CUR breach AWS Budgets attaches that policy to
// the principal by itself. The real-time channel did not fire (the meter was
// degraded), so no RunningSpend row carries an enforcementPolicyArn stamp.
// Release still lifts that deny.

// Both handlers read their environment when the module loads (imported below).
process.env.STAGE_PREFIX = 'test';
process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
process.env.BUDGETS_ACTION_ROLE_ARN = 'arn:aws:iam::123456789012:role/test-bbg-budgets-action-role';
process.env.AWS_ACCOUNT_ID = '123456789012';
process.env.NOTIFY_EMAIL = 'noreply@example.com';
process.env.BUDGETS_TABLE = 'test-budgets';
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
// Set by app-stage only where the CUR + Budgets channel is deployed.
process.env.BUDGETS_ACTION_ENABLED = 'true';

const commandName = (cmd: unknown): string => (cmd as { constructor: { name: string } }).constructor.name;
const commandInput = (cmd: unknown): Record<string, unknown> =>
  (cmd as { input: Record<string, unknown> }).input;
const awsError = (name: string): Error => Object.assign(new Error(name), { name });

// ── In-memory IAM: policies and their user attachments ───────────────────
const iamPolicies = new Set<string>();
const userAttachments = new Map<string, Set<string>>();

const attachedPolicyNames = (user: string): string[] =>
  [...(userAttachments.get(user) ?? [])].map((arn) => arn.split('/').pop() ?? arn).sort();

const iamSend = async (cmd: unknown): Promise<unknown> => {
  const input = commandInput(cmd);
  switch (commandName(cmd)) {
    case 'CreatePolicyCommand': {
      const arn = `arn:aws:iam::123456789012:policy/${input.PolicyName as string}`;
      if (iamPolicies.has(arn)) throw awsError('EntityAlreadyExistsException');
      iamPolicies.add(arn);
      return { Policy: { Arn: arn } };
    }
    case 'GetPolicyCommand': {
      if (!iamPolicies.has(input.PolicyArn as string)) throw awsError('NoSuchEntityException');
      return { Policy: { Arn: input.PolicyArn } };
    }
    case 'AttachUserPolicyCommand': {
      const set = userAttachments.get(input.UserName as string) ?? new Set<string>();
      set.add(input.PolicyArn as string);
      userAttachments.set(input.UserName as string, set);
      return {};
    }
    case 'ListEntitiesForPolicyCommand': {
      if (!iamPolicies.has(input.PolicyArn as string)) throw awsError('NoSuchEntityException');
      const users = [...userAttachments.entries()]
        .filter(([, arns]) => arns.has(input.PolicyArn as string))
        .map(([UserName]) => ({ UserName }));
      return { PolicyUsers: users, PolicyRoles: [], PolicyGroups: [] };
    }
    case 'DetachUserPolicyCommand': {
      userAttachments.get(input.UserName as string)?.delete(input.PolicyArn as string);
      return {};
    }
    case 'ListPolicyVersionsCommand':
      return { Versions: [] };
    case 'DeletePolicyCommand': {
      iamPolicies.delete(input.PolicyArn as string);
      return {};
    }
    default:
      return {};
  }
};

// ── In-memory AWS Budgets: budgets and their actions ─────────────────────
interface BudgetAction {
  ActionId: string;
  Definition: { IamActionDefinition: { PolicyArn: string; Users?: string[]; Roles?: string[] } };
}
const awsBudgets = new Set<string>();
const budgetActions = new Map<string, BudgetAction[]>();

const budgetsSend = async (cmd: unknown): Promise<unknown> => {
  const input = commandInput(cmd);
  const name = input.BudgetName as string;
  switch (commandName(cmd)) {
    case 'DescribeBudgetCommand':
      if (!awsBudgets.has(name)) throw awsError('NotFoundException');
      return { Budget: { BudgetName: name } };
    case 'CreateBudgetCommand':
      awsBudgets.add((input.Budget as { BudgetName: string }).BudgetName);
      return {};
    case 'UpdateBudgetCommand':
      return {};
    case 'DescribeBudgetActionsForBudgetCommand':
      return { Actions: budgetActions.get(name) ?? [] };
    case 'CreateBudgetActionCommand': {
      const list = budgetActions.get(name) ?? [];
      list.push({
        ActionId: `action-${list.length + 1}`,
        Definition: input.Definition as BudgetAction['Definition'],
      });
      budgetActions.set(name, list);
      return { ActionId: `action-${list.length}` };
    }
    default:
      return {};
  }
};

// What AWS Budgets does when the CUR-driven threshold is breached: it runs
// every APPLY_IAM_POLICY action on the budget with its execution role.
const awsBudgetsExecutesActions = async (): Promise<void> => {
  for (const actions of budgetActions.values()) {
    for (const a of actions) {
      const def = a.Definition.IamActionDefinition;
      for (const user of def.Users ?? []) {
        await iamSend(new AttachUserPolicyCommand({ UserName: user, PolicyArn: def.PolicyArn }));
      }
    }
  }
};

vi.mock('@aws-sdk/client-budgets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-budgets')>();
  return {
    ...actual,
    BudgetsClient: class {
      send(cmd: unknown) {
        return budgetsSend(cmd);
      }
    },
  };
});

vi.mock('@aws-sdk/client-iam', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-iam')>();
  return {
    ...actual,
    IAMClient: class {
      send(cmd: unknown) {
        return iamSend(cmd);
      }
    },
  };
});

vi.mock('../src/shared/iam-cross-account.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/iam-cross-account.js')>();
  return {
    ...actual,
    iamForAccount: async () => ({ send: (cmd: unknown) => iamSend(cmd) }),
  };
});

// ── In-memory DynamoDB: RunningSpend rows (no stamp: the meter was degraded)
type SpendRow = {
  principal: string;
  sk: string;
  period: string;
  target: string;
  spendUsd: number;
  enforcementPolicyArn?: string;
};
let spendRows: SpendRow[] = [];

const ddbSend = async (cmd: unknown): Promise<unknown> => {
  const input = commandInput(cmd);
  if (commandName(cmd) === 'QueryCommand') {
    if (input.TableName !== 'test-running-spend') return { Items: [] };
    return { Items: spendRows.filter((r) => r.enforcementPolicyArn).map((r) => ({ ...r })) };
  }
  return {};
};

vi.mock('../src/shared/ddb.js', () => ({
  ddb: { send: (cmd: unknown) => ddbSend(cmd) },
  periodFor: (d: Date = new Date()) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`,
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

const { AttachUserPolicyCommand } = await import('@aws-sdk/client-iam');
const { handler: syncHandler } = await import('../src/budgets-action-sync/index.js');
const { handler: apiHandler } = await import('../src/api/budgets/index.js');

const PRINCIPAL = 'principal#arn:aws:iam::123456789012:user/alice';
const TARGET = 'model#anthropic.claude-sonnet-4-6';

const budgetInsert = {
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
};

const releaseEvent = (): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'POST /admin/budget/release',
    requestContext: {
      authorizer: { jwt: { claims: { 'bbg:scope': '["*"]', 'cognito:groups': ['BBG-Admin-Wildcard'] } } },
    },
    queryStringParameters: { principal: PRINCIPAL, target: TARGET },
    isBase64Encoded: false,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

describe('POST /admin/budget/release with a deny attached by AWS Budgets', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-20T12:00:00Z'));
    iamPolicies.clear();
    userAttachments.clear();
    awsBudgets.clear();
    budgetActions.clear();
    spendRows = [
      {
        principal: PRINCIPAL,
        sk: `period#2026-05#target#${TARGET}`,
        period: '2026-05',
        target: TARGET,
        spendUsd: 12,
      },
    ];
  });

  it('lifts the bbg-deny-cur policy that AWS Budgets attached', async () => {
    // budgets-action-sync mirrors the Budgets row to an AWS Budget + Action.
    const sync = await syncHandler(budgetInsert as never);
    expect(sync).toEqual({ processed: 1, failures: 0 });

    // CUR shows the breach; AWS Budgets attaches the bbg-deny-cur policy.
    await awsBudgetsExecutesActions();
    const attached = attachedPolicyNames('alice');
    expect(attached).toHaveLength(1);
    expect(attached[0]).toMatch(/^bbg-deny-cur-[0-9a-f]{12}-2026-05$/);

    // The admin releases the budget's enforcement.
    const r = (await apiHandler(releaseEvent())) as { statusCode: number; body: string };
    const body = JSON.parse(r.body) as { released?: boolean; reason?: string };

    // The release reports and lifts the deny that blocks alice.
    expect({ statusCode: r.statusCode, body, stillAttachedToAlice: attachedPolicyNames('alice') }).toEqual({
      statusCode: 200,
      body: expect.objectContaining({ released: true }),
      stillAttachedToAlice: [],
    });
  });

  it("lifts the previous month's bbg-deny-cur policy after the month changes", async () => {
    vi.setSystemTime(new Date('2026-04-28T12:00:00Z'));
    const sync = await syncHandler(budgetInsert as never);
    expect(sync).toEqual({ processed: 1, failures: 0 });
    await awsBudgetsExecutesActions();
    expect(attachedPolicyNames('alice')).toEqual([expect.stringMatching(/^bbg-deny-cur-[0-9a-f]{12}-2026-04$/)]);

    vi.setSystemTime(new Date('2026-05-02T12:00:00Z'));
    const r = (await apiHandler(releaseEvent())) as { statusCode: number; body: string };

    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ released: true });
    expect(attachedPolicyNames('alice')).toEqual([]);
  });

  it('reports no active enforcement while the bbg-deny-cur policy exists but is not attached', async () => {
    const sync = await syncHandler(budgetInsert as never);
    expect(sync).toEqual({ processed: 1, failures: 0 });
    expect(attachedPolicyNames('alice')).toEqual([]);

    const r = (await apiHandler(releaseEvent())) as { statusCode: number; body: string };

    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ released: false, reason: 'No active enforcement found' });
  });
});
