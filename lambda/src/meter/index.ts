import { gunzipSync } from 'node:zlib';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  type TransactWriteCommandInput,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { CloudWatchLogsEvent, Context, EventBridgeEvent } from 'aws-lambda';
import { GetRoleCommand, IAMClient } from '@aws-sdk/client-iam';
import {
  assumedRoleOf,
  canonicalizeCurPrincipal,
  routingModeOf,
  stripCrisPrefix,
} from '../shared/arn.js';
import { accountFromPrincipal, iamForAccount } from '../shared/iam-cross-account.js';
import { ddb } from '../shared/ddb.js';
import {
  DEFAULTS_PRINCIPAL,
  DEFAULTS_TARGET,
  type DefaultsRow,
} from '../shared/defaults.js';
import { Window, periodFor, spendRowTtl } from '../shared/period.js';
import { logger, metrics, MetricUnit } from '../shared/powertools.js';
import {
  computeCost,
  type DimensionKind,
  type PricingRow,
  type UsageCounts,
} from '../shared/pricing.js';
import {
  RATE_COUNTER_TTL_SECONDS,
  bucketKeyFor,
  hasRateLimits,
  type RateLimitFields,
} from '../shared/rate-limits.js';
import { getConfiguredMemoryMb, recordSelfCost } from '../shared/self-cost.js';
import { videoBillingOf, type VideoBilling } from '../shared/video-billing.js';
import {
  callerlessGatewayFor, isBedrockModelId, resolveGatewayAlias, unattributedPrincipal,
} from '../shared/gateway-aliases.js';

const RUNNING_SPEND_TABLE = process.env.RUNNING_SPEND_TABLE!;
const IDENTITY_CACHE_TABLE = process.env.IDENTITY_CACHE_TABLE!;
const PENDING_METER_TABLE = process.env.PENDING_METER_TABLE!;
const PRICING_TABLE = process.env.PRICING_TABLE!;
const BUDGETS_TABLE = process.env.BUDGETS_TABLE!;
const METER_DEDUP_TABLE = process.env.METER_DEDUP_TABLE!;

/**
 * How long a MeterDedup marker blocks a replay. It must outlive every way the
 * same invocation-log record can reach the meter again: async Lambda retries
 * (up to 6 hours) and a redrive from the 14-day DLQ.
 */
const DEDUP_TTL_SECONDS = 35 * 24 * 60 * 60;
/**
 * TTL of a PendingMeter row, set when the log is parked and again when its
 * drain fails: past the metering DLQ's 14-day retention. The row is the only
 * copy of the usage, and the event that joins it (the CloudTrail event at
 * identity-cache, or the identity-arrived drain) may come back only through
 * a redrive of that DLQ.
 */
const PENDING_REDRIVE_TTL_SECONDS = 15 * 24 * 60 * 60;
/** Attempts for a transaction that lost a race with another writer on the row. */
const TRANSACTION_ATTEMPTS = 4;
/** Request-id sets older rows still carry; see `upsertSpend`. */
const LEGACY_REQUEST_ID_SETS = ['processedRequestIds', 'unpricedRequestIds'];

type SpendUpdate = NonNullable<NonNullable<TransactWriteCommandInput['TransactItems']>[number]['Update']>;

export { dedupKey, primaryDedupKey } from '../shared/dedup-keys.js';
import { dedupKey, primaryDedupKey } from '../shared/dedup-keys.js';

/**
 * Marker for a request's rate-bucket ADD, committed with it so a replay
 * writes the bucket only if no earlier attempt did. Keyed by the request
 * alone: a bucket has no target, so a request counts once whichever of its
 * rows (model or profile, under either principal key) owns the increment.
 * shortcut: a request whose bucket was written before this marker existed
 * counts once more if it is replayed during the upgrade.
 */
export const rateDedupKey = (requestId: string): string => `rate|${requestId}`;

/**
 * Marker for an identity-lens principal's rate-bucket ADD. The lens
 * principal comes from the joined identity, so it is the same on every
 * attempt; keying the marker by it lets each lens count the request once,
 * apart from the role principal's bucket.
 */
export const lensRateDedupKey = (lensPrincipal: string, requestId: string): string =>
  `rate|${lensPrincipal}|${requestId}`;

/**
 * A rate marker only has to outlive the buckets enforcement reads (the
 * last RATE_COUNTER_TTL_SECONDS); a later replay lands in a bucket no rate
 * window covers. An hour leaves room for clock skew.
 */
const RATE_DEDUP_TTL_SECONDS = 60 * 60;

