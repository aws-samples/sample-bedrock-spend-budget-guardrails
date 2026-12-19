/**
 * Email-notification Lambda. Triggered by the same DynamoDB stream on
 * `RunningSpend` that drives enforcement, but on a separate event-source
 * mapping so notifications and enforcement run independently. Both run
 * for every row update; enforcement attaches a deny policy on breach,
 * this Lambda emails the human (when one's mapped) at threshold crossings
 * and on enforcement events.
 *
 * Notification rules:
 *   - At 50% / 80% / 100% of the tightest matching budget's limit, send
 *     a "heads-up" email to the Cognito user whose
 *     `custom:iam_principal` matches the breached principal. Track the
 *     last threshold notified on the row (`lastNotifiedThreshold`) so
 *     we don't re-send on every invocation.
 *   - When `enforcementPolicyArn` lands on the row (set by the
 *     enforcement Lambda), send a "your access has been blocked" email
 *     immediately, regardless of threshold tracking.
 *   - `action=alert` budgets fire the same threshold emails as
 *     `action=deny` ones — the only difference is whether enforcement
 *     also attaches a deny policy.
 *
 * Cognito reverse-lookup: in-memory cache, refreshed every 5 minutes per
 * Lambda execution context. We pull the user pool's full user list and
 * index by `custom:iam_principal`. Acceptable up to a few thousand users
 * (typical operator headcount); beyond that, switch to a dedicated DDB
 * table populated by the api/users handler.
 *
 * SES: requires `NOTIFY_SENDER_ADDRESS` env (operator-config-sourced) to
 * be a verified SES identity in the deploy region. Without it, the
 * Lambda logs a warning and exits cleanly.
 */
import { GetCommand, QueryCommand, ScanCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  CognitoIdentityProviderClient,
  ListUsersCommand,
  ListUsersInGroupCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { SESClient, SendEmailCommand } from '@aws-sdk/client-ses';
import { createHash } from 'node:crypto';
import { unmarshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBStreamEvent } from 'aws-lambda';
import { ddb } from '../shared/ddb.js';
import { logger, metrics, MetricUnit } from '../shared/powertools.js';
import { recordActivity } from '../shared/activity.js';
import { isClosedPeriod } from '../shared/period.js';
import { hasRateLimits, type RateLimitFields } from '../shared/rate-limits.js';
import {
  Threshold,
  blockThreshold,
  highestCrossedWarn,
  resolveThresholds,
} from '../shared/thresholds.js';
import { stampedBudgetTarget } from '../shared/policies.js';

const BUDGETS_TABLE = process.env.BUDGETS_TABLE!;
const RUNNING_SPEND_TABLE = process.env.RUNNING_SPEND_TABLE!;
const USER_POOL_ID = process.env.USER_POOL_ID!;
const SENDER = process.env.NOTIFY_SENDER_ADDRESS;
// ops mailbox for principals that map to no Cognito human (IAM
// roles, or IAM users with no operator account). Empty ⇒ legacy behavior
// (unmapped principals surface only via admin-watch, and only on enforcement).
const OPS_FALLBACK = process.env.NOTIFY_OPS_FALLBACK_ADDRESS ?? '';
const APP_URL = process.env.APP_URL ?? '';
const STAGE_PREFIX = process.env.STAGE_PREFIX ?? 'dev';
// The enforcement Lambda's timeout (set from infra/lib/enforcement-stack.ts).
// The invocation that stamps a row starts before the stamp is written and
// ends within this long, so a period still open this long after the stamp
// outlasts it.
const ENFORCEMENT_TIMEOUT_MS = Number(process.env.ENFORCEMENT_TIMEOUT_SECONDS ?? '30') * 1000;
// SES errors a retry cannot fix (an unverified or suppressed recipient, a bad
// sender setup). An enforcement email that fails this way is logged and
// counted, not retried.
const PERMANENT_SES_ERRORS = new Set([
  'MessageRejected',
  'MailFromDomainNotVerifiedException',
  'ConfigurationSetDoesNotExistException',
]);
const isPermanentSesError = (err: unknown): boolean =>
  PERMANENT_SES_ERRORS.has((err as { name?: string }).name ?? '');

/**
 * Stream sequence numbers are numeric strings that grow within a shard and
 * continue above it in its child shards. Anything else compares by equality.
 */
const seqAtOrAfter = (a: string, b: string): boolean =>
  /^\d+$/.test(a) && /^\d+$/.test(b) ? BigInt(a) >= BigInt(b) : a === b;

/** How a sent enforcement copy is recorded on the spend row, instead of the address. */
const recipientHash = (email: string): string =>
  createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 16);

/**
 * Attributes notify itself writes on a spend row. A stream record that
 * changes nothing else is notify's own write (a threshold claim or its
 * release, an enforcement-email record); handling it would only repeat the
 * record that caused it, so it is skipped.
 */
const NOTIFY_OWN_ATTRS = new Set([
  'lastNotifiedThreshold',
  'enforcementNotifiedSeq',
  'enforcementNotifiedTo',
  'rateAlertNotified',
]);

const changesOnlyNotifyAttrs = (
  oldImage: Record<string, unknown>,
  newImage: Record<string, unknown>,
): boolean => {
  for (const key of new Set([...Object.keys(oldImage), ...Object.keys(newImage)])) {
    if (NOTIFY_OWN_ATTRS.has(key)) continue;
    // Raw stream AttributeValues; a mismatch only means "handle it".
    if (JSON.stringify(oldImage[key]) !== JSON.stringify(newImage[key])) return false;
  }
  return true;
};

const ses = new SESClient({});
const cognito = new CognitoIdentityProviderClient({});

interface BudgetRow extends RateLimitFields {
  principal: string;
  target: string;
  limitUsd: number;
  action: 'deny' | 'alert';
  thresholds?: Threshold[];
  enabled: boolean;
}

