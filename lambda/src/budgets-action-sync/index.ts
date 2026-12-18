import {
  BudgetsClient,
  CreateBudgetActionCommand,
  CreateBudgetCommand,
  DeleteBudgetActionCommand,
  DeleteBudgetCommand,
  DescribeBudgetActionsForBudgetCommand,
  DescribeBudgetCommand,
  UpdateBudgetActionCommand,
  UpdateBudgetCommand,
} from '@aws-sdk/client-budgets';
import {
  CreatePolicyCommand,
  CreatePolicyVersionCommand,
  DeletePolicyVersionCommand,
  GetPolicyCommand,
  GetPolicyVersionCommand,
  IAMClient,
  ListPolicyVersionsCommand,
} from '@aws-sdk/client-iam';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBStreamEvent, DynamoDBRecord } from 'aws-lambda';
import { ddb } from '../shared/ddb.js';
import { buildDenyPolicy, principalToAttachTarget } from '../shared/policies.js';
import type { Window } from '../shared/period.js';
import { logger, metrics, MetricUnit } from '../shared/powertools.js';
import { getConfiguredMemoryMb, recordSelfCost } from '../shared/self-cost.js';
import {
  Threshold,
  blockThreshold,
  resolveThresholds,
} from '../shared/thresholds.js';
import { isDefaultsRow } from '../shared/defaults.js';
import { curBudgetName, curDenyPolicyName } from './naming.js';

/**
 * budgets-action-sync — DDB stream consumer for the `Budgets` table.
 *
 * Mirrors every operator-managed budget row to a matching native AWS
 * `Budget` + `BudgetAction` (type IAM) so AWS Budgets fires its own
 * enforcement on the CUR cadence (~24h trailing). This is the secondary
 * channel: the real-time DDB-stream-driven enforcement Lambda
 * (`enforcement/`) remains primary and uses a *different* policy
 * namespace (`bbg-deny-`) — this Lambda creates `bbg-deny-cur-` policies
 * so the two channels never race for the same IAM policy.
 */

const STAGE_PREFIX = process.env.STAGE_PREFIX!;
const INFERENCE_PROFILES_TABLE = process.env.INFERENCE_PROFILES_TABLE!;
const BUDGETS_ACTION_ROLE_ARN = process.env.BUDGETS_ACTION_ROLE_ARN!;
const ACCOUNT_ID = process.env.AWS_ACCOUNT_ID!;
/** SES-verified or noreply email for the Budgets-Action subscriber list.
 *  Required by AWS Budgets — the action notifies subscribers when it fires. */
const NOTIFY_EMAIL = process.env.NOTIFY_EMAIL ?? '';

const budgets = new BudgetsClient({});
const iam = new IAMClient({});

interface BudgetRow {
  principal: string;
  target: string;
  limitUsd: number;
  action: 'deny' | 'alert';
  thresholds?: Threshold[];
  unlimited?: boolean;
  enabled: boolean;
  condition?: { tagKey?: string; tagValue?: string };
  window?: Window;
}

/**
 * Only monthly rows are mirrored. AWS Budgets data is "updated up to three
 * times a day. Updates typically occur 8–12 hours after the previous update"
 * (docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html),
 * which is longer than a 5h window and most of a day, and the CUR deny is
 * named and released per month, so a daily, weekly or 5h breach would deny
 * until the month ends. The guard's own meter enforces those windows.
 */
const isMonthly = (row: BudgetRow): boolean => (row.window ?? 'monthly') === 'monthly';

// IAM keeps at most five versions of a customer managed policy.
const MAX_POLICY_VERSIONS = 5;

const decodePolicyDocument = (doc: string): string => {
  try {
    return decodeURIComponent(doc);
  } catch {
    return doc;
  }
};

const sameDocument = (stored: string | undefined, desired: string): boolean => {
  if (!stored) return false;
  try {
    return JSON.stringify(JSON.parse(decodePolicyDocument(stored))) === desired;
  } catch {
    return false;
  }
};

const profilesForModel = async (target: string): Promise<string[]> => {
  if (!target.startsWith('model#') || target === 'model#*') return [];
  const modelId = target.slice('model#'.length);
  const r = await ddb
    .send(
      new QueryCommand({
        TableName: INFERENCE_PROFILES_TABLE,
        IndexName: 'byModel',
        KeyConditionExpression: 'modelId = :m',
        ExpressionAttributeValues: { ':m': modelId },
      }),
    )
    .catch(() => undefined);
  if (!r?.Items) return [];
  return r.Items.map((it) => it.profileArn as string).filter(Boolean);
};

