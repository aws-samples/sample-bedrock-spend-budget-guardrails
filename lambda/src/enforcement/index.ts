import {
  AttachRolePolicyCommand,
  AttachUserPolicyCommand,
  CreatePolicyCommand,
  DeletePolicyCommand,
  GetPolicyCommand,
} from '@aws-sdk/client-iam';
import { BatchGetCommand, GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { BatchGetCommandOutput } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBStreamEvent } from 'aws-lambda';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import { ddb } from '../shared/ddb.js';
import { accountFromPrincipal, iamForAccount } from '../shared/iam-cross-account.js';
import { randomUUID } from 'node:crypto';
import {
  buildDenyPolicy,
  denyPolicyName,
  principalToAttachTarget,
  stampedBudgetTarget,
} from '../shared/policies.js';
import { logger, metrics, MetricUnit } from '../shared/powertools.js';
import {
  DEFAULT_RATE_WINDOW_SECONDS,
  bucketKeysForWindow,
  hasRateLimits,
  type EnforcementReason,
  type RateLimitFields,
  type RateWindowSeconds,
} from '../shared/rate-limits.js';
import { getConfiguredMemoryMb, recordSelfCost } from '../shared/self-cost.js';
import { recordActivity } from '../shared/activity.js';
import { isClosedPeriod } from '../shared/period.js';
import {
  Threshold,
  blockThreshold,
  resolveThresholds,
} from '../shared/thresholds.js';

const BUDGETS_TABLE = process.env.BUDGETS_TABLE!;
const RUNNING_SPEND_TABLE = process.env.RUNNING_SPEND_TABLE!;
const INFERENCE_PROFILES_TABLE = process.env.INFERENCE_PROFILES_TABLE!;
const RATE_COUNTERS_TABLE = process.env.RATE_COUNTERS_TABLE;

/**
 * ENF-2 kill-switch. When `ENFORCEMENT_PAUSED=true`, the Lambda skips
 * attaching NEW deny policies (logs + emits an `EnforcementPaused`
 * metric and no-ops). Already-attached denies are untouched; period-
 * rollover still detaches them. Read per-invocation so a redeploy that
 * flips the flag takes effect immediately (env is re-read on cold start;
 * this function evaluates the current value each call).
 */
const enforcementPaused = (): boolean => process.env.ENFORCEMENT_PAUSED === 'true';


interface BudgetRow {
  principal: string;
  target: string;
  limitUsd: number;
  action: 'deny' | 'alert';
  thresholds?: Threshold[];
  unlimited?: boolean;
  enabled: boolean;
  condition?: { tagKey?: string; tagValue?: string };
  /** BBG-RATELIMITS — request rate limit per `rateWindowSeconds`. */
  rpm?: number;
  /** BBG-RATELIMITS — token rate limit per `rateWindowSeconds`. */
  tpm?: number;
  /** BBG-RATELIMITS — sliding window length (60, 300, or 900 seconds). */
  rateWindowSeconds?: RateWindowSeconds;
  /** `manifest` for rows written by POST /admin/budgets:apply, `default` for materialized defaults. */
  source?: string;
}

interface SpendRow {
  principal: string;
  sk: string;
  spendUsd: number;
  period: string;
  target: string;
  enforcementPolicyArn?: string;
  /** The stamped deny once enforcement attached it (cleared by the next stamp write). */
  enforcementAttachedArn?: string;
  /** Set once per row when an alert budget's rpm/tpm limit is reached; notify emails it. */
  rateAlertReason?: 'rpm' | 'tpm';
  /** Identity-lens rows (G1): when set, this row is the per-identity view
   *  of a role's spend. Enforcement attaches the deny to `issuerPrincipal`
   *  (the role) scoped to just this identity via aws:userid / aws:SourceIdentity.
   *  See docs/identity-coverage.md. */
  identityLens?: 'sso-user' | 'source-identity';
  issuerPrincipal?: string;
}

/** Wait before re-reading a stamp whose policy is gone: a release in flight clears it within this. */
const STALE_STAMP_RECHECK_MS = 1000;

/** `<attach principal>|<policy ARN>` re-attached in this invocation (reattachStampedDeny). */
const reattachedThisInvocation = new Set<string>();

const fetchBudget = async (principal: string, target: string): Promise<BudgetRow | undefined> => {
  const r = await ddb.send(
    new GetCommand({ TableName: BUDGETS_TABLE, Key: { principal, target } }),
  );
  return r.Item as BudgetRow | undefined;
};

/**
 * The principal's spend for the row's period summed over every target of
 * one dimension: what a `<dimension>#*` budget limits. The meter books each
 * target on its own row (`period#<p>#target#<dimension>#<id>`), so the
 * wildcard budget is compared with the sum of those rows, not with the row
 * that changed. Every page is read (strongly consistent). If the read fails
 * the row's own spend, a lower bound of the sum, is used.
 */