interface SpendRow {
  principal: string;
  sk: string;
  spendUsd?: number;
  target?: string;
  period?: string;
  enforcementPolicyArn?: string;
  lastNotifiedThreshold?: number;
  /** Stream sequence number of the stamp record whose enforcement emails went out. */
  enforcementNotifiedSeq?: string;
  /** `<stamp sequence number>|<email>` for each enforcement copy already sent. */
  enforcementNotifiedTo?: Set<string>;
  prevEnforcementPolicyArn?: string;
  /** Stream sequence number of the record being handled (not persisted). */
  streamSequenceNumber?: string;
  /** When the record being handled was written, epoch ms (not persisted). */
  streamCreatedAtMs?: number;
  /** The threshold this record claimed and the value it replaced (not persisted). */
  thresholdClaim?: { threshold: number; previous?: number };
  /** BBG-RATELIMITS — what triggered the active enforcement. */
  enforcementReason?: 'usd' | 'rpm' | 'tpm';
  /** BBG-RATELIMITS — value/limit/window snapshot at deny time. */
  enforcementMetric?: { value: number; limit: number; windowSeconds?: number };
  /** identity-lens rows (per-identity view of a role's spend). */
  identityLens?: 'sso-user' | 'source-identity';
  /** Set by enforcement when an alert budget's rpm/tpm limit is reached (no deny). */
  rateAlertReason?: 'rpm' | 'tpm';
  /** Value/limit/window snapshot of that rate breach. */
  rateAlertMetric?: { value: number; limit: number; windowSeconds?: number };
  /** Claimed by notify before it sends the rate alert email. */
  rateAlertNotified?: boolean;
}

/**
 * Threshold-floor sentinel used when the user has explicitly disabled
 * all warn-emails (or had all 3 legacy toggles off). Any threshold ≤
 * 100 fails `crossedPct >= floor` since 101 > any threshold.
 */
const THRESHOLD_NEVER = 101;

/**
 * Compat-derive a threshold floor from the legacy 3-toggle ladder. Used
 * when `custom:notify_pct_floor` is missing on a user — keeps
 * pre-users behaving the same way they did before.
 *
 * Mapping: floor = the lowest still-enabled bucket. All-disabled →
 * THRESHOLD_NEVER.
 */
const deriveLegacyFloor = (
  t50: boolean,
  t80: boolean,
  t100: boolean,
): number => {
  if (t50) return 50;
  if (t80) return 80;
  if (t100) return 100;
  return THRESHOLD_NEVER;
};

/**
 * Parse the `custom:notify_pct_floor` attribute. Returns
 * undefined if missing or invalid (caller falls back to the legacy
 * 3-toggle derivation).
 */
const parseFloor = (raw: string | undefined): number | undefined => {
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > THRESHOLD_NEVER) return undefined;
  return n;
};

/**
 * Per-user notification preferences. The four threshold/enforcement
 * channels default to opt-in (missing = enabled) so a user who hasn't
 * touched their settings still gets the same emails they would have
 * before this feature shipped. The admin-watch channel defaults to
 * opt-out (admins explicitly subscribe).
 */
interface NotifyPrefs {
  /**
   * Lowest budget-threshold percentage that should trigger an email to
   * this user. A budget warn-threshold at `crossedPct` emails the user
   * iff `crossedPct >= thresholdFloor`. `THRESHOLD_NEVER` (101) opts
   * out of all warn emails entirely; enforcement emails are still
   * controlled by `enforcement` below.
   */
  thresholdFloor: number;
  enforcement: boolean;
  /** Opt-in to "watch all enforcement events". Only honored for Admins. */
  adminWatch: boolean;
}

interface UserCacheEntry {
  email: string;
  username?: string;
  prefs: NotifyPrefs;
}

/**
 * In-memory cache: principal-key → { email, prefs }. Refreshed every
 * CACHE_TTL_MS. Keyed by `principal#<arn>` to match the spend-row
 * principal exactly.
 *
 * Plus a parallel list of admin-watch subscribers — Admins-group users
 * who have set `custom:notify_admin_watch = 'true'`. Used to
 * fan out enforcement-just-fired emails to oncall admins regardless of
 * whose principal triggered the breach.
 */
let cacheBuiltAt = 0;
const principalToUser = new Map<string, UserCacheEntry>();
// secondary index email(lowercased) → user, so SSO/identity-lens
// budgets keyed `principal#sso-user#<email>` can resolve the person even
// though they have no `custom:iam_principal` ARN mapping.
const emailToUser = new Map<string, UserCacheEntry>();
let adminWatchEmails: string[] = [];
const CACHE_TTL_MS = 5 * 60 * 1000;

/** Cognito stores 'true'/'false' as strings; missing → opt-in. */
const parsePref = (raw: string | undefined): boolean => raw !== 'false';
/** Stricter parse: missing → opt-OUT. Used for the admin-watch flag. */
const parseOptIn = (raw: string | undefined): boolean => raw === 'true';

const refreshPrincipalEmailMap = async (): Promise<void> => {
  if (Date.now() - cacheBuiltAt < CACHE_TTL_MS) return;
  principalToUser.clear();
  emailToUser.clear();
  // Build the admin-username set first so we can flag user-cache rows
  // and also build the admin-watch fan-out list in one pass.
  const adminUsernames = new Set<string>();
  let groupToken: string | undefined;
  do {
    const g = await cognito
      .send(
        new ListUsersInGroupCommand({
          UserPoolId: USER_POOL_ID,
          GroupName: 'Admins',
          Limit: 60,
          NextToken: groupToken,
        }),
      )
      .catch((err) => {
        // If the Admins group doesn't exist yet (fresh pool), treat
        // as no admins. Other errors propagate.
        if ((err as { name?: string }).name === 'ResourceNotFoundException') return undefined;
        throw err;
      });
    if (!g) break;
    for (const u of g.Users ?? []) if (u.Username) adminUsernames.add(u.Username);
    groupToken = g.NextToken;
  } while (groupToken);

  const watchEmails: string[] = [];
  let token: string | undefined;
  do {
    const r = await cognito.send(
      new ListUsersCommand({
        UserPoolId: USER_POOL_ID,
        Limit: 60,
        PaginationToken: token,
      }),
    );
    for (const u of r.Users ?? []) {
      const attr = (name: string) =>
        u.Attributes?.find((a) => a.Name === name)?.Value;
      const arn = attr('custom:iam_principal');
      const email = attr('email');
      const verified = attr('email_verified') === 'true';
      const adminWatch = parseOptIn(attr('custom:notify_admin_watch'));
      const isAdmin = u.Username ? adminUsernames.has(u.Username) : false;

      // Admin-watch fan-out: any Admins-group user with the flag on.
      // Admins don't need a custom:iam_principal mapping for this; they
      // just need a verified email.
      if (isAdmin && adminWatch && email && verified) {
        watchEmails.push(email);
      }

      // Need a verified email to notify anyone. An IAM ARN mapping is
      // optional: SSO/identity-lens users are keyed only by email.
      if (!email || !verified) continue;
      const explicitFloor = parseFloor(attr('custom:notify_pct_floor'));
      const thresholdFloor =
        explicitFloor ??
        deriveLegacyFloor(
          parsePref(attr('custom:notify_50pct')),
          parsePref(attr('custom:notify_80pct')),
          parsePref(attr('custom:notify_100pct')),
        );
      const entry: UserCacheEntry = {
        email,
        username: u.Username,
        prefs: {
          thresholdFloor,
          enforcement: parsePref(attr('custom:notify_enforcement')),
          adminWatch: adminWatch,
        },
      };
      if (arn) principalToUser.set(`principal#${arn}`, entry);
      // index by lowercased email so SSO lens rows can resolve.
      emailToUser.set(email.toLowerCase(), entry);
    }
    token = r.PaginationToken;
  } while (token);

  adminWatchEmails = [...new Set(watchEmails)];
  cacheBuiltAt = Date.now();
  logger.info('refreshed notification cache', {
    principals: principalToUser.size,
    adminWatchSubscribers: adminWatchEmails.length,
  });
};