/**
 * Idempotent CreatePolicy. When the policy already exists (every sync after
 * the first one of a month), its default version is compared with the
 * document built from the row now, and a new default version is written
 * when they differ, so a condition change reaches the deny AWS Budgets
 * attaches (a new inference profile only at the row's next edit: the
 * profile refresher writes no Budgets row). The oldest non-default version
 * is deleted first when IAM's five-version limit is reached.
 */
const ensureDenyPolicy = async (
  policyName: string,
  document: object,
): Promise<string> => {
  const expectedArn = `arn:aws:iam::${ACCOUNT_ID}:policy/${policyName}`;
  const desired = JSON.stringify(document);
  try {
    await iam.send(
      new CreatePolicyCommand({
        PolicyName: policyName,
        PolicyDocument: desired,
        Description:
          'BBG generated deny policy — attached by AWS Budgets when the CUR-driven budget threshold is breached. Parallel to the real-time bbg-deny-* path; uses bbg-deny-cur- prefix to avoid namespace collisions.',
      }),
    );
    return expectedArn;
  } catch (err) {
    if ((err as { name?: string }).name !== 'EntityAlreadyExistsException') throw err;
  }
  const r = await iam.send(new GetPolicyCommand({ PolicyArn: expectedArn }));
  const arn = r.Policy?.Arn ?? expectedArn;
  const defaultId = r.Policy?.DefaultVersionId;
  if (defaultId) {
    const v = await iam.send(
      new GetPolicyVersionCommand({ PolicyArn: arn, VersionId: defaultId }),
    );
    if (sameDocument(v.PolicyVersion?.Document, desired)) return arn;
  }
  const versions = (await iam.send(new ListPolicyVersionsCommand({ PolicyArn: arn }))).Versions ?? [];
  if (versions.length >= MAX_POLICY_VERSIONS) {
    const oldest = versions
      .filter((x) => !x.IsDefaultVersion && x.VersionId)
      .sort((a, b) => (a.CreateDate?.getTime() ?? 0) - (b.CreateDate?.getTime() ?? 0))[0];
    if (oldest?.VersionId) {
      await iam.send(new DeletePolicyVersionCommand({ PolicyArn: arn, VersionId: oldest.VersionId }));
    }
  }
  await iam.send(
    new CreatePolicyVersionCommand({ PolicyArn: arn, PolicyDocument: desired, SetAsDefault: true }),
  );
  return arn;
};

/**
 * Builds the Budgets `CostFilters` map for one (principal, target) pair.
 * The tag value is the bare IAM ARN, without the Budgets table's
 * `principal#` key prefix. `LinkedAccount` keeps the filter scoped to this
 * account when the export aggregates an Organization.
 *
 * shortcut: this filter still matches no billed spend. AWS's IAM-principal
 * cost-allocation tags are `iamPrincipal/<IAM tag key>`, copied from the
 * principal's own IAM tags (docs.aws.amazon.com/awsaccountbilling/latest/
 * aboutv2/iam-principal-cost-allocation.html); no tag holds the principal
 * ARN. That is why app-stage keeps this channel off. The redesign
 * tags each principal and filters on that tag.
 */
const costFiltersFor = (principal: string): Record<string, string[]> => ({
  TagKeyValue: [`user:iamPrincipal$${principal.replace(/^principal#(agent-role#)?/, '')}`],
  LinkedAccount: [ACCOUNT_ID],
  Service: [
    'Amazon Bedrock',
    'AmazonBedrockFoundationModels',
    'AmazonBedrockService',
  ],
});

const upsertBudget = async (row: BudgetRow): Promise<void> => {
  const budgetName = curBudgetName(row.principal, row.target);
  const desired = {
    BudgetName: budgetName,
    BudgetLimit: { Amount: String(row.limitUsd), Unit: 'USD' },
    BudgetType: 'COST' as const,
    TimeUnit: 'MONTHLY' as const,
    CostFilters: costFiltersFor(row.principal),
    CostTypes: {
      IncludeCredit: false,
      IncludeDiscount: true,
      IncludeOtherSubscription: true,
      IncludeRecurring: true,
      IncludeRefund: false,
      IncludeSubscription: true,
      IncludeSupport: false,
      IncludeTax: false,
      IncludeUpfront: true,
      UseAmortized: false,
      UseBlended: false,
    },
  };

  let exists = false;
  try {
    await budgets.send(
      new DescribeBudgetCommand({ AccountId: ACCOUNT_ID, BudgetName: budgetName }),
    );
    exists = true;
  } catch (err) {
    if ((err as { name?: string }).name !== 'NotFoundException') throw err;
  }

  if (exists) {
    await budgets.send(
      new UpdateBudgetCommand({ AccountId: ACCOUNT_ID, NewBudget: desired }),
    );
  } else {
    await budgets.send(
      new CreateBudgetCommand({ AccountId: ACCOUNT_ID, Budget: desired }),
    );
  }
};