const dimensionSpend = async (row: SpendRow, dimension: string): Promise<number> => {
  try {
    let total = 0;
    let cursor: Record<string, unknown> | undefined;
    do {
      const page = await ddb.send(
        new QueryCommand({
          TableName: RUNNING_SPEND_TABLE,
          KeyConditionExpression: 'principal = :p AND begins_with(sk, :s)',
          ExpressionAttributeValues: {
            ':p': row.principal,
            ':s': `period#${row.period}#target#${dimension}#`,
          },
          ProjectionExpression: 'spendUsd',
          ConsistentRead: true,
          ExclusiveStartKey: cursor,
        }),
      );
      for (const it of page?.Items ?? []) {
        if (typeof it.spendUsd === 'number') total += it.spendUsd;
      }
      cursor = page?.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (cursor);
    return Math.max(total, row.spendUsd);
  } catch (err) {
    metrics.addMetric('WildcardSpendReadFailed', MetricUnit.Count, 1);
    logger.warn('Wildcard spend read failed — comparing the row spend only', {
      principal: row.principal,
      period: row.period,
      err: (err as Error).message,
    });
    return row.spendUsd;
  }
};

const profilesForModel = async (target: string): Promise<string[]> => {
  if (!target.startsWith('model#') || target === 'model#*') return [];
  const modelId = target.slice('model#'.length);
  const r = await ddb.send(
    new QueryCommand({
      TableName: INFERENCE_PROFILES_TABLE,
      IndexName: 'byModel',
      KeyConditionExpression: 'modelId = :m',
      ExpressionAttributeValues: { ':m': modelId },
    }),
  ).catch(() => undefined);
  if (!r?.Items) return [];
  return r.Items.map((it) => it.profileArn as string).filter(Boolean);
};

const ensurePolicy = async (
  accountId: string,
  policyName: string,
  document: object,
): Promise<{ arn: string; created: boolean }> => {
  const expectedArn = `arn:aws:iam::${accountId}:policy/${policyName}`;
  const client = await iamForAccount(accountId);
  try {
    await client.send(
      new CreatePolicyCommand({
        PolicyName: policyName,
        PolicyDocument: JSON.stringify(document),
        Description: 'BBG generated deny policy — auto-attached when a Bedrock budget is breached.',
      }),
    );
    return { arn: expectedArn, created: true };
  } catch (err) {
    if ((err as { name?: string }).name === 'EntityAlreadyExistsException') {
      const r = await client.send(new GetPolicyCommand({ PolicyArn: expectedArn }));
      return { arn: r.Policy?.Arn ?? expectedArn, created: false };
    }
    throw err;
  }
};

const POLICY_GONE_CONFIRM_DELAYS_MS = [1000, 2000];

/**
 * Delete a deny policy this invocation created but leaves unstamped. The
 * rollover finds policies only through spend-row stamps, so an unstamped one
 * would stay in IAM for good. Callers pass only a policy this invocation
 * created: one that already existed may be another spend row's stamped deny
 * (every row a wildcard budget covers shares one policy name). IAM refuses
 * to delete an attached policy. IAM can also report a policy created a
 * moment ago as missing, so a NoSuchEntity is believed only once GetPolicy
 * still reports it after each wait in `POLICY_GONE_CONFIRM_DELAYS_MS` (the
 * same 1 s + 2 s the rollover's `listPolicyEntitiesIfExists` uses). Returns
 * true only when the policy is known to be gone.
 * shortcut: an invocation that dies between CreatePolicy and the stamp still
 * leaves its policy (the retry stops at the closed-period check before
 * ensurePolicy). The confirm waits add up to 3 s per such record, so a
 * batch of many boundary breaches under IAM lag can reach the 30 s timeout
 * and hit that case. A rollover sweep of unstamped `bbg-deny-*-<period>`
 * policies would close both if they show up.
 */
const discardPolicy = async (accountId: string, policyArn: string): Promise<boolean> => {
  try {
    const client = await iamForAccount(accountId);
    const deletePolicy = () => client.send(new DeletePolicyCommand({ PolicyArn: policyArn }));
    const isNoSuchEntity = (err: unknown) =>
      (err as { name?: string }).name === 'NoSuchEntityException';
    try {
      await deletePolicy();
      return true;
    } catch (err) {
      if (!isNoSuchEntity(err)) throw err;
    }
    for (const ms of POLICY_GONE_CONFIRM_DELAYS_MS) {
      await sleep(ms);
      try {
        await client.send(new GetPolicyCommand({ PolicyArn: policyArn }));
      } catch (err) {
        if (isNoSuchEntity(err)) continue;
        throw err;
      }
      // It exists after all: the first NoSuchEntity was IAM lag.
      await deletePolicy().catch((err: unknown) => {
        if (!isNoSuchEntity(err)) throw err;
      });
      return true;
    }
    return true;
  } catch (err) {
    logger.warn('Failed to delete unstamped deny policy', {
      policyArn,
      err: (err as Error).message,
    });
    metrics.addMetric('EnforcementPolicyDiscardFailed', MetricUnit.Count, 1);
    return false;
  }
};

const attachPolicyOnce = async (
  accountId: string,
  principal: string,
  policyArn: string,
): Promise<void> => {
  const target = principalToAttachTarget(principal);
  if (!target) {
    logger.info('Principal not directly attachable; relying on policy Condition only', { principal });
    return;
  }
  const client = await iamForAccount(accountId);
  if (target.attachKind === 'user') {
    await client.send(new AttachUserPolicyCommand({ UserName: target.name, PolicyArn: policyArn }));
  } else {
    await client.send(new AttachRolePolicyCommand({ RoleName: target.name, PolicyArn: policyArn }));
  }
};

/** Truncate principal ARN for use as a metric dimension (CloudWatch dimension
 * values are limited to 256 chars; we cap at 200 to leave headroom and keep
 * cardinality predictable on long agent-role ARNs). */
const truncatePrincipalForDimension = (principal: string): string =>
  principal.length > 200 ? principal.slice(0, 200) : principal;

/** Extract the email from an sso-user lens principal key
 *  (`principal#sso-user#alice@example.com` → `alice@example.com`). */
const emailFromLensPrincipal = (principal: string): string =>
  principal.replace(/^principal#sso-user#/, '');

/** Extract the value from a source-identity lens principal key
 *  (`principal#sourceIdentity#svc-abc` → `svc-abc`). */
const valueFromLensPrincipal = (principal: string): string =>
  principal.replace(/^principal#sourceIdentity#/, '');

/** Retry parameters for the IAM attach call. The handler catches a failed
 * record and moves on, so the stream redelivers a record only when the whole
 * invocation fails (a timeout); a throttled attach must be retried
 * in-process. Three attempts at 100ms / 400ms / 1600ms (with ±50% jitter)
 * gives us ~2s of cover against transient IAM throttles without holding up
 * the stream consumer for too long. */
const ATTACH_RETRY_BASE_DELAYS_MS = [100, 400, 1600];

/** EnforcementAttachStuck: the spend row may be stamped while the principal is
 * NOT blocked until the row's next metered update attaches the deny again
 * (reattachStampedDeny), and a blocked principal may make no such update.
 * Dual-emit: one with the principal
 * dimension (via singleMetric() so it doesn't leak onto other metrics in
 * this invocation) for drill-down, plus a rollup on the default dimension
 * set so the bbg-enforcement-attach-stuck alarm — which is a single-stream
 * metric alarm — can fire on ANY failure across the principal population.
 * CloudWatch metric alarms reject SEARCH expressions so the rollup-emit
 * pattern is the only way to alarm across a high-cardinality dimension. */
const emitAttachStuck = (principal: string): void => {
  const stuckMetric = metrics.singleMetric();
  stuckMetric.addDimension('principal', truncatePrincipalForDimension(principal));
  stuckMetric.addMetric('EnforcementAttachStuck', MetricUnit.Count, 1);
  metrics.addMetric('EnforcementAttachStuck', MetricUnit.Count, 1);
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const jitter = (baseMs: number): number => {
  // ±50% jitter around the base delay.
  const factor = 0.5 + Math.random();
  return Math.round(baseMs * factor);
};

/** Returns false, without attaching, once `period` has closed: a retry
 * that sleeps past the boundary must not attach a deny for the period the
 * rollover is releasing. */
const attachPolicyWithRetry = async (
  accountId: string,
  principal: string,
  policyArn: string,
  spendArn: string,
  period: string,
): Promise<boolean> => {
  let lastErr: unknown;
  for (let attempt = 0; attempt < ATTACH_RETRY_BASE_DELAYS_MS.length; attempt++) {
    if (isClosedPeriod(period)) return false;
    try {
      await attachPolicyOnce(accountId, principal, policyArn);
      return true;
    } catch (err) {
      lastErr = err;
      const delay = jitter(ATTACH_RETRY_BASE_DELAYS_MS[attempt]);
      logger.warn('Attach attempt failed; will retry', {
        attempt: attempt + 1,
        maxAttempts: ATTACH_RETRY_BASE_DELAYS_MS.length,
        nextDelayMs: delay,
        spendArn,
        policyArn,
        err: (err as Error).message,
      });
      if (attempt < ATTACH_RETRY_BASE_DELAYS_MS.length - 1) {
        await sleep(delay);
      }
    }
  }

  // All retries exhausted: the spend row already has enforcementPolicyArn
  // stamped (set-once guard), so the caller is in a "stamped but not attached"
  // state and operator action is required.
  emitAttachStuck(principal);
  logger.error('Enforcement attach failed after retries — spend row is stamped but principal is NOT blocked. Operator must manually attach the deny policy. See docs/runbooks/alarms/enforcement-attach-stuck.md', {
    spendArn,
    policyArn,
    principal,
    attempts: ATTACH_RETRY_BASE_DELAYS_MS.length,
    err: (lastErr as Error)?.message,
  });
  throw lastErr;
};

const stampEnforcementOnSpend = async (
  row: SpendRow,
  policyArn: string,
  reason: EnforcementReason = 'usd',
  metric?: { value: number; limit: number; windowSeconds?: number },
  stampId?: string,
): Promise<boolean> => {
  try {
    const exprValues: Record<string, unknown> = { ':a': policyArn, ':r': reason };
    let updateExpr = 'SET enforcementPolicyArn = :a, enforcementReason = :r';
    if (stampId) {
      // Tells this invocation's own write apart from an older stamp of the
      // same (deterministic) policy ARN when the write is reported refused.
      updateExpr += ', enforcementStampId = :sid';
      exprValues[':sid'] = stampId;
    }
    if (metric) {
      updateExpr += ', enforcementMetric = :m';
      exprValues[':m'] = metric;
    }
    await ddb.send(
      new UpdateCommand({
        TableName: RUNNING_SPEND_TABLE,
        Key: { principal: row.principal, sk: row.sk },
        // A marker from an earlier stamp of the same ARN must not say this
        // new stamp's deny is attached.
        UpdateExpression: `${updateExpr} REMOVE enforcementAttachedArn`,
        ConditionExpression: 'attribute_not_exists(enforcementPolicyArn)',
        ExpressionAttributeValues: exprValues,
      }),
    );
    return true;
  } catch (err) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
};

/** Undo our own stamp (never one another writer set since). */
const unstampEnforcementOnSpend = async (row: SpendRow, policyArn: string): Promise<void> => {
  await ddb
    .send(
      new UpdateCommand({
        TableName: RUNNING_SPEND_TABLE,
        Key: { principal: row.principal, sk: row.sk },
        UpdateExpression: 'REMOVE enforcementPolicyArn, enforcementReason, enforcementMetric, enforcementStampId, enforcementAttachedArn',
        ConditionExpression: 'enforcementPolicyArn = :a',
        ExpressionAttributeValues: { ':a': policyArn },
      }),
    )
    .catch((err) => {
      if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
    });
};

/**
 * Record on the row that its stamped deny is attached, so later metered
 * updates of the row skip the re-attach. Only while the stamp still names
 * the policy. Best effort: without the marker the next update re-attaches
 * (a no-op in IAM).
 */
const markAttached = async (row: SpendRow, policyArn: string): Promise<void> => {
  await ddb
    .send(
      new UpdateCommand({
        TableName: RUNNING_SPEND_TABLE,
        Key: { principal: row.principal, sk: row.sk },
        UpdateExpression: 'SET enforcementAttachedArn = :a',
        ConditionExpression: 'enforcementPolicyArn = :a',
        ExpressionAttributeValues: { ':a': policyArn },
      }),
    )
    .catch((err: unknown) => {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return;
      logger.warn('Could not record the attached deny on the spend row', {
        principal: row.principal,
        sk: row.sk,
        err: (err as Error).message,
      });
    });
};

/** The row's enforcement stamp and its writer's id as stored now (strongly consistent read). */
const readStamp = async (row: SpendRow): Promise<{ arn?: string; stampId?: string }> => {
  const r = await ddb.send(
    new GetCommand({
      TableName: RUNNING_SPEND_TABLE,
      Key: { principal: row.principal, sk: row.sk },
      ConsistentRead: true,
      ProjectionExpression: 'enforcementPolicyArn, enforcementStampId',
    }),
  );
  return {
    arn: r.Item?.enforcementPolicyArn as string | undefined,
    stampId: r.Item?.enforcementStampId as string | undefined,
  };
};

/** The row's enforcement stamp as stored now (strongly consistent read). */
const currentStamp = async (row: SpendRow): Promise<string | undefined> => (await readStamp(row)).arn;

/**
 * Undo a stamp this invocation wrote for a period that has since closed:
 * delete the policy first, and clear the stamp only once the policy is gone.
 * A policy this invocation did not create may be another row's stamped deny,
 * so it is not deleted. If it is kept, or the delete fails (IAM refuses to
 * delete an attached policy), the stamp stays so the rollover can still find
 * and release that deny.
 */
const withdrawEnforcement = async (
  row: SpendRow,
  accountId: string,
  policy: { arn: string; created: boolean },
): Promise<void> => {
  if (policy.created && (await discardPolicy(accountId, policy.arn))) {
    await unstampEnforcementOnSpend(row, policy.arn);
  }
};

const skipClosedPeriod = (row: SpendRow, target: string, policyArn?: string): void => {
  metrics.addMetric('EnforcementSkippedClosedPeriod', MetricUnit.Count, 1);
  logger.info('Breach in a closed period — skipping deny attach', {
    principal: row.principal,
    target,
    period: row.period,
    spendUsd: row.spendUsd,
    ...(policyArn ? { policyArn } : {}),
  });
};

/**
 * Attach the deny a stamped row names again. The stamp is written before the
 * attach, so it does not prove the deny is attached: an invocation can die
 * between the two, and the stream's retry of that batch can fail before its
 * own attach (a throttled GetPolicy, a failed AssumeRole), which the handler
 * logs before the batch is checkpointed. Every later update of the row
 * carries the stamp, so the breach is enforced again here; attaching an
 * attached policy is a no-op. A stamp a release or the rollover cleared after
 * the record was written is left alone, as is a closed or paused period.
 */
const reattachStampedDeny = async (row: SpendRow, target: string): Promise<void> => {
  const policyArn = row.enforcementPolicyArn;
  if (!policyArn || isClosedPeriod(row.period) || enforcementPaused()) return;
  // Enforcement attached this stamp's deny already.
  if (row.enforcementAttachedArn === policyArn) return;
  const attachPrincipal = row.issuerPrincipal ?? row.principal;
  // A stamp from before v2.1.0 on a principal with nothing to attach to
  // (a condition-only session-tag deny) has no deny to repair.
  if (!principalToAttachTarget(attachPrincipal)) return;
  // One IAM call per stamped deny per invocation: a batch often holds
  // several records of one row (in-flight requests after the deny).
  const key = `${attachPrincipal}|${policyArn}`;
  if (reattachedThisInvocation.has(key)) return;
  reattachedThisInvocation.add(key);
  const principalAccount =
    accountFromPrincipal(attachPrincipal) ?? process.env.AWS_ACCOUNT_ID ?? '';
  try {
    if ((await currentStamp(row)) !== policyArn) return;
    try {
      await attachPolicyOnce(principalAccount, attachPrincipal, policyArn);
    } catch (err) {
      // The stamped policy (or the principal) no longer exists: retrying
      // cannot help. A release or rollover that deleted the policy clears
      // the stamp next, so a changed stamp means there is nothing to do.
      if ((err as { name?: string }).name !== 'NoSuchEntityException') throw err;
      // A release clears the stamp moments after deleting the policy.
      await sleep(STALE_STAMP_RECHECK_MS);
      if ((await currentStamp(row)) !== policyArn) return;
      emitAttachStuck(attachPrincipal);
      logger.error('Stamped deny cannot be attached: the policy or the principal no longer exists. The principal is NOT blocked. Release the budget to clear the stamp. See docs/runbooks/alarms/enforcement-attach-stuck.md', {
        spendArn: `${row.principal}|${row.sk}`,
        policyArn,
        principal: attachPrincipal,
        err: (err as Error).message,
      });
      return;
    }
    // Not counted as EnforcementApplied: IAM cannot tell a repair from a
    // no-op re-attach, and this runs on every metered update of a stamped
    // row (in-flight requests after the deny, too).
    logger.info('Stamped deny attached again', { principal: row.principal, target, policyArn });
    await markAttached(row, policyArn);
  } catch (err) {
    metrics.addMetric('EnforcementErrors', MetricUnit.Count, 1);
    logger.error('Failed to re-attach stamped deny policy', { policyArn, err: (err as Error).message });
    throw err;
  }
};

/** BatchGet calls sumRateBuckets makes before giving up on UnprocessedKeys. */
const RATE_READ_ATTEMPTS = 4;

/**
 * BBG-RATELIMITS — read the per-minute rate-counter buckets covering
 * `windowSeconds` and return the summed (requestCount, tokenCount).
 * Buckets that don't exist yet show up as missing keys; missing
 * counts are treated as zero. Returns zeros when RATE_COUNTERS_TABLE
 * isn't set (legacy / non-rate-limited deployments).
 */
const sumRateBuckets = async (
  principal: string,
  windowSeconds: RateWindowSeconds,
  now: Date = new Date(),
): Promise<{ requestCount: number; tokenCount: number }> => {
  if (!RATE_COUNTERS_TABLE) return { requestCount: 0, tokenCount: 0 };
  const buckets = bucketKeysForWindow(windowSeconds, now);
  // BatchGet caps at 100 keys; max we'd ever ask for is 16 (15min
  // window + current). Single batch is fine. A throttled read may serve
  // only part of the keys and hand the rest back as UnprocessedKeys;
  // re-request those, with a short backoff (140 ms in all, so a 25-record
  // batch stays well inside the 30 s timeout), until every bucket has been
  // read. After RATE_READ_ATTEMPTS the read throws, and the caller checks
  // the dollar limit only.
  let keys: Record<string, unknown>[] | undefined = buckets.map((bucket) => ({ principal, bucket }));
  let requestCount = 0;
  let tokenCount = 0;
  for (let attempt = 0; keys && keys.length > 0; attempt++) {
    if (attempt >= RATE_READ_ATTEMPTS) {
      throw new Error(`RateCounters read left ${keys.length} bucket(s) unprocessed`);
    }
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** Math.min(attempt - 1, 4)));
    }
    const r: BatchGetCommandOutput = await ddb.send(
      new BatchGetCommand({
        RequestItems: {
          [RATE_COUNTERS_TABLE]: { Keys: keys },
        },
      }),
    );
    const items = r.Responses?.[RATE_COUNTERS_TABLE] ?? [];
    for (const it of items) {
      if (typeof it.requestCount === 'number') requestCount += it.requestCount;
      if (typeof it.tokenCount === 'number') tokenCount += it.tokenCount;
    }
    keys = r.UnprocessedKeys?.[RATE_COUNTERS_TABLE]?.Keys;
  }
  return { requestCount, tokenCount };
};

/**
 * BBG-RATELIMITS — evaluate the budget's rpm/tpm signal against the
 * sliding-window counters. Returns the reason + metric snapshot when a
 * threshold is breached; undefined when no breach. Caller is
 * responsible for ensuring `budget` actually has rate limits set.
 */
const evaluateRateLimits = async (
  budget: BudgetRow,
): Promise<{
  reason: EnforcementReason;
  metric: { value: number; limit: number; windowSeconds: number };
} | undefined> => {
  const windowSeconds = (budget.rateWindowSeconds ?? DEFAULT_RATE_WINDOW_SECONDS) as RateWindowSeconds;
  const { requestCount, tokenCount } = await sumRateBuckets(budget.principal, windowSeconds);
  if (typeof budget.rpm === 'number' && budget.rpm > 0 && requestCount >= budget.rpm) {
    return {
      reason: 'rpm',
      metric: { value: requestCount, limit: budget.rpm, windowSeconds },
    };
  }
  if (typeof budget.tpm === 'number' && budget.tpm > 0 && tokenCount >= budget.tpm) {
    return {
      reason: 'tpm',
      metric: { value: tokenCount, limit: budget.tpm, windowSeconds },
    };
  }
  return undefined;
};

type RateBreach = NonNullable<Awaited<ReturnType<typeof evaluateRateLimits>>>;

/**
 * An alert budget never denies on a rate breach. A manifest entry with no
 * thresholds is stored as `action: alert` only because the manifest maps
 * "no block step" to alert, not because anyone chose alert, so it keeps
 * the rate deny it had before.
 */
const isAlertForRateLimits = (budget: BudgetRow): boolean =>
  budget.action === 'alert' && !(budget.source === 'manifest' && !budget.thresholds?.length);

/**
 * Record an alert budget's rate breach on the spend row, once per row (rows
 * are per period), so notify sends the alert email. Skipped on a row that is
 * already denied (another budget's deny) or in a closed period. Best effort:
 * the row's next metered write tries again.
 */
const markRateAlert = async (row: SpendRow, breach: RateBreach): Promise<void> => {
  if (row.rateAlertReason || row.enforcementPolicyArn || isClosedPeriod(row.period)) return;
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: RUNNING_SPEND_TABLE,
        Key: { principal: row.principal, sk: row.sk },
        UpdateExpression: 'SET rateAlertReason = :r, rateAlertMetric = :m',
        ConditionExpression: 'attribute_not_exists(rateAlertReason) AND attribute_not_exists(enforcementPolicyArn)',
        ExpressionAttributeValues: { ':r': breach.reason, ':m': breach.metric },
      }),
    );
  } catch (err) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return;
    logger.warn('Could not record the alert-only rate breach on the spend row', {
      principal: row.principal,
      sk: row.sk,
      err: (err as Error).message,
    });
  }
};