/** `principal#sso-user#<email>` → `<email>` (lowercased); undefined otherwise. */
const ssoEmailFromPrincipal = (principalKey: string): string | undefined => {
  const m = /^principal#sso-user#(.+)$/.exec(principalKey);
  return m ? m[1].toLowerCase() : undefined;
};

const userFor = async (principalKey: string): Promise<UserCacheEntry | undefined> => {
  await refreshPrincipalEmailMap();
  const direct = principalToUser.get(principalKey);
  if (direct) return direct;
  // an SSO identity-lens budget (`principal#sso-user#<email>`) has no
  // IAM-ARN mapping — resolve the person by their SSO email instead.
  const ssoEmail = ssoEmailFromPrincipal(principalKey);
  return ssoEmail ? emailToUser.get(ssoEmail) : undefined;
};

const getAdminWatchEmails = async (): Promise<string[]> => {
  await refreshPrincipalEmailMap();
  return adminWatchEmails;
};

const fetchBudget = async (principal: string, target: string): Promise<BudgetRow | undefined> => {
  const r = await ddb.send(
    new GetCommand({ TableName: BUDGETS_TABLE, Key: { principal, target } }),
  );
  return r.Item as BudgetRow | undefined;
};

/**
 * The budget a spend row is reported against, out of the pair enforcement
 * evaluates: the enabled exact-target budget with a dollar limit, else the
 * enabled `<dimension>#*` wildcard with one. For an rpm/tpm deny
 * (`allowRateOnly`), a rate-only budget (`limitUsd` 0) counts too.
 * shortcut: when both budgets have a dollar limit and the wildcard is the
 * one that fired, the email still cites the exact budget's limit; upgrade by
 * having enforcement stamp the breached budget's target on the row.
 */
const fetchMatchingBudget = async (
  principal: string,
  target: string,
  allowRateOnly: boolean,
): Promise<BudgetRow | undefined> => {
  const wildcard = `${target.split('#')[0]}#*`;
  const [exact, wild] = await Promise.all([
    fetchBudget(principal, target),
    fetchBudget(principal, wildcard),
  ]);
  return [exact, wild].find(
    (b) => b?.enabled && (b.limitUsd > 0 || (allowRateOnly && hasRateLimits(b))),
  );
};


interface SendArgs {
  toEmail: string;
  subject: string;
  bodyText: string;
}

const sendEmail = async ({ toEmail, subject, bodyText }: SendArgs): Promise<void> => {
  if (!SENDER) {
    logger.warn('NOTIFY_SENDER_ADDRESS not set; skipping email', { toEmail, subject });
    return;
  }
  await ses.send(
    new SendEmailCommand({
      Source: SENDER,
      Destination: { ToAddresses: [toEmail] },
      Message: {
        Subject: { Data: subject, Charset: 'UTF-8' },
        Body: { Text: { Data: bodyText, Charset: 'UTF-8' } },
      },
    }),
  );
  metrics.addMetric('NotifyEmailsSent', MetricUnit.Count, 1);
  logger.info('email sent', { toEmail, subject });
};

const formatTarget = (target: string): string => {
  if (target.startsWith('model#')) return target.slice('model#'.length);
  if (target.startsWith('profile#')) {
    const tail = target.slice('profile#'.length).split('/').slice(-1)[0];
    return `inference profile ${tail}`;
  }
  return target;
};

/**
 * one-line description of what tripped an enforcement, shared by the
 * admin-watch and ops-fallback channels. Mirrors the USD/RPM/TPM branching
 * used in the user-self enforcement copy.
 */
const enforcementTriggerLine = (
  row: SpendRow,
  limitUsd: number,
  pct: number,
  spendUsd: number | undefined = row.spendUsd,
): string => {
  const reason = row.enforcementReason ?? 'usd';
  const metric = row.enforcementMetric;
  if (reason === 'rpm' && metric) {
    return `  Trigger:   RPM rate limit — ${metric.value} requests in ${metric.windowSeconds ?? 60}s ≥ ${metric.limit} (likely runaway loop)\n`;
  }
  if (reason === 'tpm' && metric) {
    return `  Trigger:   TPM rate limit — ${metric.value} tokens in ${metric.windowSeconds ?? 60}s ≥ ${metric.limit}\n`;
  }
  const spend = typeof spendUsd === 'number' ? `$${spendUsd.toFixed(4)}` : '$0';
  return `  Trigger:   USD spend ${spend} of $${limitUsd.toFixed(4)} (${pct.toFixed(0)}%)\n`;
};

/**
 * Undo a record's threshold claim (see handleSpendRow) when handling it
 * failed after the claim: put lastNotifiedThreshold back to the value the
 * claim replaced, unless a later record has already moved it past this
 * threshold.
 */
const releaseThresholdClaim = async (
  row: SpendRow,
  { threshold, previous }: { threshold: number; previous?: number },
): Promise<void> => {
  await ddb
    .send(
      new UpdateCommand({
        TableName: RUNNING_SPEND_TABLE,
        Key: { principal: row.principal, sk: row.sk },
        UpdateExpression:
          previous === undefined ? 'REMOVE lastNotifiedThreshold' : 'SET lastNotifiedThreshold = :p',
        ConditionExpression: 'lastNotifiedThreshold = :t',
        ExpressionAttributeValues: {
          ':t': threshold,
          ...(previous === undefined ? {} : { ':p': previous }),
        },
      }),
    )
    .catch((err) => {
      if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
    });
};