const cancellationCodes = (err: unknown): string[] =>
  ((err as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons ?? [])
    .map((reason) => reason.Code ?? 'None');

/**
 * Applies `update` at most once for `dedupId`: the conditional marker Put and
 * the update (a spend row or a rate bucket) commit together or not at all.
 * Returns false when the marker already exists (a replay). A cancellation
 * caused only by another transaction on the same row is retried; anything
 * else is thrown.
 */
export const commitOnce = async (
  dedupId: string,
  update: SpendUpdate,
  primaryDedupId?: string,
  ttlSeconds = DEDUP_TTL_SECONDS,
): Promise<boolean> => {
  const marker = (id: string) => ({
    Put: {
      TableName: METER_DEDUP_TABLE,
      Item: { id, ttl: Math.floor(Date.now() / 1000) + ttlSeconds },
      ConditionExpression: 'attribute_not_exists(id)',
    },
  });
  for (let attempt = 1; ; attempt++) {
    try {
      await ddb.send(new TransactWriteCommand({
        TransactItems: [
          marker(dedupId),
          { Update: update },
          ...(primaryDedupId ? [marker(primaryDedupId)] : []),
        ],
      }));
      return true;
    } catch (err) {
      if ((err as { name?: string }).name !== 'TransactionCanceledException') throw err;
      const codes = cancellationCodes(err);
      if (codes[0] === 'ConditionalCheckFailed' || codes[2] === 'ConditionalCheckFailed') return false;
      if (!codes.includes('TransactionConflict') || attempt >= TRANSACTION_ATTEMPTS) throw err;
      await new Promise((resolve) => setTimeout(resolve, attempt * (20 + Math.random() * 80)));
    }
  }
};
/** BBG-RATELIMITS — set by metering-stack on home-region meters only.
 *  When unset (legacy / non-rate-limited deployments), the rate-bucket
 *  write path becomes a silent no-op. */
const RATE_COUNTERS_TABLE = process.env.RATE_COUNTERS_TABLE;
/**
 * How many months of RunningSpend history to retain in DynamoDB, used to
 * compute each row's TTL. Defaults to 13 months (a full year of history
 * plus the current month) so the Spend Dashboard period selector can read
 * back history "to when it was first recorded". `0` (or unset-to-0 by an
 * operator) means retain forever — no TTL is written. The S3 ledger is the
 * permanent archive regardless; this only bounds the hot DynamoDB store.
 */
const SPEND_RETENTION_MONTHS = Number.parseInt(
  process.env.SPEND_RETENTION_MONTHS ?? '13',
  10,
);

/**
 * Cache: `principaltarget` → window. Looked up on the meter hot
 * path. 5-minute TTL is plenty since window changes roll over at the
 * next period boundary anyway.
 */
const budgetMetaCache = new Map<string, { meta: BudgetMeta; exp: number }>();
const WINDOW_CACHE_TTL_MS = 5 * 60 * 1000;
const isWindow = (s: unknown): s is Window =>
  s === 'monthly' || s === 'weekly' || s === 'daily' || s === '5h';

/**
 * BBG-RATELIMITS — descriptor used by the meter cache. `rateLimited`
 * is true iff the matching budget has `rpm` or `tpm` set; meter uses
 * this to short-circuit the rate-counter write so non-rate-limited
 * deployments stay zero-overhead.
 */
interface BudgetMeta {
  window: Window;
  rateLimited: boolean;
}

/**
 * Cache for the defaults config row. Same TTL as the window cache.
 * Only successful reads are cached; a failed read rejects and fails the
 * invocation, so Lambda's retry reads it again.
 */
let defaultsCache: { row?: DefaultsRow; exp: number } = { exp: 0 };

const fetchDefaults = async (): Promise<DefaultsRow | undefined> => {
  if (defaultsCache.exp > Date.now()) return defaultsCache.row;
  const r = await ddb.send(
    new GetCommand({
      TableName: BUDGETS_TABLE,
      Key: { principal: DEFAULTS_PRINCIPAL, target: DEFAULTS_TARGET },
    }),
  );
  const row = (r?.Item as DefaultsRow | undefined) ?? undefined;
  defaultsCache = { row, exp: Date.now() + WINDOW_CACHE_TTL_MS };
  return row;
};

/**
 * Materialize a default budget for a principal that has no explicit
 * budget yet. Idempotent via `attribute_not_exists(principal)` — if a
 * concurrent meter (or the operator) raced and wrote a real budget
 * first, leave it alone.
 */
const materializeDefaultBudget = async (
  principal: string,
  target: string,
  defaults: DefaultsRow,
): Promise<void> => {
  // BBG-RATELIMITS-DEFAULTS — copy rate-limit fields from the defaults
  // config when set so the materialized row gets the same RPM/TPM
  // protection as principals with explicit budgets. Skipping the keys
  // (rather than writing undefined) keeps the DDB item shape clean for
  // operators reading rows without rate-limits set.
  const item: Record<string, unknown> = {
    principal,
    target,
    limitUsd: defaults.limitUsd,
    enabled: true,
    action: 'deny' as const,
    window: defaults.window ?? 'monthly',
    thresholds: defaults.thresholds,
    source: 'default',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  if (typeof defaults.rpm === 'number' && defaults.rpm > 0) item.rpm = defaults.rpm;
  if (typeof defaults.tpm === 'number' && defaults.tpm > 0) item.tpm = defaults.tpm;
  if (defaults.rateWindowSeconds) item.rateWindowSeconds = defaults.rateWindowSeconds;
  await ddb.send(
    new PutCommand({
      TableName: BUDGETS_TABLE,
      Item: item,
      ConditionExpression: 'attribute_not_exists(principal)',
    }),
  ).catch((err) => {
    // Lost the race — caller already has whatever budget exists.
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return;
    throw err;
  });
  metrics.addMetric('DefaultBudgetMaterialized', MetricUnit.Count, 1);
};

const lookupBudgetMeta = async (principal: string, target: string): Promise<BudgetMeta> => {
  const key = `${principal}${target}`;
  const cached = budgetMetaCache.get(key);
  if (cached && cached.exp > Date.now()) return cached.meta;
  // Try exact-target then wildcard fallback (matches enforcement's lookup).
  // Read errors propagate: a failed read must not be cached as "no budget",
  // which would drop the rate-counter write and book spend to the wrong
  // window for the cache TTL. The invocation fails and Lambda retries it.
  const exact = await ddb.send(
    new GetCommand({ TableName: BUDGETS_TABLE, Key: { principal, target } }),
  );
  let window: Window = 'monthly';
  let rateLimited = false;
  let foundBudget = Boolean(exact?.Item);
  if (exact?.Item) {
    if (isWindow(exact.Item.window)) window = exact.Item.window;
    if (hasRateLimits(exact.Item as RateLimitFields)) rateLimited = true;
  }
  // Enforcement evaluates the wildcard's rpm/tpm even when an exact budget
  // exists, so read it whenever the exact row alone doesn't make us meter.
  if (!exact?.Item || !rateLimited) {
    const targetParts = target.split('#');
    const wildcard = `${targetParts[0]}#*`;
    // A failed wildcard read must fail the invocation (Lambda retries it)
    // rather than read as "no budget": the default Put below is conditioned
    // on the exact key only and would land next to an existing wildcard.
    const wild = await ddb.send(
      new GetCommand({ TableName: BUDGETS_TABLE, Key: { principal, target: wildcard } }),
    );
    if (wild?.Item) {
      if (!foundBudget && isWindow(wild.Item.window)) window = wild.Item.window;
      foundBudget = true;
      if (hasRateLimits(wild.Item as RateLimitFields)) rateLimited = true;
    }
  }
  // default-deny baseline: if there's no budget at all and the
  // operator has flipped the master toggle on, materialize a default
  // budget for this principal × target so subsequent invocations have a
  // visible, enforceable budget on the books.
  if (!foundBudget) {
    // A failed defaults read fails the invocation, like the reads above,
    // and is not cached, so Lambda's retry reads it again.
    const defaults = await fetchDefaults();
    if (defaults?.enabled && defaults.limitUsd > 0) {
      await materializeDefaultBudget(principal, target, defaults);
      window = defaults.window ?? 'monthly';
      // The materialized row carries the defaults' rpm/tpm, so meter it
      // into the rate buckets from this invocation on.
      if (hasRateLimits(defaults)) rateLimited = true;
    }
  }
  const meta: BudgetMeta = { window, rateLimited };
  budgetMetaCache.set(key, { meta, exp: Date.now() + WINDOW_CACHE_TTL_MS });
  return meta;
};

/**
 * Bedrock invocation log shape — superset of fields we read across all
 * model families. Token counts are universal. Image / video / audio /
 * search counters are only present for the relevant model classes.
 *
 * Two regions get logged separately. `region` is the source region the
 * customer's request was sent to (and the region that owns the log
 * group); `inferenceRegion` is where the model actually ran (different
 * for cross-region inference profiles). Pricing follows the source
 * region per AWS docs.
 */
export interface BedrockInvocationLog {
  serviceTier?: string;
  status?: string;
  error?: unknown;
  errorCode?: string;
  schemaType?: string;
  timestamp?: string;
  accountId?: string;
  region?: string;
  inferenceRegion?: string;
  requestId?: string;
  operation?: string;
  /**
   * Either a bare modelId (e.g. `us.anthropic.claude-opus-4-7-v1`) when
   * the caller invoked by model id directly, or the FULL inference-profile
   * ARN (e.g. `arn:aws:bedrock:us-west-2:...:inference-profile/us.anthropic.claude-opus-4-7`)
   * when they invoked via a profile. We canonicalize either shape down to
   * the underlying model id for pricing lookup.
   */
  modelId?: string;
  inferenceProfileArn?: string;
  /**
   * The caller's IAM principal, present directly in the invocation-log
   * record. Verified live 2026-08-18 on both `Converse` and `Responses`
   * records: `identity.arn` is an assumed-role STS ARN, e.g.
   * `arn:aws:sts::111122223333:assumed-role/SomeRole/session`.
   *
   * This is a FALLBACK identity source only. The CloudTrail join stays
   * primary because it also yields the SSO user and `sourceIdentity` that
   * per-human enforcement needs, which this field does not carry.
   */
  identity?: { arn?: string };
  input?: {
    inputBodyJson?: { resolution?: string; duration?: string };
    inputContentType?: string;
    inputTokenCount?: number;
    cacheReadInputTokenCount?: number;
    cacheWriteInputTokenCount?: number;
    audioInputDurationSeconds?: number;
    videoInputDurationSeconds?: number;
  };
  output?: {
    outputContentType?: string;
    outputImageCount?: number;
    outputTokenCount?: number;
    outputImagesCount?: number;
    outputVideoDurationSeconds?: number;
    outputVideoWidth?: number;
    outputVideoHeight?: number;
    outputVideoFramesPerSecond?: number;
    outputAudioDurationSeconds?: number;
    searchUnits?: number;
  };
}

interface MeterPayload {
  videoBilling?: VideoBilling;
  serviceTier?: string;
  usageSource?: string;
  requestId: string;
  modelId: string;
  inferenceProfileArn?: string;
  /** The Bedrock gateway alias the caller named, when `modelId` was resolved from one. */
  gatewayAlias?: string;
  usage: UsageCounts;
  region: string;
  eventTime: string;
  /** Set when the role-keyed rows were already committed from the log's own
   *  ARN; a drain of this payload then writes only the identity-lens rows. */
  primaryCommitted?: boolean;
}

const isCwlEvent = (e: unknown): e is CloudWatchLogsEvent =>
  typeof e === 'object' && e !== null && 'awslogs' in (e as object);

const isIdentityArrivedEvent = (
  e: unknown,
): e is EventBridgeEvent<'bbg.identity-arrived', { requestId: string; principal: string; modelId?: string }> =>
  typeof e === 'object' &&
  e !== null &&
  (e as { 'detail-type'?: string })['detail-type'] === 'bbg.identity-arrived';

/**
 * an earlier change Phase 1b: events emitted by `cwl-forwarder` Lambda in non-home
 * metered regions. Wraps a single CWL log message + the source region.
 */
const isRemoteBedrockInvocationEvent = (
  e: unknown,
): e is EventBridgeEvent<
  'bbg.bedrock-invocation',
  { sourceRegion: string; cwlMessage: string; cwlTimestamp: number; cwlId: string }
> =>
  typeof e === 'object' &&
  e !== null &&
  (e as { 'detail-type'?: string })['detail-type'] === 'bbg.bedrock-invocation';

const decodeCwlEvent = (event: CloudWatchLogsEvent): BedrockInvocationLog[] => {
  const decoded = JSON.parse(
    gunzipSync(Buffer.from(event.awslogs.data, 'base64')).toString('utf8'),
  ) as { messageType: string; logEvents: { message: string }[] };
  if (decoded.messageType !== 'DATA_MESSAGE') return [];
  const logs: BedrockInvocationLog[] = [];
  for (const ev of decoded.logEvents) {
    try {
      logs.push(JSON.parse(ev.message) as BedrockInvocationLog);
    } catch {
      // Skip non-JSON lines (control messages, etc.).
    }
  }
  return logs;
};

/**
 * Persists per-dimension usage and cost on `RunningSpend` row. Schema:
 *   - spendUsd (Number) — aggregate USD across all dimensions
 *   - inputTokens, outputTokens (Number, top-level) — legacy aggregates
 *     consumed by ledger-writer / spend API / SPA tables
 *   - dimUsage (Map<DimensionKind, Number>) — every per-dimension counter
 *   - dimCost  (Map<DimensionKind, Number>) — every per-dimension USD cost
 *   - target, period, lastUpdated, ttl — bookkeeping
 *
 * Idempotent per (row, requestId): the update runs in one transaction with a
 * conditional Put of a marker in MeterDedup, so a retry of the same requestId
 * is a no-op. The marker lives outside the row on purpose: a request-id set on
 * the row grows by one id per request and hits DynamoDB's 400 KB item limit
 * after about 11,000 requests, after which every update fails and the spend is
 * lost.
 */
/**
 * Identity-lens descriptor. When passed to `upsertSpend`, the row is keyed
 * by `lensPrincipal` (e.g. `principal#sso-user#alice@x.com`) instead of the
 * role principal, and carries `identityLens` + `issuerPrincipal` so
 * enforcement can attach the deny to the issuer role scoped to just this
 * identity, and so spend aggregates can exclude these duplicate-dollar rows.
 * See docs/identity-coverage.md.
 */
export interface IdentityLens {
  lensPrincipal: string;
  identityLens: 'sso-user' | 'source-identity';
  /** The role-keyed principal (incl. `principal#` prefix) enforcement attaches to. */
  issuerPrincipal: string;
}

const upsertSpend = async (
  principal: string,
  target: string,
  payload: MeterPayload,
  pricing: PricingRow | undefined,
  routing?: string,
  lens?: IdentityLens,
  rateCounted = false,
): Promise<boolean> => {
  // apply the org's per-account custom pricing discount (if any).
  // Account is derived from the ROLE principal's ARN (the discount is
  // account-level; lens rows share the role's account). Non-ARN principals
  // resolve to undefined → no discount.
  const discountPct = await lookupDiscountPct(accountFromPrincipal(principal));
  const { spendUsd, priced, dimensionsCost, dimensionsUsage, missingDimensions } = computeCost(
    pricing,
    payload.region,
    payload.usage,
    discountPct,
    routing,
    payload.serviceTier,
    payload.videoBilling,
  );
  // Budget window/meta is resolved against the ROW's principal — a lens row's
  // budget is keyed by the lens principal. For the primary row that's the
  // role principal (unchanged behaviour).
  const rowPrincipal = lens ? lens.lensPrincipal : principal;
  const meta = await lookupBudgetMeta(rowPrincipal, target);
  // Rate buckets are keyed by (principal, bucket) with no target, so one
  // event counts once: the first primary row whose budget is rate-limited
  // owns the increment, and a later row of the same event skips it.
  // A lens row's own principal gets its own bucket (see commitJoinedSpend).
  const ownsRateBucket = !rateCounted && meta.rateLimited;
  const window = meta.window;
  const period = periodFor(window, new Date(payload.eventTime));
  const sk = `period#${period}#target#${target}`;

  const exprValues: Record<string, unknown> = {
    ':spend': spendUsd,
    ':now': payload.eventTime,
    ':period': period,
    ':target': target,
  };
  const exprNames: Record<string, string> = {};
  const addClauses: string[] = ['spendUsd :spend'];
  // ADD on a nested map path (e.g. `dimUsage.outputTokens`) auto-creates
  // the parent map, so we don't need a `SET dimUsage = if_not_exists(...)`
  // pre-clause — and including one would conflict with the ADD path.
  const setClauses: string[] = ['lastUpdated = :now', 'period = :period', 'target = :target'];
  // Preserve the metadata required to explain/reprice this stream delta later.
  for (const [key, value] of Object.entries({
    lastRequestId: payload.requestId, lastSourceRegion: payload.region,
    lastRoutingMode: routing ?? '', lastServiceTier: payload.serviceTier ?? 'default',
    lastUsageSource: payload.usageSource ?? 'invocation-counters',
    lastPricingModelId: stripCrisPrefix(payload.modelId),
    lastDiscountPct: discountPct ?? 0,
    lastVideoBilling: payload.videoBilling ?? {},
  })) {
    exprValues[`:${key}`] = value;
    setClauses.push(`${key} = :${key}`);
  }

  // Identity-lens marker attributes (set-once, never change for a row).
  if (lens) {
    exprValues[':ilens'] = lens.identityLens;
    exprValues[':issuer'] = lens.issuerPrincipal;
    setClauses.push('identityLens = :ilens', 'issuerPrincipal = :issuer');
  }

  // Row TTL: retain SPEND_RETENTION_MONTHS of history so the Spend
  // Dashboard period selector can read it back. `undefined` ⇒ retain
  // forever ⇒ no `ttl` attribute. `if_not_exists` so the first write of a
  // period fixes the row's retention horizon (later writes in the same
  // period don't push it out). Set once, never moved.
  const ttl = spendRowTtl(window, new Date(payload.eventTime), SPEND_RETENTION_MONTHS);
  if (ttl !== undefined) {
    exprValues[':ttl'] = ttl;
    exprNames['#ttl'] = 'ttl';
    setClauses.push('#ttl = if_not_exists(#ttl, :ttl)');
  }

  // Per-dimension usage + cost as FLAT top-level attributes named
  // `usage_<kind>` and `cost_<kind>`. ADD on a top-level missing
  // attribute auto-creates it; nested-map ADD requires the parent to
  // exist, which fights the SET if_not_exists pattern (DDB rejects it
  // with a "two document paths overlap" error). Flat attrs sidestep
  // the issue entirely and are just as queryable.
  let i = 0;
  for (const [kind, count] of Object.entries(dimensionsUsage) as Array<[DimensionKind, number]>) {
    const placeholder = `#du${i}`;
    const valName = `:du${i}`;
    exprNames[placeholder] = `usage_${kind}`;
    exprValues[valName] = count;
    addClauses.push(`${placeholder} ${valName}`);
    i++;
  }
  for (const [kind, cost] of Object.entries(dimensionsCost) as Array<[DimensionKind, number]>) {
    const placeholder = `#dc${i}`;
    const valName = `:dc${i}`;
    exprNames[placeholder] = `cost_${kind}`;
    exprValues[valName] = Number(cost.toFixed(6));
    addClauses.push(`${placeholder} ${valName}`);
    i++;
  }
  if (!priced && Object.keys(dimensionsUsage).length > 0) {
    exprValues[':one'] = 1;
    addClauses.push('unpricedInvocations :one');
  }
  // Gateway aliases callers used for this model (a string set), so the
  // console can show "Claude Haiku 4.5 (via my-chatbot)".
  if (payload.gatewayAlias) {
    exprValues[':gwAlias'] = new Set([payload.gatewayAlias]);
    addClauses.push('gatewayAliases :gwAlias');
  }

  // per-region attribution. payload.region is the source region
  // (where the customer's request was sent), which is what AWS bills at
  // for both bare-modelId and CRIS invocations. Mirror the flat
  // `cost_<kind>` pattern: `region_<code>` with hyphens replaced by
  // underscores (DDB attribute names disallow `-` directly but
  // ExpressionAttributeNames lets us alias). We use underscores in the
  // attribute name for grep-ability.
  if (spendUsd > 0 && payload.region) {
    const regionAttr = `region_${payload.region.replace(/-/g, '_')}`;
    const placeholder = `#r${i}`;
    const valName = `:r${i}`;
    exprNames[placeholder] = regionAttr;
    exprValues[valName] = Number(spendUsd.toFixed(6));
    addClauses.push(`${placeholder} ${valName}`);
    i++;
  }

  // Legacy top-level token aggregates so existing consumers keep working
  // unchanged. ledger-writer reads these, spend API surfaces them, and the
  // SPA's tables show "Tokens (in / out)".
  if (payload.usage.inputTokens) {
    exprValues[':itLegacy'] = payload.usage.inputTokens;
    addClauses.push('inputTokens :itLegacy');
  }
  if (payload.usage.outputTokens) {
    exprValues[':otLegacy'] = payload.usage.outputTokens;
    addClauses.push('outputTokens :otLegacy');
  }

  // Rows written before MeterDedup existed carry request-id sets that can sit
  // at the 400 KB item limit. Removing them lets such a row accept updates
  // again; the marker now provides the replay guard.
  // shortcut: a request metered before this change loses its replay guard on
  // the current period's row once the set is removed. Redelivery windows are
  // hours, so this matters only for events in flight during the upgrade.
  const updateExpression =
    `ADD ${addClauses.join(', ')} SET ${setClauses.join(', ')} REMOVE ${LEGACY_REQUEST_ID_SETS.join(', ')}`;

  const committed = await commitOnce(dedupKey(rowPrincipal, sk, payload.requestId), {
    TableName: RUNNING_SPEND_TABLE,
    Key: { principal: rowPrincipal, sk },
    UpdateExpression: updateExpression,
    ExpressionAttributeValues: exprValues,
    // DynamoDB rejects an empty ExpressionAttributeNames map; only pass
    // it when at least one alias (#ttl or a `usage_`/`cost_`/`region_`
    // placeholder) was registered.
    ...(Object.keys(exprNames).length > 0 ? { ExpressionAttributeNames: exprNames } : {}),
  }, lens ? undefined : primaryDedupKey(target, payload.requestId));
  // Not committed: already processed — idempotent retry. The rate bucket
  // below is still attempted, since the earlier attempt may have stopped
  // between the commit and the bucket write; its own marker keeps it once.
  if (committed) {
    metrics.addMetric('MeterSpendCommitted', MetricUnit.Count, 1);
    // One increment per committed primary invocation, not per profile/lens.
    if (!lens && target.startsWith('model#') && !priced) {
      metrics.addMetric('UnpricedInvocations', MetricUnit.Count, 1);
      logger.warn('Invocation has unpriced dimensions', {
        requestId: payload.requestId, modelId: payload.modelId, missingDimensions,
      });
    }
  }

  // BBG-RATELIMITS — the request's per-minute rate-counter bucket is
  // written by commitJoinedSpend once every spend row of the request is
  // booked. Skipped entirely when no budget for this principal × target
  // has rpm/tpm set, keeping the existing zero-overhead claim for
  // non-rate-limited deployments.
  //
  // Rate buckets are keyed by the ROW principal. For a lens row the return
  // value says whether the lens principal's own budget is rate-limited, so
  // the request is also counted under the lens principal, which is what
  // enforcement reads for a lens budget.
  return ownsRateBucket;
};

/**
 * BBG-RATELIMITS — increments per-minute counters on a single
 * RateCounters row. Both `requestCount` and `tokenCount` are
 * accumulated unconditionally — enforcement decides which (if any) to
 * compare against the budget's rpm/tpm. Per-event TTL refresh keeps
 * the bucket alive at least RATE_COUNTER_TTL_SECONDS past its last
 * activity. The ADD commits with a `rateDedupKey` marker, so a replayed
 * event adds the request at most once.
 */
const upsertRateBucket = async (
  principal: string,
  payload: MeterPayload,
  dedupId = rateDedupKey(payload.requestId),
): Promise<void> => {
  if (!RATE_COUNTERS_TABLE) return;
  // A request metered more than a minute after it ran (the lens rows of a
  // log-first request wait for the CloudTrail join; a parked payload waits
  // for its identity) is counted in the current minute, so a rate window
  // read now still sees it: in its own minute it would land in a bucket no
  // later read covers once the delay passes the window. Within an hour the
  // request's marker keeps it counted once; an older replay keeps its own
  // minute, so it cannot add to the current rate.
  const ranAt = new Date(payload.eventTime);
  const lateMs = Date.now() - ranAt.getTime();
  const eventDate = lateMs > 60_000 && lateMs < RATE_DEDUP_TTL_SECONDS * 1000 ? new Date() : ranAt;
  const bucket = bucketKeyFor(eventDate);
  const tokens =
    (payload.usage.inputTokens ?? 0) + (payload.usage.outputTokens ?? 0);
  // ttl = bucket-floor + RATE_COUNTER_TTL_SECONDS. Using bucket-floor
  // (not "now") means a late-arriving event for an old bucket doesn't
  // reset the TTL further into the future than the bucket actually
  // covers.
  const minuteFloor = Math.floor(eventDate.getTime() / 60_000) * 60;
  const ttl = minuteFloor + RATE_COUNTER_TTL_SECONDS;
  const written = await commitOnce(
    dedupId,
    {
      TableName: RATE_COUNTERS_TABLE,
      Key: { principal, bucket },
      UpdateExpression: 'ADD requestCount :one, tokenCount :tok SET #ttl = if_not_exists(#ttl, :ttl)',
      ExpressionAttributeNames: { '#ttl': 'ttl' },
      ExpressionAttributeValues: {
        ':one': 1,
        ':tok': tokens,
        ':ttl': ttl,
      },
    },
    undefined,
    RATE_DEDUP_TTL_SECONDS,
  );
  if (written) metrics.addMetric('RateBucketWrites', MetricUnit.Count, 1);
};

const lookupPricing = async (modelId: string): Promise<PricingRow | undefined> => {
  const r = await ddb.send(
    new GetCommand({ TableName: PRICING_TABLE, Key: { model: modelId } }),
  );
  return r.Item as PricingRow | undefined;
};

/**
 * "Custom pricing discount". A discount % is stored in the Pricing table under
 * the reserved key `discount#<accountId>` (namespaced so it never collides with
 * a real `model` row). The meter resolves the invocation's account from its
 * principal ARN and scales metered spend by `(1 - discountPct/100)` in
 * computeCost, so spend reflects the org's negotiated Bedrock rate.
 *
 * Hierarchical (org/OU) discounts do NOT change this hot path: an off-hot-path
 * resolver (org-discount-resolver) walks the Org tree and MATERIALIZES the
 * most-specific winning percentage onto this same account row as
 * `effectivePct`. The meter prefers `effectivePct` (which already reflects an
 * OU- or org-scoped discount inherited by this account) and falls back to the
 * account's own authored `discountPct` for installs where the resolver hasn't
 * run (or isn't the management account). Still one cached GetItem; 5-min TTL.
 */
export const discountRowKey = (accountId: string): string => `discount#${accountId}`;
const discountCache = new Map<string, { pct: number; exp: number }>();
const validPct = (raw: unknown): number =>
  typeof raw === 'number' && raw > 0 && raw <= 100 ? raw : 0;

/**
 * Resolve the effective discount % from a `discount#<acct>` row. Prefers the
 * resolver-materialized `effectivePct` (which already reflects OU/org
 * inheritance and most-specific-wins) over the account's own authored
 * `discountPct`. Exported + pure so the money path has direct test coverage.
 *
 * An account row with authored `discountPct: 0` is an explicit EXCLUSION (list
 * price). The resolver clears `effectivePct` for excluded accounts, so such a
 * row has effectivePct absent and discountPct 0 → both validPct → 0 → no
 * discount. There is no path where an inherited OU/org rate overrides an
 * account exclusion: the resolver never materializes an effectivePct onto an
 * excluded account.
 */
export const effectiveDiscountFromRow = (item: Record<string, unknown> | undefined): number => {
  const effective = validPct(item?.effectivePct);
  return effective || validPct(item?.discountPct);
};

const lookupDiscountPct = async (accountId: string | undefined): Promise<number | undefined> => {
  if (!accountId) return undefined;
  const cached = discountCache.get(accountId);
  if (cached && cached.exp > Date.now()) return cached.pct || undefined;
  const r = await ddb
    .send(new GetCommand({ TableName: PRICING_TABLE, Key: { model: discountRowKey(accountId) } }))
    .catch(() => undefined);
  const pct = effectiveDiscountFromRow(r?.Item);
  discountCache.set(accountId, { pct, exp: Date.now() + WINDOW_CACHE_TTL_MS });
  return pct || undefined;
};

/** The identity joined to an invocation. `principal` is the canonical
 *  role-keyed principal (the primary spend-row key). `ssoUser` /
 *  `sourceIdentity`, when present, drive the per-identity "lens" rows that
 *  make sso-user#/sourceIdentity# budgets meter + enforce (see the
 *  identity-lens section of docs/identity-coverage.md). */
export interface MeterIdentity {
  principal: string;
  ssoUser?: string;
  sourceIdentity?: string;
}

/** `consistentRead` is for callers that must see a row identity-cache has
 *  just written (the identity-arrived drain, and the re-read after this
 *  meter parks a log): an eventually consistent GetItem issued right after
 *  the Put may not reflect it yet. */
const lookupIdentity = async (
  requestId: string,
  consistentRead = false,
): Promise<MeterIdentity | undefined> => {
  const r = await ddb.send(
    new GetCommand({
      TableName: IDENTITY_CACHE_TABLE,
      Key: { requestId },
      ...(consistentRead ? { ConsistentRead: true } : {}),
    }),
  );
  const principal = r.Item?.principal as string | undefined;
  if (!principal) return undefined;
  return {
    principal,
    ssoUser: (r.Item?.ssoUser as string | null | undefined) ?? undefined,
    sourceIdentity: (r.Item?.sourceIdentity as string | null | undefined) ?? undefined,
  };
};

const writePending = async (payload: MeterPayload): Promise<void> => {
  await ddb.send(
    new PutCommand({
      TableName: PENDING_METER_TABLE,
      Item: { ...payload, ttl: Math.floor(Date.now() / 1000) + PENDING_REDRIVE_TTL_SECONDS },
    }),
  );
};

const readPending = async (requestId: string): Promise<MeterPayload | undefined> => {
  const r = await ddb.send(
    new GetCommand({ TableName: PENDING_METER_TABLE, Key: { requestId }, ConsistentRead: true }),
  );
  return r.Item as MeterPayload | undefined;
};

/**
 * Pushes a pending row's TTL past the metering DLQ's 14-day retention again,
 * so a redrive of a failed identity-arrived drain still finds it. Best effort:
 * the failure being handled may be DynamoDB itself.
 */
const extendPendingForRedrive = async (requestId: string): Promise<void> => {
  await ddb
    .send(
      new UpdateCommand({
        TableName: PENDING_METER_TABLE,
        Key: { requestId },
        UpdateExpression: 'SET #ttl = :ttl',
        // Never create a stub: the log's own park may have committed
        // and deleted the row meanwhile.
        ConditionExpression: 'attribute_exists(requestId)',
        ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: {
          ':ttl': Math.floor(Date.now() / 1000) + PENDING_REDRIVE_TTL_SECONDS,
        },
      }),
    )
    .catch((ttlErr: unknown) => {
      if ((ttlErr as { name?: string }).name === 'ConditionalCheckFailedException') return;
      logger.warn('Could not extend the pending row TTL for a redrive', {
        requestId,
        err: (ttlErr as Error).message,
      });
    });
};

/**
 * Pulls every known usage counter from the Bedrock invocation log into a
 * canonical UsageCounts record. Token counters are universal; image / video
 * / audio / search counters are model-class-specific and are simply absent
 * for unrelated models. Embeddings are recorded under inputTokens (Bedrock
 * doesn't break out a separate embedTokens counter on the log).
 */
export const extractUsage = (log: BedrockInvocationLog): UsageCounts => ({
  inputTokens: log.input?.inputTokenCount,
  outputTokens: log.output?.outputTokenCount,
  cacheReadTokens: log.input?.cacheReadInputTokenCount,
  cacheWriteTokens: log.input?.cacheWriteInputTokenCount,
  outputImages: log.output?.outputImagesCount ?? log.output?.outputImageCount ?? singleImageCount(log),
  inputVideoSeconds: log.input?.videoInputDurationSeconds,
  outputVideoSeconds: log.output?.outputVideoDurationSeconds,
  inputAudioSeconds: log.input?.audioInputDurationSeconds,
  outputAudioSeconds: log.output?.outputAudioDurationSeconds,
  searchUnits: log.output?.searchUnits,
});

/**
 * Splits a `modelId` field into (a) the base model id used for pricing
 * lookup and (b) the inference-profile ARN if the caller invoked through
 * a profile (Bedrock surfaces the full ARN in `modelId` in that case).
 */
export const canonicalizeModelId = (
  rawModelId: string,
  fallbackProfileArn: string | undefined,
): { modelId: string; inferenceProfileArn?: string } => {
  // Inference-profile ARN: arn:aws:bedrock:<region>:<acct>:inference-profile/<id>
  const profileMatch = rawModelId.match(
    /^arn:aws(?:-us-gov|-cn)?:bedrock:[^:]+:[^:]*:inference-profile\/(.+)$/,
  );
  if (profileMatch) {
    // The profile id is the trailing segment, e.g. `us.anthropic.claude-opus-4-7`.
    // For pricing we strip the CRIS prefix and look up the base model.
    return { modelId: profileMatch[1], inferenceProfileArn: rawModelId };
  }
  const foundation = rawModelId.match(
    /^arn:aws(?:-us-gov|-cn)?:bedrock:[^:]+:[^:]*:foundation-model\/(.+)$/,
  );
  return { modelId: foundation?.[1] ?? rawModelId, inferenceProfileArn: fallbackProfileArn };
};

// These Stability APIs return one image per successful synchronous generation.
// A metadata-only invocation log still includes outputContentType. Never infer
// a count for arbitrary models, errors, or zero-valued explicit counters.
const SINGLE_IMAGE_MODELS = new Set([
  'stability.sd3-5-large-v1:0', 'stability.stable-image-core-v1:0',
  'stability.stable-image-core-v1:1', 'stability.stable-image-ultra-v1:0',
  'stability.stable-image-ultra-v1:1',
  ...Object.keys(IMAGE_GENERATION_PRICES),
]);
const singleImageCount = (log: BedrockInvocationLog): number | undefined => {
  const model = stripCrisPrefix(canonicalizeModelId(log.modelId ?? '', undefined).modelId);
  if (log.schemaType !== 'ModelInvocationLog' || log.operation !== 'InvokeModel'
    || !log.output?.outputContentType || log.error || log.errorCode
    || (log.status && !['success', 'succeeded', 'completed'].includes(log.status.toLowerCase()))
    || !SINGLE_IMAGE_MODELS.has(model)) return undefined;
  return 1;
};

/**
 * Returns true iff the log entry has any non-zero usage counter that we
 * know how to bill. ConverseStream emits TWO log records per requestId:
 * an initial record at stream-start with all counters zeroed, and a
 * final record at stream-end with the real totals. We must skip the
 * zero record so the MeterDedup idempotency guard doesn't
 * block the real one.
 */
const hasUsage = (log: BedrockInvocationLog): boolean =>
  Object.values(extractUsage(log)).some((count) => Number.isFinite(count) && count! > 0);

const iam = new IAMClient({});
/** Set on the deployed meter; unset in unit tests, which read IAM in-process. */
const HOME_ACCOUNT_ID = process.env.AWS_ACCOUNT_ID;

const roleKeyCacheTtlMs = 5 * 60 * 1000;
/** `fellBack`: the role path could not be read, so `principal` is the path-less key. */
const roleKeyCache = new Map<string, { principal: string; fellBack: boolean; expiresAt: number }>();

/** IAM and STS errors that won't change on retry: the role isn't readable from here. */
const DEFINITIVE_IAM_ERROR = /^(NoSuchEntity|AccessDenied)/;

/**
 * Principal key for an invocation-log `identity.arn`, matching what
 * `canonicalize()` derives from CloudTrail for the same caller. CloudTrail
 * keys an assumed role by its `sessionIssuer.arn`, which includes the role's
 * IAM path (`role/team/ml/<Role>`, and for SSO
 * `role/aws-reserved/sso.amazonaws.com/<region>/AWSReservedSSO_...`). The STS
 * session ARN in the log names the role only, so the full role ARN is read
 * from IAM: in this account directly, in an enrolled member account through
 * its `bbg-meter-reader` role. A transient failure (throttling) is thrown so
 * the invocation is retried with the right key. When the role can't be read
 * at all (deleted, or a member whose role predates the `iam:GetRole` grant)
 * the key falls back to `canonicalizeCurPrincipal`, which is exact for roles
 * without a path, and `MeterIdentityKeyFallback` counts it. Either way the
 * primary-row replay marker (`commitOnce`) keeps a later replay under the
 * CloudTrail key from counting the request again.
 */
const principalFromLoggedArn = async (loggedArn: string): Promise<string> => {
  const fallback = `principal#${canonicalizeCurPrincipal(loggedArn)}`;
  const role = assumedRoleOf(loggedArn);
  if (!role) return fallback;

  const cacheKey = `${role.accountId}/${role.roleName}`;
  const cached = roleKeyCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    if (cached.fellBack) metrics.addMetric('MeterIdentityKeyFallback', MetricUnit.Count, 1);
    return cached.principal;
  }

  try {
    const client = HOME_ACCOUNT_ID
      ? await iamForAccount(role.accountId, 'bbg-meter-reader')
      : iam;
    const r = await client.send(new GetRoleCommand({ RoleName: role.roleName }));
    const roleArn = r.Role?.Arn;
    // A role of the same name in another account is a different principal.
    const fellBack = !roleArn?.startsWith(`arn:aws:iam::${role.accountId}:role/`);
    const principal = fellBack ? fallback : `principal#${roleArn}`;
    if (fellBack) metrics.addMetric('MeterIdentityKeyFallback', MetricUnit.Count, 1);
    roleKeyCache.set(cacheKey, { principal, fellBack, expiresAt: Date.now() + roleKeyCacheTtlMs });
    return principal;
  } catch (err) {
    const name = (err as Error).name ?? '';
    if (!DEFINITIVE_IAM_ERROR.test(name)) throw err;
    logger.warn('IAM role lookup failed; keying spend without the role path', {
      roleName: role.roleName,
      accountId: role.accountId,
      err: (err as Error).message,
    });
    metrics.addMetric('MeterIdentityKeyFallback', MetricUnit.Count, 1);
    roleKeyCache.set(cacheKey, {
      principal: fallback,
      fellBack: true,
      expiresAt: Date.now() + roleKeyCacheTtlMs,
    });
    return fallback;
  }
};

const processInvocation = async (log: BedrockInvocationLog): Promise<void> => {
  if (!log.requestId || !log.modelId) return;

  // ConverseStream emits an initial record with all counts zeroed; the
  // real totals come in the SECOND record. Skip empty records so the
  // idempotency guard doesn't lock in the zeroes and drop the real
  // billing record on arrival.
  if (!hasUsage(log)) {
    // A failed request may have no output or usage at all (for example,
    // ServiceUnavailableException). That is not evidence of missing billable
    // counters. Keep this inside !hasUsage so partial usage still gets metered.
    if (log.error || log.errorCode) return;
    if (Object.values(extractUsage(log)).every((count) => count === undefined)) {
      metrics.addMetric('MeterUsageMissing', MetricUnit.Count, 1);
      logger.warn('Invocation metadata has no supported usage counters', {
        modelId: log.modelId, requestId: log.requestId, operation: log.operation,
      });
    }
    return;
  }

  const canonical = canonicalizeModelId(log.modelId, log.inferenceProfileArn);
  const { inferenceProfileArn } = canonical;
  let { modelId } = canonical;
  // A request sent through an Amazon Bedrock gateway logs the gateway's alias
  // (e.g. `my-chatbot`) as its modelId. Price and key it by the model the
  // alias stands for, and keep the alias on the row. An alias no gateway here
  // defines stays the key, unpriced, as before.
  // shortcut: reads gateways in this account only; a member account's alias
  // stays unresolved until bbg-meter-reader can read that account's gateways.
  let gatewayAlias: string | undefined;
  const homeLog = !log.accountId || !HOME_ACCOUNT_ID || log.accountId === HOME_ACCOUNT_ID;
  const namedAlias = isBedrockModelId(modelId) ? undefined : modelId;
  if (namedAlias && homeLog) {
    const served = await resolveGatewayAlias(modelId, log.region ?? 'us-west-2');
    if (served) {
      gatewayAlias = modelId;
      modelId = served;
    }
  }

  const payload: MeterPayload = {
    requestId: log.requestId,
    modelId,
    inferenceProfileArn,
    ...(gatewayAlias ? { gatewayAlias } : {}),
    usage: extractUsage(log),
    serviceTier: log.serviceTier,
    videoBilling: videoBillingOf(log),
    usageSource: log.output?.outputImagesCount === undefined
      && log.output?.outputImageCount === undefined && singleImageCount(log) === 1
      ? 'single-image-request' : 'invocation-counters',
    // Pricing follows the source region (the region that owns the log
    // group). `inferenceRegion` may differ for cross-region inference
    // profiles but doesn't drive the rate.
    region: log.region ?? 'us-west-2',
    eventTime: log.timestamp ?? new Date().toISOString(),
  };

  const identity = await lookupIdentity(log.requestId);
  if (identity) {
    const rateError = await commitJoinedSpend(identity, payload);
    if (rateError) throw rateError;
    return;
  }

  // The CloudTrail join missed. Before parking this in PendingMeter (15-day
  // TTL, after which the spend is lost), fall back to the identity the invocation
  // log itself carries. This is what keeps an API whose CloudTrail eventName
  // we do not yet allowlist from silently dropping spend — the failure mode
  // observed for `Responses` before it was added.
  const loggedArn = log.identity?.arn;
  if (loggedArn) {
    // Reuse the CUR normalizer: it collapses an STS assumed-role ARN to the
    // base role ARN, which is exactly BBG's canonical principal key. SSO
    // callers normalize to a best-effort sessionIssuer key (see its docstring)
    // — the CloudTrail path remains the accurate source for those.
    metrics.addMetric('MeterIdentityFromLog', MetricUnit.Count, 1);
    const rateError = await commitJoinedSpend(
      { principal: await principalFromLoggedArn(loggedArn) },
      payload,
    );
    // The log carries no SSO user or sourceIdentity, so that commit wrote no
    // identity-lens rows. Park the payload, marked so a later join writes
    // only the lens rows, for the CloudTrail join to add them.
    await parkUntilJoined({ ...payload, primaryCommitted: true });
    if (rateError) throw rateError;
    return;
  }

  // A gateway that authorizes callers with a token (CUSTOM_JWT) logs the
  // request with no caller, and no CloudTrail event follows, so a parked
  // payload would never be joined and its spend would never count. Book it
  // at once under an "unknown caller" key for the account and the gateway.
  if (namedAlias) {
    const accountId = log.accountId ?? HOME_ACCOUNT_ID;
    if (accountId) {
      const gatewayId = homeLog ? await callerlessGatewayFor(namedAlias, payload.region) : undefined;
      metrics.addMetric('MeterGatewayCallerUnknown', MetricUnit.Count, 1);
      const rateError = await commitJoinedSpend(
        { principal: unattributedPrincipal(accountId, gatewayId) },
        payload,
      );
      if (rateError) throw rateError;
      return;
    }
  }

  await parkUntilJoined(payload);
};

/**
 * Park a payload in PendingMeter for the CloudTrail join, then re-read
 * IdentityCache strongly consistently. identity-cache Puts IdentityCache and
 * then reads PendingMeter (also consistently); this side Puts PendingMeter
 * and then reads IdentityCache, so at least one of the two sees the other's
 * row. If identity-cache handled the CloudTrail event between the first
 * lookup and this Put, it found no pending row and emitted no
 * `bbg.identity-arrived`, so the join is completed here. If both sides
 * commit, MeterDedup absorbs the second.
 */
const parkUntilJoined = async (payload: MeterPayload): Promise<void> => {
  await writePending(payload);
  const late = await lookupIdentity(payload.requestId, true);
  if (!late) {
    if (!payload.primaryCommitted) metrics.addMetric('MeterUnjoined', MetricUnit.Count, 1);
    return;
  }
  const rateError = await commitJoinedSpend(late, payload);
  await ddb.send(
    new DeleteCommand({ TableName: PENDING_METER_TABLE, Key: { requestId: payload.requestId } }),
  );
  if (rateError) throw rateError;
};

/**
 * Books the request's spend rows, then its rate-bucket increment. Returns a
 * failed bucket write (including a transaction that keeps losing to
 * concurrent writes on the same bucket) instead of throwing it, so the
 * caller finishes its own writes (the PendingMeter park or delete) before
 * it fails the invocation for Lambda's retry. The retry is safe: the spend
 * rows are guarded by their markers and the bucket by its own.
 */
const commitJoinedSpend = async (
  identity: MeterIdentity,
  payload: MeterPayload,
): Promise<Error | undefined> => {
  const { principal } = identity;
  const baseModelId = stripCrisPrefix(payload.modelId);
  // Routing mode (e.g. `global`) is extracted BEFORE the prefix is stripped:
  // Global-routed traffic bills at AWS's distinct Global SKU rate, so the
  // mode must reach computeCost even though the spend TARGET stays keyed by
  // the bare model id (budgets are per-model regardless of routing).
  const routing = routingModeOf(payload.modelId);
  const pricing = await lookupPricing(baseModelId);
  const modelTarget = `model#${baseModelId}`;

  // Primary role-keyed rows (unchanged): a per-model row (always) and a
  // per-profile row (when an inference profile was used) so admins can
  // budget either dimension. A payload committed from the log's own ARN
  // already has them, so a later join writes only the lens rows. The
  // profile row adds to the rate bucket only when the model row did not.
  let ownsRateBucket = false;
  if (!payload.primaryCommitted) {
    ownsRateBucket = await upsertSpend(principal, modelTarget, payload, pricing, routing);
    if (payload.inferenceProfileArn) {
      const profileOwns = await upsertSpend(
        principal,
        `profile#${payload.inferenceProfileArn}`,
        payload,
        pricing,
        routing,
        undefined,
        ownsRateBucket,
      );
      ownsRateBucket ||= profileOwns;
    }
  }

  // Identity-lens rows (model target only): the per-identity view of the
  // same dollars so `sso-user#`/`sourceIdentity#` budgets meter + enforce.
  // Aggregates EXCLUDE these rows (they duplicate the primary row's spend).
  // No profile lens row — budgeting an identity on a specific inference
  // profile isn't a use case.
  // A lens whose own budget has rpm/tpm also gets the request in a bucket
  // under the lens principal, which is what enforcement reads for it.
  const lensBuckets: string[] = [];
  for (const lens of identityLensRows(identity)) {
    if (await upsertSpend(principal, modelTarget, payload, pricing, routing, lens)) {
      lensBuckets.push(lens.lensPrincipal);
    }
  }

  if (!RATE_COUNTERS_TABLE) return undefined;
  // shortcut: ownership is decided from this attempt's principal key. If a
  // failed bucket write is retried under the other key (the log ARN without
  // the role path first, the CloudTrail key on the retry) and that key's
  // budget has no rpm/tpm, the request is not counted. It needs a denied
  // GetRole, a missed first join and a failed bucket write together; upgrade
  // by carrying the primary row's key in the rate marker if it is seen.
  const buckets: Array<[string, string]> = [
    ...(ownsRateBucket ? [[principal, rateDedupKey(payload.requestId)] as [string, string]] : []),
    ...lensBuckets.map((lens) => [lens, lensRateDedupKey(lens, payload.requestId)] as [string, string]),
  ];
  // Every bucket is attempted; the first failure is returned for the retry,
  // which writes only the buckets still missing their marker.
  let failure: Error | undefined;
  for (const [owner, dedupId] of buckets) {
    try {
      await upsertRateBucket(owner, payload, dedupId);
    } catch (err) {
      logger.warn('rate-bucket write failed', {
        principal: owner,
        requestId: payload.requestId,
        err: (err as Error).message,
      });
      failure ??= err as Error;
    }
  }
  return failure;
};

/**
 * Given a joined identity, return the identity-lens descriptors whose spend
 * rows should be written alongside the primary role-keyed row. Pure +
 * exported so the contract (key shapes, issuerPrincipal) is unit-tested
 * without a full DDB harness — enforcement (G2) and the spend API/UI (G3)
 * depend on these exact shapes. `issuerPrincipal` is always the canonical
 * role principal, which enforcement attaches the deny to (scoped by
 * aws:userid / aws:SourceIdentity). A plain-role invocation (no ssoUser /
 * sourceIdentity) yields NO lens rows.
 */
export const identityLensRows = (identity: MeterIdentity): IdentityLens[] => {
  const rows: IdentityLens[] = [];
  if (identity.ssoUser) {
    rows.push({
      lensPrincipal: `principal#sso-user#${identity.ssoUser}`,
      identityLens: 'sso-user',
      issuerPrincipal: identity.principal,
    });
  }
  if (identity.sourceIdentity) {
    rows.push({
      lensPrincipal: `principal#sourceIdentity#${identity.sourceIdentity}`,
      identityLens: 'source-identity',
      issuerPrincipal: identity.principal,
    });
  }
  return rows;
};

/**
 * Approximates the DDB calls a single CWL-event invocation makes, so the
 * self-cost emitter can compute a per-invocation USD figure. Per log:
 *   - 1 read (lookupIdentity)
 *   - 1 read (lookupPricing) when joined
 *   - 1 write (writePending) when not joined
 *   - WRITES_PER_UPSERT per upsertSpend target (model row, plus profile row
 *     if a CRIS profile was used)
 * The numbers are an estimate, not bookkeeping — over-counting by a
 * small constant factor is preferable to under-counting because this
 * metric is meant to be a conservative cost ceiling.
 */
/** A transaction writes the marker and the row, and DynamoDB bills each transactional write twice. */
const WRITES_PER_UPSERT = 4;
const estimatedDdbCallsPerLog = (log: BedrockInvocationLog): { reads: number; writes: number } => {
  if (!hasUsage(log) || !log.requestId || !log.modelId) return { reads: 0, writes: 0 };
  // Identity lookup is unconditional. Assume joined → pricing lookup + 1
  // model-row write + (profile row write iff CRIS prefix present).
  const reads = 2;
  const profileWrite = log.inferenceProfileArn || /^arn:aws:bedrock:/.test(log.modelId) ? 1 : 0;
  const writes = (1 + profileWrite) * WRITES_PER_UPSERT;
  return { reads, writes };
};

export const handler = async (
  event: unknown,
  context?: Context,
): Promise<{ processed: number }> => {
  const startedAt = Date.now();
  let processed = 0;
  let ddbReads = 0;
  let ddbWrites = 0;
  // Logs that could not be metered. The handler fails after the rest of the
  // batch so Lambda retries the event and dead-letters it once the retries are
  // exhausted; replaying already-metered logs is a no-op (MeterDedup).
  let failed = 0;

  if (isCwlEvent(event)) {
    const logs = decodeCwlEvent(event);
    for (const log of logs) {
      try {
        await processInvocation(log);
        const est = estimatedDdbCallsPerLog(log);
        ddbReads += est.reads;
        ddbWrites += est.writes;
        processed++;
      } catch (err) {
        logger.error('processInvocation failed', {
          err: (err as Error).message,
          requestId: log.requestId,
          modelId: log.modelId,
          region: log.region,
          timestamp: log.timestamp,
        });
        failed++;
      }
    }
  } else if (isRemoteBedrockInvocationEvent(event)) {
    // Cross-region forwarded CWL message from a non-home metered
    // region's cwl-forwarder Lambda. Parse + process the same way
    // local CWL events do.
    try {
      const log = JSON.parse(event.detail.cwlMessage) as BedrockInvocationLog;
      await processInvocation(log);
      const est = estimatedDdbCallsPerLog(log);
      ddbReads += est.reads;
      ddbWrites += est.writes;
      processed++;
    } catch (err) {
      logger.error('remote bedrock-invocation processInvocation failed', {
        err: (err as Error).message,
        sourceRegion: event.detail.sourceRegion,
      });
      failed++;
    }
  } else if (isIdentityArrivedEvent(event)) {
    // Drain pending meter rows now that the identity is known.
    const { requestId, principal } = event.detail;
    let payload: MeterPayload | undefined;
    try {
      payload = await readPending(requestId);
    } catch (err) {
      logger.error('readPending failed during identity-arrived drain', {
        requestId,
        err: (err as Error).message,
      });
      // The pending row may be the only copy of the usage: keep it long
      // enough for a redrive from the metering DLQ, as a failed commit does.
      await extendPendingForRedrive(requestId);
      throw err;
    }
    ddbReads += 1; // readPending
    if (payload) {
      try {
        // The event carries only the principal string; re-read the full
        // IdentityCache row (which the identity-cache Lambda just wrote,
        // triggering this event) with a strongly consistent read, so the
        // Put is visible, and the drain path also emits the
        // sso-user/source-identity lens rows. Fall back to a
        // principal-only identity if the row is somehow gone (TTL race).
        const identity = (await lookupIdentity(requestId, true)) ?? { principal };
        ddbReads += 1; // identity re-lookup
        // A failed rate-bucket write comes back after every spend row is
        // booked; it fails the drain the same way, and the retry writes only
        // the bucket.
        const rateError = await commitJoinedSpend(identity, payload);
        if (rateError) throw rateError;
        ddbReads += 1; // pricing lookup
        ddbWrites += (payload.inferenceProfileArn ? 2 : 1) * WRITES_PER_UPSERT;
        processed++;
      } catch (err) {
        logger.error('commitJoinedSpend failed during identity-arrived drain', {
          requestId,
          err: (err as Error).message,
        });
        // The spend is not (fully) recorded and the pending row is the only
        // copy of the usage: keep it and fail the invocation, so Lambda's
        // async retries run the drain again and then the metering DLQ keeps
        // the event for a redrive. Push the row's TTL past the DLQ's
        // 14-day retention again so a redrive still finds it (best effort: the
        // failure may be DynamoDB itself). MeterDedup makes the re-commit of
        // any already-written row a no-op.
        await extendPendingForRedrive(requestId);
        throw err;
      }
      // The commit succeeded, or this requestId already has a MeterDedup
      // marker (commitOnce returns false) and the spend is already accounted
      // for. Either way the pending row is no longer useful.
      await ddb.send(new DeleteCommand({ TableName: PENDING_METER_TABLE, Key: { requestId } }));
      ddbWrites += 1;
    }
  } else {
    logger.warn('Unrecognized meter event shape', { keys: Object.keys((event ?? {}) as object) });
  }

  // Self-cost: emit MeterCostUSD with `Lambda=meter` dimension so the ops
  // dashboard can chart what BBG spends on itself per invocation.
  const durationMs = Date.now() - startedAt;
  void context; // remainingTimeInMillis is captured implicitly via wall-clock duration above
  recordSelfCost('meter', durationMs, getConfiguredMemoryMb(), {
    ddbReads,
    ddbWrites,
  });

  metrics.publishStoredMetrics();
  if (failed > 0) throw new Error(`meter failed to process ${failed} invocation log(s)`);
  return { processed };
};
import { IMAGE_GENERATION_PRICES } from '../pricing-refresher/published-pricing.js';