const evaluateAndEnforce = async (row: SpendRow): Promise<void> => {
  // Look up both an exact-target budget and the wildcard fallback.
  const targetParts = row.target.split('#');
  const wildcard = `${targetParts[0]}#*`;
  const [exact, wild] = await Promise.all([
    fetchBudget(row.principal, row.target),
    fetchBudget(row.principal, wildcard),
  ]);

  // An alert budget's rate breach, recorded after the loop (see the end).
  let alertBreach: RateBreach | undefined;
  for (const budget of [exact, wild]) {
    if (!budget?.enabled) continue;
    if (budget.unlimited) {
      // Per-budget escape hatch. Meter still records spend
      // for visibility; we just never attach a deny policy.
      metrics.addMetric('UnlimitedBudgetSeen', MetricUnit.Count, 1);
      logger.debug('Unlimited budget — skipping enforcement', {
        principal: row.principal,
        target: budget.target,
      });
      continue;
    }

    // BBG-RATELIMITS — evaluate the rate-limit signal *before* the
    // USD/threshold path. A runaway agent loop trips the rate signal
    // first (within 60s of the first burst) where the USD signal
    // would only fire after the loop has actually accumulated enough
    // dollars to cross the block threshold. Both paths share the same
    // deny primitive — the only difference is the reason field
    // stamped on the spend row.
    let rateBreach: Awaited<ReturnType<typeof evaluateRateLimits>> | undefined;
    if (hasRateLimits(budget as RateLimitFields)) {
      // The rate signal is additive: a failed RateCounters read (e.g. a
      // throttled BatchGet) must not skip the USD check below, or that of
      // the wildcard budget. The stream record is not redelivered.
      rateBreach = await evaluateRateLimits(budget).catch((err: unknown) => {
        metrics.addMetric('RateLimitReadFailed', MetricUnit.Count, 1);
        logger.warn('Rate-limit read failed — evaluating the USD limit only', {
          principal: row.principal,
          target: budget.target,
          err: (err as Error).message,
        });
        return undefined;
      });
    }

    const thresholds = resolveThresholds(budget);
    const blockTh = blockThreshold(thresholds);
    // The wildcard budget limits the principal's spend across every
    // target of the dimension; the exact budget limits this row's.
    const spendUsd = budget === wild ? await dimensionSpend(row, targetParts[0]) : row.spendUsd;

    // A `block` threshold on an alert budget still denies on dollars: once
    // spend has reached it, drop the rate breach so the USD path below
    // denies with reason `usd`.
    if (
      rateBreach &&
      isAlertForRateLimits(budget) &&
      blockTh &&
      budget.limitUsd > 0 &&
      spendUsd >= budget.limitUsd * (blockTh.at / 100)
    ) {
      rateBreach = undefined;
    }
    if (rateBreach && isAlertForRateLimits(budget)) {
      // An alert budget's rpm/tpm breach attaches no deny; notify sends
      // the alert email. A deny budget rate-denies whatever its thresholds.
      metrics.addMetric('AlertOnlyBreaches', MetricUnit.Count, 1);
      logger.info('Alert-only budget breached', {
        principal: row.principal,
        target: budget.target,
        rowTarget: row.target,
        reason: rateBreach.reason,
      });
      alertBreach ??= rateBreach;
      continue;
    }

    if (!rateBreach) {
      // No rate breach: fall through to the existing USD path.
      // A rate-only budget (limitUsd 0 + rpm/tpm, accepted by
      // POST /admin/budgets) has no USD limit to enforce.
      if (budget.limitUsd <= 0 && hasRateLimits(budget as RateLimitFields)) continue;
      if (!blockTh) {
        // Pure alert-only budget (no block threshold). Track the breach for
        // visibility but don't attach a deny policy.
        if (spendUsd >= budget.limitUsd) {
          metrics.addMetric('AlertOnlyBreaches', MetricUnit.Count, 1);
          logger.info('Alert-only budget breached', { principal: row.principal, target: row.target });
        }
        continue;
      }
      const blockAtUsd = budget.limitUsd * (blockTh.at / 100);
      if (spendUsd < blockAtUsd) continue;
    }
    if (row.enforcementPolicyArn) {
      // A row carries one stamp. Repair it only for the budget it belongs
      // to; another budget's breach leaves it alone, as before.
      if (stampedBudgetTarget(row) !== budget.target) continue;
      await reattachStampedDeny(row, budget.target);
      return;
    }

    // Only enforce a period that is still open. Late usage is charged to the
    // period of its own event time, which may have ended already, and the
    // rollover's own stamp clear arrives here as a MODIFY record. The
    // scheduled rollover only releases the period that just ended and never
    // revisits it, and the deny has no time condition, so a deny attached
    // now for a closed period would block the principal with nothing left
    // to release it.
    if (isClosedPeriod(row.period)) {
      skipClosedPeriod(row, budget.target);
      return;
    }

    // ENF-2 kill-switch: an operator has paused enforcement (e.g. a
    // metering bug is over-denying org-wide). We've confirmed a breach
    // that WOULD attach a deny, but skip it — no policy is created or
    // stamped, so enforcement resumes cleanly on the next stream event
    // once the flag is cleared. Emit a metric so the pause is visible on
    // the dashboard and doesn't get silently forgotten.
    if (enforcementPaused()) {
      metrics.addMetric('EnforcementPaused', MetricUnit.Count, 1);
      logger.warn('Enforcement paused (ENF-2 kill-switch) — skipping deny attach', {
        principal: row.principal,
        target: budget.target,
        spendUsd,
        limitUsd: budget.limitUsd,
      });
      return;
    }

    // Resolve WHERE the deny attaches + HOW it's scoped.
    //
    // Identity-lens rows (G1: principal#sso-user#<email> /
    // principal#sourceIdentity#<value>) enforce by attaching the deny to
    // the ISSUER role (`issuerPrincipal`, a real IAM ARN) scoped to just
    // this identity's sessions via aws:userid / aws:SourceIdentity — so
    // other users of the shared role are unaffected. Non-lens rows attach
    // to the row principal (IAM user/role budgets) or carry the existing
    // budget.condition (aws:PrincipalTag) for role-keyed session-tag budgets.
    const attachPrincipal = row.issuerPrincipal ?? row.principal;
    const denyConditions =
      row.identityLens === 'sso-user'
        ? { ssoUserEmail: emailFromLensPrincipal(row.principal) }
        : row.identityLens === 'source-identity'
          ? { sourceIdentity: valueFromLensPrincipal(row.principal) }
          : { sessionTagKey: budget.condition?.tagKey, sessionTagValue: budget.condition?.tagValue };

    // FAIL LOUD instead of stamping an inert policy: if there's no attachable
    // target, an unattached customer-managed policy does nothing — a scoping
    // condition (aws:PrincipalTag / aws:userid / aws:SourceIdentity) only
    // narrows a policy that is attached somewhere. Stamping it would produce
    // a false "Enforced (denied)" state while the principal kept spending.
    // Instead we emit EnforcementUnattachable (dual-emit rollup, like
    // EnforcementAttachStuck) and skip — no policy, no stamp, no
    // EnforcementApplied. The EnforcementUnattachable alarm surfaces it so
    // the operator can re-key the budget (sso-user#/sourceIdentity#/role+condition).
    const hasAttachTarget = principalToAttachTarget(attachPrincipal) !== null;
    if (!hasAttachTarget) {
      const stuck = metrics.singleMetric();
      stuck.addDimension('principal', truncatePrincipalForDimension(row.principal));
      stuck.addMetric('EnforcementUnattachable', MetricUnit.Count, 1);
      metrics.addMetric('EnforcementUnattachable', MetricUnit.Count, 1);
      logger.error(
        'Budget breached but principal is not enforceable — no attach target. Deny NOT applied. Re-key the budget to sso-user#/sourceIdentity#/role+condition, or set it alert-only. See docs/runbooks/alarms/enforcement-unattachable.md',
        { principal: row.principal, target: budget.target, spendUsd },
      );
      await recordActivity({
        principal: row.principal,
        type: 'enforcement.unattachable',
        summary: `Budget breached but not enforceable (no attachable identity) for ${budget.target}`,
        detail: { target: budget.target, spendUsd, limitUsd: budget.limitUsd },
      });
      return;
    }

    // derive the account to place the policy in from the ATTACH
    // principal (the issuer role for lens rows), falling back to the home
    // account. Authorization scope checks use the strict result and fail
    // closed instead.
    const principalAccount =
      accountFromPrincipal(attachPrincipal) ?? process.env.AWS_ACCOUNT_ID ?? '';

    const profiles = await profilesForModel(budget.target);
    const policyDoc = buildDenyPolicy({
      target: budget.target,
      associatedProfileArns: profiles,
      ...denyConditions,
    });
    const policyName = denyPolicyName(row.principal, budget.target, row.period);

    let policy: { arn: string; created: boolean };
    try {
      policy = await ensurePolicy(principalAccount, policyName, policyDoc);
    } catch (err) {
      logger.error('Failed to create/get deny policy', { policyName, err: (err as Error).message });
      metrics.addMetric('EnforcementErrors', MetricUnit.Count, 1);
      throw err;
    }
    const policyArn = policy.arn;

    // BBG-RATELIMITS — record what triggered the deny so the SPA / notify
    // Lambda render the right cause. USD breach is the default reason
    // when no rate breach was detected.
    const reason: EnforcementReason = rateBreach?.reason ?? 'usd';
    const metricSnapshot = rateBreach
      ? rateBreach.metric
      : blockTh
      ? { value: spendUsd, limit: budget.limitUsd }
      : undefined;
    // Check again: the period can close while the policy is created, and the
    // rollover for it may already have queried, so a stamp written now would
    // never be released. A policy this invocation created is deleted instead.
    if (isClosedPeriod(row.period)) {
      if (policy.created) await discardPolicy(principalAccount, policyArn);
      skipClosedPeriod(row, budget.target, policyArn);
      return;
    }
    // `stamped` is true only when THIS invocation wrote the stamp. When the
    // stamp write was refused (the row is already stamped) or failed, read
    // the row: a stamp of this same policy can be one an earlier invocation
    // for this record wrote before it died (the stream retries a timed-out
    // batch with the original, unstamped images), so attach again, since
    // attaching an attached policy is a no-op. A stamp of another policy is
    // another budget's deny.
    let stamped = false;
    let stampErr: unknown;
    const stampId = randomUUID();
    try {
      stamped = await stampEnforcementOnSpend(row, policyArn, reason, metricSnapshot, stampId);
    } catch (err) {
      stampErr = err;
    }
    if (!stamped) {
      let rowArn: string | undefined;
      let rowStampId: string | undefined;
      try {
        ({ arn: rowArn, stampId: rowStampId } = await readStamp(row));
      } catch (readErr) {
        // Neither the write nor the read is known: keep the policy, since an
        // earlier stamp may point at it, and throw. The write may have landed
        // (a refused write can be the SDK's retry of one that committed but
        // lost its response), so the row may be stamped with no deny
        // attached until its next metered update: alarm as for a stuck
        // attach.
        emitAttachStuck(attachPrincipal);
        metrics.addMetric('EnforcementErrors', MetricUnit.Count, 1);
        logger.error('Enforcement stamp write and stamp read both failed — spend row may be stamped but principal is NOT blocked. Operator must check the row and attach the deny policy. See docs/runbooks/alarms/enforcement-attach-stuck.md', {
          spendArn: `${row.principal}|${row.sk}`,
          policyArn,
          principal: attachPrincipal,
          stampErr: (stampErr as Error | undefined)?.message,
          err: (readErr as Error).message,
        });
        throw stampErr ?? readErr;
      }
      if (rowArn === undefined && stampErr !== undefined) {
        // The write did not land and this row does not point at the policy:
        // delete it if this invocation created it, so it does not stay in
        // IAM unstamped (the rollover finds policies only through stamps),
        // then count and throw as above.
        if (policy.created) await discardPolicy(principalAccount, policyArn);
        metrics.addMetric('EnforcementErrors', MetricUnit.Count, 1);
        throw stampErr;
      }
      if (rowArn !== policyArn) return;
      if (rowStampId === stampId) {
        // Our own write landed and its response was lost (the SDK's retry
        // of a committed write is refused): the stamp is ours.
        stamped = true;
      } else if (policy.created) {
        // Another writer's stamp of this same ARN, older than this
        // invocation's CreatePolicy: the policy it recorded has been deleted
        // since, by a release or rollover that clears the stamp next (`=
        // :arn`). Attaching now would leave a deny that no stamp records, so
        // the release stands: delete the policy re-created here instead.
        await discardPolicy(principalAccount, policyArn);
        logger.info('Stamp predates this policy (released meanwhile) — discarded the re-created deny', {
          principal: row.principal,
          sk: row.sk,
          policyArn,
        });
        return;
      }
    }
    // And once more after the stamp landed, for a boundary that passed during
    // the write: take our stamp back and delete the policy, and do not
    // attach. Notify may already have mailed about the stamp. A stamp an
    // earlier invocation wrote may already have its deny attached, so it is
    // left for the rollover, whose second pass a few minutes after the
    // boundary also catches a stamp its first query missed.
    if (isClosedPeriod(row.period)) {
      if (stamped) await withdrawEnforcement(row, principalAccount, policy);
      skipClosedPeriod(row, budget.target, policyArn);
      return;
    }

    const spendArn = `${row.principal}|${row.sk}`;
    try {
      // Attach to the issuer role for lens rows (else the row principal).
      const attached = await attachPolicyWithRetry(
        principalAccount,
        attachPrincipal,
        policyArn,
        spendArn,
        row.period,
      );
      if (!attached) {
        // The period closed between attach attempts: as above.
        if (stamped) await withdrawEnforcement(row, principalAccount, policy);
        skipClosedPeriod(row, budget.target, policyArn);
        return;
      }
      metrics.addMetric('EnforcementApplied', MetricUnit.Count, 1);
      await markAttached(row, policyArn);
      if (rateBreach) {
        // BBG-RATELIMITS — separate metric so dashboards can chart
        // rate-triggered enforcement vs USD-triggered. Same shape as
        // the existing EnforcementApplied so the dashboard widget
        // stack can be a sibling.
        metrics.addMetric('RateLimitEnforcementApplied', MetricUnit.Count, 1);
      }
      logger.warn('Budget breached — deny policy attached', {
        principal: row.principal,
        target: budget.target,
        reason,
        spendUsd,
        limitUsd: budget.limitUsd,
        blockThresholdPct: blockTh?.at,
        rateMetric: rateBreach?.metric,
        policyArn,
      });
      // record the enforcement on BOTH the row principal (the lens
      // identity, when this is a lens row) and — for a lens row — nothing
      // extra; the row principal IS the meaningful subject of the deny.
      await recordActivity({
        principal: row.principal,
        type: 'enforcement.applied',
        summary: `Deny attached for ${budget.target} (${reason}) — spend $${spendUsd.toFixed(2)} ≥ limit $${budget.limitUsd.toFixed(2)}`,
        detail: {
          target: budget.target,
          reason,
          spendUsd,
          limitUsd: budget.limitUsd,
          policyArn,
          attachedTo: attachPrincipal,
        },
      });
    } catch (err) {
      // attachPolicyWithRetry has already emitted EnforcementAttachStuck and
      // logged the structured failure context; we still increment
      // EnforcementErrors so existing dashboards/alarms see the failure.
      metrics.addMetric('EnforcementErrors', MetricUnit.Count, 1);
      logger.error('Failed to attach deny policy', { policyArn, err: (err as Error).message });
      throw err;
    }
    return;
  }
  // Reached only when neither budget took the deny path, so the alert
  // email never goes out beside another budget's deny on this row.
  if (alertBreach) await markRateAlert(row, alertBreach);
};