/**
 * One or more copies of an enforcement email (user-self, admin-watch,
 * ops-fallback) could not be sent for a reason a retry can fix (throttling,
 * a 5xx). Thrown by handleSpendRow only after every channel has been
 * attempted, so one recipient's SES failure doesn't cancel the others; the
 * handler fails the invocation so the stream redelivers the record.
 */
class EnforcementEmailError extends AggregateError {}

/**
 * Alert email for an alert budget's rpm/tpm breach. Enforcement marks the
 * row (rateAlertReason) once per period instead of denying. notify claims
 * rateAlertNotified before the send, so one record sends it, and gives the
 * claim back when the send fails for a reason a retry can fix, so the row's
 * next metered write tries again. It goes to the mapped user when they get
 * budget-warning emails at all (threshold floor 100 or lower), else to the
 * ops fallback mailbox for a principal with no mapped user.
 */
const handleRateAlert = async (row: SpendRow): Promise<void> => {
  const reason = row.rateAlertReason;
  const metric = row.rateAlertMetric;
  if (!reason || !metric || row.rateAlertNotified) return;
  const claimed = await ddb
    .send(
      new UpdateCommand({
        TableName: RUNNING_SPEND_TABLE,
        Key: { principal: row.principal, sk: row.sk },
        UpdateExpression: 'SET rateAlertNotified = :t',
        ConditionExpression: 'attribute_exists(rateAlertReason) AND attribute_not_exists(rateAlertNotified)',
        ExpressionAttributeValues: { ':t': true },
        ReturnValues: 'ALL_NEW',
      }),
    )
    .then(
      (out) => ({ denied: Boolean(row.enforcementPolicyArn || out.Attributes?.enforcementPolicyArn) }),
      (err) => {
        if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
        return undefined;
      },
    );
  if (!claimed) return;
  // A row with a deny on it (in this record's image or on the live row the
  // claim returned) gets the "access blocked" email; an alert saying no deny
  // was attached would contradict it. The claim is kept, so the alert is
  // dropped for this row, not sent later when the deny is released.
  if (claimed.denied) {
    logger.info('rate alert skipped: the row has a deny on it', { principal: row.principal, sk: row.sk });
    return;
  }

  try {
    const user = await userFor(row.principal);
    const friendlyTarget = formatTarget(row.target ?? '');
    const window = metric.windowSeconds ?? 60;
    const what = reason === 'tpm' ? 'token throughput' : 'request rate';
    const kind = reason === 'tpm' ? 'token rate' : 'rate limit';
    const measured =
      reason === 'tpm'
        ? `  Tokens:   ${metric.value} in the last ${window}s (input + output combined)\n`
        : `  Requests: ${metric.value} in the last ${window}s\n`;
    const facts =
      measured + `  Limit:    ${metric.limit} in the same window\n` + `  Principal: ${row.principal}\n`;
    const note =
      `This budget's rate limit is alert-only: reaching it attaches no deny policy. ` +
      `This email is sent once per model or profile per budget period.`;
    if (user) {
      if (user.prefs.thresholdFloor > 100) {
        logger.info('user opted out of budget-warning emails; rate alert skipped', { principal: row.principal });
        metrics.addMetric('NotifyOptedOut', MetricUnit.Count, 1);
        return;
      }
      const appLink = APP_URL ? `\n\nView details: ${APP_URL}/me/spend` : '';
      await sendEmail({
        toEmail: user.email,
        subject: `[BBG ${STAGE_PREFIX}] Bedrock ${kind} reached (alert only): ${friendlyTarget}`,
        bodyText:
          `Your Bedrock ${what} on ${friendlyTarget} reached the configured limit:\n\n` +
          `${facts}\n${note}${appLink}`,
      });
      metrics.addMetric('NotifyThreshold', MetricUnit.Count, 1);
      return;
    }
    metrics.addMetric('NotifyUnmappedPrincipal', MetricUnit.Count, 1);
    if (!OPS_FALLBACK || row.identityLens) return;
    const adminLink = APP_URL ? `\n\nReview on the Budgets page: ${APP_URL}/budgets` : '';
    await sendEmail({
      toEmail: OPS_FALLBACK,
      subject: `[BBG ${STAGE_PREFIX}] [ops] Bedrock ${kind} reached (alert only): ${friendlyTarget} — ${row.principal}`,
      bodyText:
        `An alert-only budget's ${what} limit was reached by a principal with no mapped ` +
        `operator account, so no user-self email was sent. Routed to the ops fallback mailbox.\n\n` +
        `  Target:    ${friendlyTarget}\n${facts}  Period:    ${row.period ?? ''}\n\n${note}${adminLink}`,
    });
    metrics.addMetric('NotifyOpsFallback', MetricUnit.Count, 1);
  } catch (err) {
    if (!isPermanentSesError(err)) {
      await ddb
        .send(
          new UpdateCommand({
            TableName: RUNNING_SPEND_TABLE,
            Key: { principal: row.principal, sk: row.sk },
            UpdateExpression: 'REMOVE rateAlertNotified',
            ConditionExpression: 'rateAlertNotified = :t',
            ExpressionAttributeValues: { ':t': true },
          }),
        )
        .catch((releaseErr: unknown) => {
          logger.warn('could not release the rate alert claim after a failure', {
            principal: row.principal,
            sk: row.sk,
            err: (releaseErr as Error).message,
          });
        });
    }
    throw err;
  }
};

