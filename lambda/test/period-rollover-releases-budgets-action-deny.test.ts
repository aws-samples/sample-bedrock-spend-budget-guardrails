import {
  BudgetsClient,
  CreateBudgetActionCommand,
  CreateBudgetCommand,
  DescribeBudgetActionsForBudgetCommand,
  DescribeBudgetCommand,
  UpdateBudgetActionCommand,
  UpdateBudgetCommand,
} from '@aws-sdk/client-budgets';
import {
  CreatePolicyCommand,
  DeletePolicyCommand,
  DeletePolicyVersionCommand,
  DetachRolePolicyCommand,
  DetachUserPolicyCommand,
  GetPolicyCommand,
  IAMClient,
  ListEntitiesForPolicyCommand,
  ListPoliciesCommand,
  ListPolicyVersionsCommand,
} from '@aws-sdk/client-iam';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBRecord, DynamoDBStreamEvent } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Period rollover releases the CUR + Budgets channel deny.
 *
 * `budgets-action-sync` mirrors a deny budget to an AWS Budget whose
 * APPLY_IAM_POLICY Budget Action points at `bbg-deny-cur-<hash>-<period>`.
 * AWS Budgets attaches that policy itself on a CUR breach, so no
 * RunningSpend row carries it in `enforcementPolicyArn`. When the month
 * closes, `period-rollover` detaches and deletes the closed month's
 * `bbg-deny-cur-*` policies alongside the stamped real-time ones
 * (docs/parallel-enforcement.md, docs/demo.md "Period rollover detaches
 * both") and leaves other months' policies alone.
 */

const ACCOUNT = '123456789012';
process.env.AWS_REGION = 'us-east-1';
process.env.AWS_ACCOUNT_ID = ACCOUNT;
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
process.env.BUDGETS_ACTION_ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/bbg-budgets-action`;
process.env.NOTIFY_EMAIL = 'ops@example.com';
process.env.STAGE_PREFIX = 'test';
// Set by app-stage only where the CUR + Budgets channel is deployed.
process.env.BUDGETS_ACTION_ENABLED = 'true';

const budgetsMock = mockClient(BudgetsClient);
const iamMock = mockClient(IAMClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

const PRINCIPAL = `principal#arn:aws:iam::${ACCOUNT}:user/alice`;
const TARGET = 'model#*';
const CLOSED_PERIOD = '2026-05';

const awsError = (name: string): Error => Object.assign(new Error(name), { name });

// ---- In-memory AWS state -------------------------------------------------

/** policyArn -> set of user names the policy is attached to. */
const iamPolicies = new Map<string, Set<string>>();
/** budgetName -> exists. */
const awsBudgets = new Set<string>();
interface StoredAction {
  ActionId: string;
  BudgetName: string;
  Definition: { IamActionDefinition: { PolicyArn: string; Users?: string[] } };
}
const budgetActions: StoredAction[] = [];

/** RunningSpend row the real-time meter wrote for alice in the closed month. */
const spendRow = {
  principal: PRINCIPAL,
  sk: `period#${CLOSED_PERIOD}#target#${TARGET}`,
  period: CLOSED_PERIOD,
  target: TARGET,
  costUsd: 142.5,
};

const installFakes = (): void => {
  // AWS Budgets
  budgetsMock.on(DescribeBudgetCommand).callsFake((input) => {
    if (!awsBudgets.has(input.BudgetName)) throw awsError('NotFoundException');
    return { Budget: { BudgetName: input.BudgetName } };
  });
  budgetsMock.on(CreateBudgetCommand).callsFake((input) => {
    awsBudgets.add(input.Budget.BudgetName);
    return {};
  });
  budgetsMock.on(UpdateBudgetCommand).resolves({});
  budgetsMock.on(DescribeBudgetActionsForBudgetCommand).callsFake((input) => ({
    Actions: budgetActions.filter((a) => a.BudgetName === input.BudgetName),
  }));
  budgetsMock.on(CreateBudgetActionCommand).callsFake((input) => {
    const ActionId = `action-${budgetActions.length + 1}`;
    budgetActions.push({ ActionId, BudgetName: input.BudgetName, Definition: input.Definition });
    return { ActionId };
  });
  budgetsMock.on(UpdateBudgetActionCommand).resolves({});

  // IAM
  iamMock.on(CreatePolicyCommand).callsFake((input) => {
    const arn = `arn:aws:iam::${ACCOUNT}:policy/${input.PolicyName}`;
    if (iamPolicies.has(arn)) throw awsError('EntityAlreadyExistsException');
    iamPolicies.set(arn, new Set());
    return { Policy: { Arn: arn, PolicyName: input.PolicyName } };
  });
  iamMock.on(GetPolicyCommand).callsFake((input) => {
    if (!iamPolicies.has(input.PolicyArn)) throw awsError('NoSuchEntityException');
    return { Policy: { Arn: input.PolicyArn } };
  });
  iamMock.on(ListPoliciesCommand).callsFake((input) => {
    expect(input.Scope).toBe('Local');
    return {
      Policies: [...iamPolicies.keys()].map((Arn) => ({
        Arn,
        PolicyName: Arn.slice(Arn.indexOf(':policy/') + ':policy/'.length),
      })),
      IsTruncated: false,
    };
  });
  iamMock.on(ListEntitiesForPolicyCommand).callsFake((input) => {
    const users = iamPolicies.get(input.PolicyArn);
    if (!users) throw awsError('NoSuchEntityException');
    return { PolicyUsers: [...users].map((UserName) => ({ UserName })), PolicyRoles: [] };
  });
  iamMock.on(DetachUserPolicyCommand).callsFake((input) => {
    iamPolicies.get(input.PolicyArn)?.delete(input.UserName);
    return {};
  });
  iamMock.on(DetachRolePolicyCommand).resolves({});
  iamMock.on(ListPolicyVersionsCommand).resolves({ Versions: [] });
  iamMock.on(DeletePolicyVersionCommand).resolves({});
  iamMock.on(DeletePolicyCommand).callsFake((input) => {
    const users = iamPolicies.get(input.PolicyArn);
    if (!users) throw awsError('NoSuchEntityException');
    if (users.size > 0) throw awsError('DeleteConflictException');
    iamPolicies.delete(input.PolicyArn);
    return {};
  });

  // DynamoDB (RunningSpend byPeriod index + base-table reads)
  ddbMock.on(QueryCommand).callsFake((input) => {
    if (input.IndexName === 'byPeriod') {
      const p = input.ExpressionAttributeValues?.[':p'];
      return { Items: spendRow.period === p ? [{ ...spendRow }] : [] };
    }
    return { Items: [] };
  });
  ddbMock.on(GetCommand).callsFake((input) => {
    const k = input.Key as { principal: string; sk: string };
    return k.principal === spendRow.principal && k.sk === spendRow.sk
      ? { Item: { ...spendRow } }
      : {};
  });
  ddbMock.on(UpdateCommand).resolves({});
  ddbMock.on(PutCommand).resolves({});
};

/** AWS Budgets executing an APPLY_IAM_POLICY action on a CUR breach. */
const awsBudgetsExecutes = (action: StoredAction): void => {
  const def = action.Definition.IamActionDefinition;
  for (const u of def.Users ?? []) iamPolicies.get(def.PolicyArn)?.add(u);
};

const insertRecord = (row: Record<string, unknown>): DynamoDBStreamEvent => ({
  Records: [
    {
      eventName: 'INSERT',
      dynamodb: { NewImage: marshall(row) },
    } as unknown as DynamoDBRecord,
  ],
});

beforeEach(() => {
  budgetsMock.reset();
  iamMock.reset();
  ddbMock.reset();
  iamPolicies.clear();
  awsBudgets.clear();
  budgetActions.length = 0;
  installFakes();
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('period rollover releases the CUR + Budgets channel deny', () => {
  it('detaches and deletes the bbg-deny-cur policy AWS Budgets attached during the closed month', async () => {
    const sync = (await import('../src/budgets-action-sync/index.js')).handler;
    const rollover = (await import('../src/period-rollover/index.js')).handler;

    // May 2026: operator saves a deny budget for alice.
    vi.setSystemTime(new Date('2026-05-10T12:00:00Z'));
    const res = await sync(
      insertRecord({
        principal: PRINCIPAL,
        target: TARGET,
        limitUsd: 100,
        action: 'deny',
        enabled: true,
      }),
    );
    expect(res).toEqual({ processed: 1, failures: 0 });
    expect(budgetActions).toHaveLength(1);
    const curPolicyArn = budgetActions[0].Definition.IamActionDefinition.PolicyArn;
    expect(curPolicyArn).toMatch(new RegExp(`:policy/bbg-deny-cur-[0-9a-f]+-${CLOSED_PERIOD}$`));

    // Late May: the CUR refresh shows the breach and AWS Budgets attaches
    // the deny to alice.
    vi.setSystemTime(new Date('2026-05-28T08:00:00Z'));
    awsBudgetsExecutes(budgetActions[0]);
    expect([...(iamPolicies.get(curPolicyArn) ?? [])]).toEqual(['alice']);

    // June 1st: the monthly schedule invokes period-rollover with no payload,
    // which rolls over the closed period (2026-05).
    vi.setSystemTime(new Date('2026-06-01T00:05:00Z'));
    const out = await rollover();
    expect(out).toEqual({ rolledOver: 1 });

    // The closed month's CUR deny must be gone: no longer attached to alice
    // and deleted, so alice is not denied into June.
    const stillAttachedTo = [...(iamPolicies.get(curPolicyArn) ?? [])];
    expect(stillAttachedTo, `${curPolicyArn} still attached after rollover`).toEqual([]);
    expect(iamPolicies.has(curPolicyArn)).toBe(false);
  }, 15_000);

  it('leaves the bbg-deny-cur policy of the open month attached', async () => {
    const sync = (await import('../src/budgets-action-sync/index.js')).handler;
    const rollover = (await import('../src/period-rollover/index.js')).handler;

    // June 2026: the deny budget is synced and AWS Budgets attaches June's
    // CUR deny to alice.
    vi.setSystemTime(new Date('2026-06-10T12:00:00Z'));
    const res = await sync(
      insertRecord({
        principal: PRINCIPAL,
        target: TARGET,
        limitUsd: 100,
        action: 'deny',
        enabled: true,
      }),
    );
    expect(res).toEqual({ processed: 1, failures: 0 });
    const junePolicyArn = budgetActions[0].Definition.IamActionDefinition.PolicyArn;
    expect(junePolicyArn).toMatch(/:policy\/bbg-deny-cur-[0-9a-f]+-2026-06$/);
    awsBudgetsExecutes(budgetActions[0]);

    // An operator re-runs the rollover of the closed month (2026-05).
    const out = await rollover({ period: CLOSED_PERIOD });
    expect(out).toEqual({ rolledOver: 1 });

    expect([...(iamPolicies.get(junePolicyArn) ?? [])]).toEqual(['alice']);
    expect(iamMock.commandCalls(DetachUserPolicyCommand)).toHaveLength(0);
    expect(iamMock.commandCalls(DeletePolicyCommand)).toHaveLength(0);
  }, 15_000);
});