/**
 * Spend-row attributes written by enforcement's stamp, the two release paths
 * (POST /admin/budget/release, period-rollover) and notify. None of them is
 * usage. Every metering write sets `lastUpdated` (and adds spend), so a
 * stream record that changes only these attributes carries no new usage.
 */
const BOOKKEEPING_ATTRS = new Set([
  'enforcementPolicyArn',
  'enforcementReason',
  'enforcementMetric',
  'enforcementStampId',
  'enforcementAttachedArn',
  'lastNotifiedThreshold',
  'enforcementNotifiedSeq',
  'enforcementNotifiedTo',
  'rateAlertReason',
  'rateAlertMetric',
  'rateAlertNotified',
]);

/** True when the write changed nothing outside BOOKKEEPING_ATTRS. */
const changesOnlyBookkeeping = (
  oldImage: Record<string, unknown>,
  newImage: Record<string, unknown>,
): boolean => {
  for (const key of new Set([...Object.keys(oldImage), ...Object.keys(newImage)])) {
    if (BOOKKEEPING_ATTRS.has(key)) continue;
    // Raw stream AttributeValues; a mismatch only means "evaluate" (fails closed).
    if (JSON.stringify(oldImage[key]) !== JSON.stringify(newImage[key])) return false;
  }
  return true;
};