const handleSpendRow = async (row: SpendRow): Promise<void> => {
  if (!row.target || row.target === 'model#*' || row.target === 'profile#*') return;
  // Already enforced (enforcementPolicyArn on both images): the "access
  // blocked" email went out with the stamp record, so a threshold warning
  // ("Once you reach 100%, BBG will automatically attach a deny policy")
  // would contradict it, and there is nothing else to send. A rate-limit
  // (rpm/tpm) deny can stamp the row at any spend band, so spend metered
  // afterwards may still cross a warn threshold the latch hasn't recorded.
  if (row.enforcementPolicyArn && row.prevEnforcementPolicyArn) return;
  // identity-lens rows (`principal#sso-user#<email>`) mirror the
  // primary role row's dollars but represent the *individual* SSO user. We
  // now process them so the person gets their own budget email at their SSO
  // address (resolved via userFor's email index), instead of only the role's
  // mapped human. The lens row is used for the USER-SELF channel only — the
  // ADMIN-WATCH fan-out is suppressed below for lens rows so the role row's
  // admin copy isn't duplicated (see the `!row.identityLens` guard).

  // Enforcement-just-fired detection: enforcementPolicyArn newly present
  // on the row (was absent in the previous image). Always email,
  // independently of the threshold cadence, unless the period can close
  // before the stamping invocation ends: enforcement then takes its stamp
  // back without attaching the deny, and any deny it does attach is
  // released by the rollover moments later. Measured from when the stamp
  // was written (the stream record's creation time, rounded down to the
  // second), so a stamp notify reads late is still announced.
  const stampRecord = Boolean(row.enforcementPolicyArn) && !row.prevEnforcementPolicyArn;
  const stampedAtMs = row.streamCreatedAtMs ?? Date.now();
  const stampOutlivesPeriod =
    stampRecord &&
    Boolean(row.period) &&
    isClosedPeriod(row.period!, new Date(stampedAtMs + 1000 + ENFORCEMENT_TIMEOUT_MS));
  if (stampOutlivesPeriod) {
    logger.info('deny stamped at the period end; not announcing it', {
      principal: row.principal,
      sk: row.sk,
      period: row.period,
    });
  }
  const enforcementJustFired = stampRecord && !stampOutlivesPeriod;
  // An rpm/tpm deny can come from a rate-only budget (limitUsd 0), and on a
  // row with no priced spend (an unpriced model).
  const rateDeny =
    enforcementJustFired &&
    (row.enforcementReason === 'rpm' || row.enforcementReason === 'tpm') &&
    Boolean(row.enforcementMetric);
  const spendUsd = row.spendUsd ?? 0;
  if (spendUsd <= 0 && !rateDeny) return;

  const budget = await fetchMatchingBudget(row.principal, row.target, rateDeny);
  if (!budget) return;

  // A rate-only budget has no dollar thresholds.
  const dollarBudget = budget.limitUsd > 0;
  const thresholds = resolveThresholds(budget);
  const pct = dollarBudget ? (spendUsd / budget.limitUsd) * 100 : 0;
  const blockTh = blockThreshold(thresholds);

  const threshold = dollarBudget
    ? highestCrossedWarn(pct, thresholds, row.lastNotifiedThreshold ?? 0)
    : null;

  if (!threshold && !enforcementJustFired) return;

  // A retried stream batch re-delivers the stamp record with the same
  // images and sequence number. Each enforcement copy that goes out is
  // recorded on the row as `<sequence number>|<recipient hash>`
  // (enforcementNotifiedTo), and once all have gone the sequence number
  // itself (enforcementNotifiedSeq); a re-delivery skips what was sent.
  const alreadySent = new Set<string>();
  // This stamp's own entries, removed from the row once all copies have gone.
  const ownEntries = new Set<string>();
  if (enforcementJustFired && row.streamSequenceNumber) {
    const current = await ddb.send(
      new GetCommand({
        TableName: RUNNING_SPEND_TABLE,
        Key: { principal: row.principal, sk: row.sk },
        ProjectionExpression: 'enforcementPolicyArn, enforcementNotifiedSeq, enforcementNotifiedTo',
        ConsistentRead: true,
      }),
    );
    const item = current.Item as SpendRow | undefined;
    // Done for this stamp, or for a later stamp of the same row (a release
    // and re-stamp in one batch): the later stamp's email describes the
    // deny now in place, and its sequence number must not be overwritten.
    if (item?.enforcementNotifiedSeq && seqAtOrAfter(item.enforcementNotifiedSeq, row.streamSequenceNumber)) {
      logger.info('enforcement emails already sent for this stamp; skipping', {
        principal: row.principal,
        sk: row.sk,
      });
      return;
    }
    // Released (by an admin, the rollover, or enforcement itself at the
    // period end) since the stamp: the deny is no longer attached.
    if (item?.enforcementPolicyArn !== row.enforcementPolicyArn) {
      logger.info('stamp no longer on the row; not announcing it', {
        principal: row.principal,
        sk: row.sk,
      });
      return;
    }
    const prefix = `${row.streamSequenceNumber}|`;
    for (const entry of item?.enforcementNotifiedTo ?? []) {
      if (!entry.startsWith(prefix)) continue;
      alreadySent.add(entry.slice(prefix.length));
      ownEntries.add(entry);
    }
  }

  // Resolved before the threshold claim below, so a Cognito failure leaves
  // the threshold unclaimed for the row's next spend update.
  const user = await userFor(row.principal);

  // Claim the threshold on the row before announcing it. Each stream record
  // carries the image taken at write time, so several records for the same
  // row (in one batch or across batches) can all predate the latch; the
  // conditional write lets exactly one of them send the threshold email.
  // Claimed regardless of whether an email ends up going (opt-out, no mapped
  // user), which keeps the Lambda idempotent against retries. If handling
  // fails after the claim, the handler gives it back (releaseThresholdClaim)
  // so the next spend update tries again; a timeout or crash between the
  // claim and the send loses that threshold's email.
  if (threshold && !enforcementJustFired) {
    const claim = await ddb
      .send(
        new UpdateCommand({
          TableName: RUNNING_SPEND_TABLE,
          Key: { principal: row.principal, sk: row.sk },
          UpdateExpression: 'SET lastNotifiedThreshold = :t',
          ConditionExpression:
            'attribute_not_exists(lastNotifiedThreshold) OR lastNotifiedThreshold < :t',
          ExpressionAttributeValues: { ':t': threshold },
          ReturnValues: 'UPDATED_OLD',
        }),
      )
      .then(
        (out) => ({
          threshold,
          previous: out.Attributes?.lastNotifiedThreshold as number | undefined,
        }),
        (err) => {
          if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
          return undefined;
        },
      );
    if (!claim) return;
    row.thresholdClaim = claim;
  }

  // record the threshold crossing on the principal's activity
  // timeline (the enforcement-applied event is recorded by the enforcement
  // Lambda itself; here we capture the warning-threshold crossings that
  // don't necessarily attach a deny). Best-effort; never blocks the email.
  // Recorded by the record that won the threshold claim, once its email
  // (if any) has gone, so a claim given back after a failed send is
  // recorded by the record that wins it next, not twice. A send SES
  // rejects for good keeps the claim, so that record records it. A stamp
  // record never claims a threshold and sends no warning, and enforcement
  // records its own `enforcement.applied` entry.
  const recordThresholdCrossing = async (): Promise<void> => {
    if (!threshold || enforcementJustFired) return;
    await recordActivity({
      principal: row.principal,
      type: 'threshold.warning',
      summary: `Spend crossed ${threshold}% of budget for ${formatTarget(row.target ?? '')} (${Math.round(pct)}% used)`,
      detail: { target: row.target, thresholdPct: threshold, usedPct: Math.round(pct), spendUsd: row.spendUsd },
    });
  };
  const sendThresholdEmail = async (args: SendArgs): Promise<void> => {
    try {
      await sendEmail(args);
    } catch (err) {
      if (isPermanentSesError(err)) await recordThresholdCrossing();
      throw err;
    }
  };

  const friendlyTarget = formatTarget(row.target);
  const period = row.period ?? '';
  const appLink = APP_URL ? `\n\nView details: ${APP_URL}/me/spend` : '';
  const adminLink = APP_URL ? `\n\nReview on the Budgets page: ${APP_URL}/budgets` : '';
  // An all-models / all-profiles deny is stamped with the principal's spend
  // summed over the dimension (enforcementMetric); this row's own spend and
  // model are only part of it, and the deny covers every model.
  const wildDeny =
    enforcementJustFired &&
    !rateDeny &&
    Boolean(row.enforcementMetric) &&
    (stampedBudgetTarget(row) ?? '').endsWith('#*');
  const denyTarget = wildDeny
    ? (row.target ?? '').startsWith('profile#')
      ? 'all inference profiles'
      : 'all models'
    : friendlyTarget;
  const denySpend = wildDeny ? row.enforcementMetric!.value : spendUsd;
  const denyLimit = wildDeny ? row.enforcementMetric!.limit : budget.limitUsd;
  const denyPct = wildDeny && denyLimit > 0 ? (denySpend / denyLimit) * 100 : pct;

  // Track who we've already emailed for this event to prevent dupes
  // (e.g. an admin who is also the offending principal shouldn't get
  // both copies of the enforcement email).
  const sentTo = new Set<string>();
  // Enforcement-email send failures a retry can fix, rethrown once every
  // channel has run.
  const enforcementSendErrors: unknown[] = [];

  // Sends one enforcement copy unless a re-delivery of this stamp record
  // already did, and records it on the row for the next re-delivery.
  const sendEnforcementEmail = async (args: SendArgs, metric: string): Promise<void> => {
    const key = args.toEmail.toLowerCase();
    const recipient = recipientHash(key);
    if (alreadySent.has(recipient)) {
      sentTo.add(key);
      return;
    }
    try {
      await sendEmail(args);
    } catch (err) {
      if (!isPermanentSesError(err)) {
        enforcementSendErrors.push(err);
        return;
      }
      logger.error('enforcement email rejected by SES; not retrying', {
        principal: row.principal,
        sk: row.sk,
        toEmail: args.toEmail,
        err: (err as Error).message,
      });
      metrics.addMetric('NotifyError', MetricUnit.Count, 1);
      return;
    }
    metrics.addMetric(metric, MetricUnit.Count, 1);
    sentTo.add(key);
    if (!row.streamSequenceNumber) return;
    const entry = `${row.streamSequenceNumber}|${recipient}`;
    // Best effort: if this write fails and the record is re-delivered, this
    // recipient gets a second copy. Only an entry that was written is
    // deleted by the final write, so that write never names a set that
    // isn't there.
    await ddb
      .send(
        new UpdateCommand({
          TableName: RUNNING_SPEND_TABLE,
          Key: { principal: row.principal, sk: row.sk },
          UpdateExpression: 'ADD enforcementNotifiedTo :e',
          ConditionExpression: 'enforcementPolicyArn = :a',
          ExpressionAttributeValues: {
            ':e': new Set([entry]),
            ':a': row.enforcementPolicyArn,
          },
        }),
      )
      .then(() => {
        ownEntries.add(entry);
      })
      .catch((recordErr: unknown) => {
        if ((recordErr as { name?: string }).name === 'ConditionalCheckFailedException') return;
        logger.warn('could not record a sent enforcement email', {
          principal: row.principal,
          sk: row.sk,
          err: (recordErr as Error).message,
        });
      });
  };

  // ---------- USER-SELF channel ----------
  if (user) {
    const prefs = user.prefs;
    let userOptedIn = false;
    if (enforcementJustFired) {
      userOptedIn = prefs.enforcement;
      if (!userOptedIn) {
        logger.info('user opted out of enforcement emails', { principal: row.principal });
        metrics.addMetric('NotifyOptedOut', MetricUnit.Count, 1);
      }
    } else if (threshold) {
      userOptedIn = threshold >= prefs.thresholdFloor;
      if (!userOptedIn) {
        logger.info('user threshold below floor; skipping', {
          principal: row.principal,
          threshold,
          floor: prefs.thresholdFloor,
        });
        metrics.addMetric('NotifyOptedOut', MetricUnit.Count, 1);
      }
    }

    if (userOptedIn) {
      if (enforcementJustFired) {
        // BBG-RATELIMITS — branch the email body based on the reason
        // stamped on the spend row. USD is the default for legacy /
        // unset rows.
        const reason = row.enforcementReason ?? 'usd';
        const metric = row.enforcementMetric;
        let subject: string;
        let bodyText: string;
        if (reason === 'rpm' && metric) {
          subject = `[BBG ${STAGE_PREFIX}] Bedrock access blocked (rate limit): ${friendlyTarget}`;
          bodyText =
            `Your Bedrock access on ${friendlyTarget} has been blocked because your ` +
            `request rate exceeded the configured limit:\n\n` +
            `  Requests: ${metric.value} in the last ${metric.windowSeconds ?? 60}s\n` +
            `  Limit:    ${metric.limit} in the same window\n` +
            `  Principal: ${row.principal}\n\n` +
            `An IAM deny policy has been attached to your principal. Future Bedrock ` +
            `invocations against this target will fail with AccessDeniedException ` +
            `until an admin releases the budget.\n\n` +
            `This usually means a runaway agent loop or unintended retry storm. ` +
            `Investigate the calling code before requesting a release.${appLink}`;
        } else if (reason === 'tpm' && metric) {
          subject = `[BBG ${STAGE_PREFIX}] Bedrock access blocked (token rate): ${friendlyTarget}`;
          bodyText =
            `Your Bedrock access on ${friendlyTarget} has been blocked because your ` +
            `token throughput exceeded the configured limit:\n\n` +
            `  Tokens:   ${metric.value} in the last ${metric.windowSeconds ?? 60}s ` +
            `(input + output combined)\n` +
            `  Limit:    ${metric.limit} in the same window\n` +
            `  Principal: ${row.principal}\n\n` +
            `An IAM deny policy has been attached to your principal. Future Bedrock ` +
            `invocations against this target will fail with AccessDeniedException ` +
            `until an admin releases the budget.\n\n` +
            `This usually means an oversized prompt-caching loop or context-stuffing ` +
            `agent. Investigate before requesting a release.${appLink}`;
        } else {
          // Default USD-breach copy (legacy behavior).
          subject = `[BBG ${STAGE_PREFIX}] Bedrock access blocked: ${denyTarget}`;
          bodyText =
            `Your Bedrock spend on ${denyTarget} reached $${denySpend.toFixed(4)} ` +
            `against a budget of $${denyLimit.toFixed(4)} (${denyPct.toFixed(0)}%) ` +
            `for the period ${period}.\n\n` +
            `An IAM deny policy has been attached to your principal:\n  ${row.principal}\n\n` +
            `Future Bedrock invocations against this target will fail with AccessDeniedException ` +
            `until the next budget period rolls over (the 1st of the next month UTC).\n\n` +
            `If you need access restored sooner, ask an admin to release the budget on the ` +
            `Budgets page.${appLink}`;
        }
        await sendEnforcementEmail({ toEmail: user.email, subject, bodyText }, 'NotifyEnforcement');
      } else if (threshold) {
        const willBlock = blockTh && blockTh.at >= threshold;
        const action = willBlock
          ? `Once you reach ${blockTh.at}%, BBG will automatically attach a deny policy and your Bedrock invocations will fail until the next budget period.`
          : `This is an alert-only budget (no automatic deny). Spend will keep accumulating; reach out to an admin if you need a hard cap.`;
        await sendThresholdEmail({
          toEmail: user.email,
          subject: `[BBG ${STAGE_PREFIX}] ${threshold}% of your ${friendlyTarget} budget used`,
          bodyText:
            `Your Bedrock spend on ${friendlyTarget} has reached $${spendUsd.toFixed(4)} ` +
            `(${pct.toFixed(0)}% of the $${budget.limitUsd.toFixed(4)} budget) for ${period}.\n\n` +
            `${action}${appLink}`,
        });
        metrics.addMetric('NotifyThreshold', MetricUnit.Count, 1);
        sentTo.add(user.email.toLowerCase());
      }
    }
  } else {
    logger.info('no Cognito user matches principal; user-self email skipped', {
      principal: row.principal,
    });
    metrics.addMetric('NotifyUnmappedPrincipal', MetricUnit.Count, 1);
  }

  // ---------- ADMIN-WATCH channel (enforcement only) ----------
  // Fan out to every Admins-group user with custom:notify_admin_watch = 'true'.
  // Only on enforcement-just-fired events; threshold pings are noise at the
  // org scale.
  // skip for identity-lens rows — the primary role row fires the
  // admin-watch copy for the same dollars, so emitting it again here would
  // double-send. The lens row only drives the per-SSO-user self email above.
  if (enforcementJustFired && !row.identityLens) {
    const watchers = await getAdminWatchEmails();
    // BBG-RATELIMITS — annotate the admin-watch body with the
    // enforcement reason so on-call admins know whether to investigate
    // a runaway loop (rate-triggered) or a budget overrun (USD).
    const reason = row.enforcementReason ?? 'usd';
    const triggerLine = enforcementTriggerLine(row, denyLimit, denyPct, wildDeny ? denySpend : row.spendUsd);
    for (const watcherEmail of watchers) {
      if (sentTo.has(watcherEmail.toLowerCase())) continue;
      await sendEnforcementEmail(
        {
          toEmail: watcherEmail,
          subject: `[BBG ${STAGE_PREFIX}] [admin] Enforcement (${reason}): ${denyTarget} on ${row.principal}`,
          bodyText:
            `Enforcement just fired on a budget you're subscribed to as an admin watcher.\n\n` +
            `  Principal: ${row.principal}\n` +
            `  Target:    ${friendlyTarget}\n` +
            triggerLine +
            `  Period:    ${period}\n` +
            `  Policy:    ${row.enforcementPolicyArn ?? '(missing)'}\n\n` +
            `The deny policy is attached. The user has been notified separately ` +
            `(if they have a Cognito account with custom:iam_principal mapped). ` +
            `${reason !== 'usd' ? 'Investigate the calling code before releasing — rate-triggered denies usually indicate a runaway loop or leaked credential.' : 'You can release the budget on the Budgets page if needed.'}${adminLink}\n\n` +
            `To unsubscribe from these admin-watch emails, toggle off ` +
            `"Admin: all enforcement events" on your My profile page.`,
        },
        'NotifyAdminWatch',
      );
    }
  }

  // ---------- OPS-FALLBACK channel ----------
  // principals that map to no Cognito human (IAM roles, or IAM users
  // with no operator account) would otherwise get NO threshold email at all,
  // and only an admin-watch enforcement email if any admin subscribed. When an
  // ops mailbox is configured, send it BOTH the threshold and enforcement
  // emails for such principals so unmapped roles/users aren't silent. Skipped
  // for identity-lens rows (the primary role row covers the same dollars) and
  // when the ops address was already emailed via another channel.
  if (OPS_FALLBACK && !user && !row.identityLens && !sentTo.has(OPS_FALLBACK.toLowerCase())) {
    if (enforcementJustFired) {
      const reason = row.enforcementReason ?? 'usd';
      await sendEnforcementEmail(
        {
          toEmail: OPS_FALLBACK,
          subject: `[BBG ${STAGE_PREFIX}] [ops] Enforcement (${reason}): ${denyTarget} on ${row.principal}`,
          bodyText:
            `Enforcement just fired on a principal with no mapped operator account, so ` +
            `no user-self email was sent. Routed to the ops fallback mailbox.\n\n` +
            `  Principal: ${row.principal}\n` +
            `  Target:    ${friendlyTarget}\n` +
            enforcementTriggerLine(row, budget.limitUsd, pct) +
            `  Period:    ${period}\n` +
            `  Policy:    ${row.enforcementPolicyArn ?? '(missing)'}\n\n` +
            `The deny policy is attached. If this principal should belong to a person, ` +
            `map an operator to it (custom:iam_principal) so they're notified directly.` +
            `${adminLink}`,
        },
        'NotifyOpsFallback',
      );
    } else if (threshold) {
      await sendThresholdEmail({
        toEmail: OPS_FALLBACK,
        subject: `[BBG ${STAGE_PREFIX}] [ops] ${threshold}% of ${friendlyTarget} budget used — ${row.principal}`,
        bodyText:
          `A budget threshold was crossed by a principal with no mapped operator ` +
          `account, so no user-self email was sent. Routed to the ops fallback mailbox.\n\n` +
          `  Principal: ${row.principal}\n` +
          `  Target:    ${friendlyTarget}\n` +
          `  Spend:     $${spendUsd.toFixed(4)} of $${budget.limitUsd.toFixed(4)} (${pct.toFixed(0)}%)\n` +
          `  Period:    ${period}\n\n` +
          `If this principal should belong to a person, map an operator to it ` +
          `(custom:iam_principal) so they're notified directly.${adminLink}`,
      });
      metrics.addMetric('NotifyOpsFallback', MetricUnit.Count, 1);
      sentTo.add(OPS_FALLBACK.toLowerCase());
    }
  }

  await recordThresholdCrossing();

  if (enforcementSendErrors.length > 0) {
    throw new EnforcementEmailError(
      enforcementSendErrors,
      `enforcement email failed: ${enforcementSendErrors.map((e) => (e as Error).message).join('; ')}`,
    );
  }

  // Mark this stamp's enforcement emails as sent (see the re-delivery check
  // above) and drop this stamp's per-recipient entries, which a re-delivery
  // no longer reads once the sequence number is set (every later meter write
  // to the row would otherwise carry them). Another stamp's entries (a
  // release and re-stamp in one batch) stay for that stamp. Skipped when
  // the stamp was released in the meantime.
  if (enforcementJustFired && row.streamSequenceNumber) {
    await ddb
      .send(
        new UpdateCommand({
          TableName: RUNNING_SPEND_TABLE,
          Key: { principal: row.principal, sk: row.sk },
          UpdateExpression:
            ownEntries.size > 0
              ? 'SET enforcementNotifiedSeq = :s DELETE enforcementNotifiedTo :own'
              : 'SET enforcementNotifiedSeq = :s',
          ConditionExpression: 'enforcementPolicyArn = :a',
          ExpressionAttributeValues: {
            ':s': row.streamSequenceNumber,
            ':a': row.enforcementPolicyArn,
            ...(ownEntries.size > 0 ? { ':own': ownEntries } : {}),
          },
        }),
      )
      .catch((err) => {
        if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw err;
      });
  }
};