/**
 * The IAM user or role a Budgets Action can attach the deny to: a bare
 * name (IAM Attach*Policy refuses a path), in this account only. Null for
 * federated, SSO-user and source-identity keys, which the real-time
 * channel gates by the policy's Condition block instead.
 */
const budgetsActionTarget = (principal: string): { Users: string[] } | { Roles: string[] } | null => {
  const inner = principal.replace(/^principal#(agent-role#)?/, '');
  if (!inner.startsWith(`arn:aws:iam::${ACCOUNT_ID}:`)) return null;
  const t = principalToAttachTarget(principal);
  if (!t) return null;
  return t.attachKind === 'user' ? { Users: [t.name] } : { Roles: [t.name] };
};

const deleteBudgetActions = async (
  budgetName: string,
  actionIds: (string | undefined)[],
): Promise<void> => {
  for (const ActionId of actionIds) {
    if (!ActionId) continue;
    await budgets
      .send(new DeleteBudgetActionCommand({ AccountId: ACCOUNT_ID, BudgetName: budgetName, ActionId }))
      .catch((err) => {
        if ((err as { name?: string }).name !== 'NotFoundException') throw err;
      });
  }
};

const upsertBudgetAction = async (row: BudgetRow): Promise<void> => {
  const budgetName = curBudgetName(row.principal, row.target);
  // Every action on this budget is ours: the budget is named for this row
  // (`bbg-<hash>-...`, naming.ts) and this Lambda is its only writer. They
  // are matched by type, not by policy ARN, because the ARN changes each
  // month (`bbg-deny-cur-<hash>-<period>`): a later month's sync updates the
  // action instead of adding a second one beside it.
  const existing = (
    await budgets.send(
      new DescribeBudgetActionsForBudgetCommand({
        AccountId: ACCOUNT_ID,
        BudgetName: budgetName,
      }),
    )
  ).Actions ?? [];
  const ours = existing.filter((a) => (a.ActionType ?? 'APPLY_IAM_POLICY') === 'APPLY_IAM_POLICY');

  const blockTh = blockThreshold(resolveThresholds(row));
  const attachTarget = budgetsActionTarget(row.principal);
  if (!blockTh || !attachTarget) {
    // No deny to mirror: an alert-only budget (no `block` threshold), or a
    // principal AWS Budgets cannot attach a policy to. The Budget is kept
    // (it has no notifications today; see parallel-enforcement.md). Remove
    // any action an earlier sync made (the budget was deny before), and
    // create no bbg-deny-cur-* policy that no action would reference.
    if (!attachTarget) {
      logger.info('Principal not directly attachable; skipping Budget Action', {
        principal: row.principal,
      });
    }
    await deleteBudgetActions(budgetName, ours.map((a) => a.ActionId));
    return;
  }

  const profiles = await profilesForModel(row.target);
  const policyDoc = buildDenyPolicy({
    target: row.target,
    associatedProfileArns: profiles,
    sessionTagKey: row.condition?.tagKey,
    sessionTagValue: row.condition?.tagValue,
  });
  const policyName = curDenyPolicyName(row.principal, row.target);
  const policyArn = await ensureDenyPolicy(policyName, policyDoc);

  const subscribers = NOTIFY_EMAIL
    ? [{ SubscriptionType: 'EMAIL' as const, Address: NOTIFY_EMAIL }]
    : [];
  if (subscribers.length === 0) {
    logger.warn(
      'NOTIFY_EMAIL not configured — Budget Action will be created without subscribers, which AWS Budgets rejects. Set bbg:notifySenderAddress in operator-config.',
      { budgetName },
    );
  }

  // Keep one action; extras (from the duplicate-per-month bug in v1.9.0 and
  // earlier) are deleted so AWS Budgets runs one deny, not several.
  const [match, ...extras] = ours;
  await deleteBudgetActions(budgetName, extras.map((a) => a.ActionId));

  const definition = {
    IamActionDefinition: {
      PolicyArn: policyArn,
      ...attachTarget,
    },
  };

  const common = {
    AccountId: ACCOUNT_ID,
    BudgetName: budgetName,
    NotificationType: 'ACTUAL' as const,
    ActionType: 'APPLY_IAM_POLICY' as const,
    ActionThreshold: { ActionThresholdValue: blockTh.at, ActionThresholdType: 'PERCENTAGE' as const },
    ApprovalModel: 'AUTOMATIC' as const,
    ExecutionRoleArn: BUDGETS_ACTION_ROLE_ARN,
    Definition: definition,
    Subscribers: subscribers,
  };

  if (match?.ActionId) {
    await budgets.send(
      new UpdateBudgetActionCommand({
        AccountId: ACCOUNT_ID,
        BudgetName: budgetName,
        ActionId: match.ActionId,
        NotificationType: common.NotificationType,
        ActionThreshold: common.ActionThreshold,
        ApprovalModel: common.ApprovalModel,
        ExecutionRoleArn: common.ExecutionRoleArn,
        Definition: common.Definition,
        Subscribers: common.Subscribers,
      }),
    );
  } else {
    await budgets.send(new CreateBudgetActionCommand(common));
  }
};

const removeBudget = async (row: BudgetRow): Promise<void> => {
  const budgetName = curBudgetName(row.principal, row.target);
  // Delete every action attached to the budget first; Budgets rejects
  // DeleteBudget while actions still exist.
  try {
    const r = await budgets.send(
      new DescribeBudgetActionsForBudgetCommand({
        AccountId: ACCOUNT_ID,
        BudgetName: budgetName,
      }),
    );
    for (const a of r.Actions ?? []) {
      if (!a.ActionId) continue;
      await budgets
        .send(
          new DeleteBudgetActionCommand({
            AccountId: ACCOUNT_ID,
            BudgetName: budgetName,
            ActionId: a.ActionId,
          }),
        )
        .catch((err) => {
          if ((err as { name?: string }).name !== 'NotFoundException') throw err;
        });
    }
  } catch (err) {
    if ((err as { name?: string }).name !== 'NotFoundException') throw err;
  }
  await budgets
    .send(new DeleteBudgetCommand({ AccountId: ACCOUNT_ID, BudgetName: budgetName }))
    .catch((err) => {
      if ((err as { name?: string }).name !== 'NotFoundException') throw err;
    });
  // Note: we intentionally do NOT delete the bbg-deny-cur-* IAM policy
  // here. period-rollover handles that at the month boundary so any
  // partially-attached policy is detached + deleted in one place.
};

const handleRecord = async (record: DynamoDBRecord): Promise<void> => {
  if (record.eventName === 'REMOVE') {
    const old = record.dynamodb?.OldImage;
    if (!old) return;
    const row = unmarshall(old as Record<string, never>) as BudgetRow;
    if (isDefaultsRow(row)) return;
    await removeBudget(row);
    return;
  }

  // INSERT / MODIFY: read NewImage and upsert.
  const next = record.dynamodb?.NewImage;
  if (!next) return;
  const row = unmarshall(next as Record<string, never>) as BudgetRow;

  // The defaults sentinel row is config-only; it must never be
  // mirrored to AWS Budgets.
  if (isDefaultsRow(row)) return;

  // Unlimited budgets explicitly opt out of the parallel CUR-based
  // enforcement channel — same as the real-time channel.
  if (row.unlimited) {
    await removeBudget(row);
    return;
  }

  if (!row.enabled) {
    // A disabled budget should not enforce — remove any prior Budget +
    // Action so AWS Budgets doesn't fire on stale data.
    await removeBudget(row);
    return;
  }

  if (!isMonthly(row)) {
    // Daily, weekly and 5h rows are not mirrored (see isMonthly). A row
    // that was monthly before keeps a mirror under its own guard-made
    // name; remove it. Only that one name is touched, never any other
    // budget in the account.
    logger.info('Non-monthly budget row; not mirrored to AWS Budgets', {
      principal: row.principal,
      target: row.target,
      window: row.window,
    });
    await removeBudget(row);
    return;
  }

  await upsertBudget(row);
  await upsertBudgetAction(row);
};

export const handler = async (
  event: DynamoDBStreamEvent,
): Promise<{ processed: number; failures: number }> => {
  const startedAt = Date.now();
  let processed = 0;
  let failures = 0;
  for (const record of event.Records) {
    try {
      await handleRecord(record);
      processed++;
    } catch (err) {
      failures++;
      logger.error('budgets-action-sync record failed', {
        eventName: record.eventName,
        err: (err as Error).message,
      });
      metrics.addMetric('BudgetsActionSyncFailures', MetricUnit.Count, 1);
    }
  }

  recordSelfCost(
    'budgets-action-sync',
    Date.now() - startedAt,
    getConfiguredMemoryMb(),
    {
      // One IAM-profile lookup per record at most; no DDB writes (the
      // Budget objects live in the AWS Budgets service, not in DDB).
      ddbReads: event.Records.length,
      ddbWrites: 0,
    },
  );
  metrics.publishStoredMetrics();
  // Suppress unused warning on STAGE_PREFIX (kept for future structured
  // logging dimensions).
  void STAGE_PREFIX;
  // A resolved invocation checkpoints the shard past every record in the
  // batch, so a failed record must fail the invocation: the event source
  // then retries (bisecting the batch) and finally sends the record to the
  // on-failure queue. Every step above is idempotent, so the records that
  // did succeed are safe to process again.
  if (failures > 0) {
    throw new Error(`budgets-action-sync: ${failures} of ${event.Records.length} records failed`);
  }
  return { processed, failures };
};