export const handler = async (event: DynamoDBStreamEvent): Promise<{ processed: number }> => {
  const startedAt = Date.now();
  let processed = 0;
  // Each record we process consults up to 2 BUDGETS_TABLE rows (exact +
  // wildcard) and may stamp 1 RUNNING_SPEND_TABLE row when a breach
  // triggers enforcement. The IAM CreatePolicy / AttachPolicy calls don't
  // count toward DDB self-cost (they bill against IAM, which is free
  // until you hit large quotas — we'd add an iam-call cost line if it
  // ever became material).
  let ddbReads = 0;
  let ddbWrites = 0;
  reattachedThisInvocation.clear();

  for (const record of event.Records) {
    if (record.eventName !== 'MODIFY' && record.eventName !== 'INSERT') continue;
    const newImage = record.dynamodb?.NewImage;
    if (!newImage) continue;
    try {
      const row = unmarshall(newImage as Record<string, never>) as SpendRow;
      if (typeof row.spendUsd !== 'number') continue;
      const oldImage = record.dynamodb?.OldImage;
      if (oldImage && changesOnlyBookkeeping(oldImage, newImage)) {
        // No new usage: a release, a stamp or a notify write. Re-evaluating
        // it would re-attach a deny that was just lifted; the next metered
        // request on this row is evaluated as usual.
        logger.info('Bookkeeping-only write (release, stamp or notify) — not re-enforcing', {
          principal: row.principal,
          period: row.period,
        });
        continue;
      }
      await evaluateAndEnforce(row);
      ddbReads += 2; // exact + wildcard budget lookup
      processed++;
    } catch (err) {
      logger.error('enforcement record failed', { err: (err as Error).message });
    }
  }

  recordSelfCost('enforcement', Date.now() - startedAt, getConfiguredMemoryMb(), {
    ddbReads,
    ddbWrites,
  });
  metrics.publishStoredMetrics();
  return { processed };
};