export const handler = async (event: DynamoDBStreamEvent): Promise<void> => {
  let retryError: unknown;
  for (const record of event.Records) {
    if (record.eventName !== 'INSERT' && record.eventName !== 'MODIFY') continue;
    const newImage = record.dynamodb?.NewImage;
    const oldImage = record.dynamodb?.OldImage;
    if (!newImage) continue;
    if (oldImage && changesOnlyNotifyAttrs(oldImage, newImage)) continue;
    const next = unmarshall(newImage as never) as SpendRow;
    const prev = oldImage ? (unmarshall(oldImage as never) as SpendRow) : undefined;
    next.prevEnforcementPolicyArn = prev?.enforcementPolicyArn;
    next.streamSequenceNumber = record.dynamodb?.SequenceNumber;
    const createdAt = record.dynamodb?.ApproximateCreationDateTime;
    if (typeof createdAt === 'number') next.streamCreatedAtMs = createdAt * 1000;
    // The rate alert has its own claim and retries on the row's next write,
    // so its failure neither stops this record's other emails nor fails
    // the invocation.
    await handleRateAlert(next).catch((err: unknown) => {
      logger.error('rate alert email failed', {
        err: (err as Error).message,
        principal: next.principal,
        sk: next.sk,
      });
      metrics.addMetric('NotifyError', MetricUnit.Count, 1);
    });
    try {
      await handleSpendRow(next);
    } catch (err) {
      logger.error('notify failed', {
        err: (err as Error).message,
        principal: next.principal,
        sk: next.sk,
      });
      // Surface notify failures as a metric so they're not invisible.
      // Every real failure path — including the rethrows from the
      // ListUsersInGroup `.catch` and threshold-claim rethrows above —
      // funnels here, so a single emission counts each failure once.
      // The NotifyError alarm lives in observability-stack.ts.
      metrics.addMetric('NotifyError', MetricUnit.Count, 1);
      // Give back a threshold this record claimed, so the row's next spend
      // update sends that email (the release's own stream record is
      // skipped above). Not for an email SES rejects for good: a retry
      // cannot send it. Best effort: a failed release only means no later
      // retry.
      if (next.thresholdClaim && !isPermanentSesError(err)) {
        await releaseThresholdClaim(next, next.thresholdClaim).catch((releaseErr: unknown) => {
          logger.warn('could not release the threshold claim after a failure', {
            principal: next.principal,
            sk: next.sk,
            err: (releaseErr as Error).message,
          });
        });
      }
      // The enforcement email is driven by the one record where
      // enforcementPolicyArn first appears; later records carry it in their
      // OldImage and never fire it again. When handling that record fails
      // (a send a retry can fix, a Cognito or DynamoDB error), the
      // invocation fails after the rest of the batch is handled, so the
      // event source mapping redelivers it (retryAttempts/bisectBatchOnError)
      // instead of dropping the email. A redelivery skips the recipients
      // already reached; the other records are idempotent (threshold claim,
      // per-stamp markers).
      const stampRecord = Boolean(next.enforcementPolicyArn) && !next.prevEnforcementPolicyArn;
      if (err instanceof EnforcementEmailError || stampRecord) retryError ??= err;
    }
  }
  metrics.publishStoredMetrics();
  if (retryError) throw retryError;
};

// Suppress an unused-import warning when the QueryCommand/ScanCommand
// imports are kept for future per-principal lookups (e.g. when we move
// to a dedicated cognito-by-iam-principal index table).
void QueryCommand;
void ScanCommand;
