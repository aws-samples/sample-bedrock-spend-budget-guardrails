import { QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { ddb } from '../../shared/ddb.js';
import { callerActivityKeys, callerScope, isAdminScope, json, requireAdmin, scopeAllows } from '../../shared/api.js';
import { accountFromPrincipal } from '../../shared/iam-cross-account.js';

const PRINCIPALS_SEEN_TABLE = process.env.PRINCIPALS_SEEN_TABLE!;
const PRINCIPAL_ACTIVITY_TABLE = process.env.PRINCIPAL_ACTIVITY_TABLE;

interface PrincipalRow {
  principal: string;
  principalType?: string;
  principalArn?: string;
  ssoUser?: string;
  firstSeen?: string;
  lastSeen?: string;
}

const MIN_HOURS = 1;
const MAX_HOURS = 720; // 30 days
const DEFAULT_HOURS = 1;

/** Activity sort key shape: `ts#<iso>#<uuid>` (see shared/activity.ts). */
const ACTIVITY_SK_RE = /^ts#\d{4}-\d{2}-\d{2}T/;
/**
 * Upper bound on a cursor's sort key. Real keys are ~64 chars; DynamoDB
 * rejects an ExclusiveStartKey sort key over 1024 bytes (ValidationException),
 * so anything longer than this is forged. 256 UTF-16 units ≤ 1024 UTF-8 bytes.
 */
const ACTIVITY_SK_MAX_LEN = 256;

/**
 * Encode a DynamoDB LastEvaluatedKey into an opaque page cursor carrying ONLY
 * the sort key. The partition key (`principal`) is intentionally omitted — the
 * caller always re-supplies it (path/query param, scope-guarded), so a cursor
 * can never be used to read a different principal's rows.
 */
const encodeActivityCursor = (lek: Record<string, unknown> | undefined): string | undefined => {
  const sk = lek?.sk;
  if (typeof sk !== 'string') return undefined;
  return Buffer.from(JSON.stringify({ sk }), 'utf8').toString('base64url');
};

/**
 * Decode a page cursor back into an ExclusiveStartKey, re-attaching the
 * server-known `principal`. Returns undefined for a missing/malformed/forged
 * cursor (fail-safe: start from the newest page rather than error).
 */
const decodeActivityCursor = (
  raw: string | undefined,
  principal: string,
): Record<string, unknown> | undefined => {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { sk?: unknown };
    if (typeof parsed.sk !== 'string' || !ACTIVITY_SK_RE.test(parsed.sk)) return undefined;
    if (parsed.sk.length > ACTIVITY_SK_MAX_LEN) return undefined;
    return { principal, sk: parsed.sk };
  } catch {
    return undefined;
  }
};

/**
 * Fields of an activity row's `detail` that are safe to return to the end user
 * on /me/activity. ALLOWLIST (not denylist): an unknown/future field is
 * dropped by default rather than leaked. Notably excludes policyArn, attachedTo,
 * and any raw actor identifiers.
 */
const SELF_DETAIL_ALLOWLIST = [
  'target',
  'thresholdPct',
  'usedPct',
  'spendUsd',
  'limitUsd',
  'period',
  'groups',
  'username',
] as const;

const isScalar = (v: unknown): boolean => v === null || typeof v !== 'object';

/**
 * The allowlist is shallow, so an allowlisted key may only carry a scalar or
 * an array of scalars. A DynamoDB set (SS/NS, a JS Set) counts as an array of
 * its members. An object (or an array of objects) under it could nest denied
 * fields and is dropped rather than returned by reference.
 */
const selfSafeValue = (v: unknown): unknown => {
  if (isScalar(v)) return v;
  const list = v instanceof Set ? [...v] : v;
  return Array.isArray(list) && list.every(isScalar) ? list : undefined;
};

const redactDetailForSelf = (detail: unknown): Record<string, unknown> => {
  if (!detail || typeof detail !== 'object') return {};
  const src = detail as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of SELF_DETAIL_ALLOWLIST) {
    const v = src[k] === undefined ? undefined : selfSafeValue(src[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
};

/**
 * Lambda rejects a synchronous response above 6 MB. /admin/identities pages
 * its body below this budget (headroom for headers and the proxy envelope,
 * which re-encodes the body as a JSON string) and returns a cursor for the rest.
 */
const MAX_IDENTITIES_BODY_BYTES = 5 * 1024 * 1024;

/** Identities order: newest lastSeen first, principal as the tiebreak. */
const compareIdentities = (
  a: { principal: string; lastSeen?: string },
  b: { principal: string; lastSeen?: string },
): number => (b.lastSeen ?? '').localeCompare(a.lastSeen ?? '') || a.principal.localeCompare(b.principal);

/**
 * Identities cursor: `{ l, p }` = lastSeen + principal of the last row
 * returned. The next page is every visible row after that position in
 * compareIdentities order, so a forged cursor at worst skips the caller's own rows.
 */
const encodeIdentitiesCursor = (r: PrincipalRow): string =>
  Buffer.from(JSON.stringify({ l: r.lastSeen ?? '', p: r.principal }), 'utf8').toString('base64url');

const decodeIdentitiesCursor = (
  raw: string | undefined,
): { principal: string; lastSeen: string } | undefined => {
  if (!raw) return undefined;
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { l?: unknown; p?: unknown };
    if (typeof c.l !== 'string' || typeof c.p !== 'string' || !c.p) return undefined;
    return { principal: c.p, lastSeen: c.l };
  } catch {
    return undefined;
  }
};

const parsePeriodHours = (raw: string | undefined): number => {
  if (!raw) return DEFAULT_HOURS;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return DEFAULT_HOURS;
  if (n < MIN_HOURS) return MIN_HOURS;
  if (n > MAX_HOURS) return MAX_HOURS;
  return n;
};

/**
 * Central-feed cursor: `{ b, sk?, p?, f, d? }`.
 *   b = bucket to resume at (`day#YYYY-MM-DD`)
 *   sk + p = the within-bucket GSI resume position. Both are required together:
 *     a Query against the byDay GSI needs an ExclusiveStartKey carrying the
 *     index keys (bucket, sk) AND the base-table PK (principal), so `p` is the
 *     principal. Absent (sk+p) = start from the top (newest) of that bucket.
 *   f = the window FLOOR bucket, carried so the `days` window stays stable
 *     across pages (otherwise re-anchoring to `b` each page would slide the
 *     window arbitrarily far back).
 *   d = the `days` the first page asked for, so every page reports the window
 *     it walks rather than whatever `days` the follow-up request carries.
 *     Optional for cursors issued before it existed (those fall back to qs.days).
 * All fields validated on decode; table/index names are never sourced from the
 * token. Wildcard-only route, but validate anyway in case the gate is loosened.
 */
const BUCKET_RE = /^day#\d{4}-\d{2}-\d{2}$/;

interface AdminCursor {
  b: string;
  sk?: string;
  p?: string;
  f: string;
  d?: number;
}

const encodeAdminCursor = (c: AdminCursor): string =>
  Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');

const decodeAdminCursor = (raw: string | undefined): AdminCursor | undefined => {
  if (!raw) return undefined;
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as {
      b?: unknown;
      sk?: unknown;
      p?: unknown;
      f?: unknown;
      d?: unknown;
    };
    if (typeof c.b !== 'string' || !BUCKET_RE.test(c.b)) return undefined;
    if (typeof c.f !== 'string' || !BUCKET_RE.test(c.f)) return undefined;
    // The walk only moves back in time and stops AT the floor, so both must be
    // real days, and a start bucket older than its floor would never stop
    // (bucket keys sort by date).
    if (!isRealDayBucket(c.b) || !isRealDayBucket(c.f) || c.b < c.f) return undefined;
    // No wider than the 365-day `days` clamp a first page can ask for.
    if (bucketTime(c.b) - bucketTime(c.f) > 364 * 86400_000) return undefined;
    // sk and p travel together (both or neither).
    const hasSk = c.sk !== undefined;
    const hasP = c.p !== undefined;
    if (hasSk !== hasP) return undefined;
    if (hasSk && (typeof c.sk !== 'string' || !ACTIVITY_SK_RE.test(c.sk))) return undefined;
    if (hasP && (typeof c.p !== 'string' || !c.p)) return undefined;
    // d is a clamped `days`, and the walk from b down to f fits inside it.
    if (
      c.d !== undefined &&
      (typeof c.d !== 'number' ||
        !Number.isInteger(c.d) ||
        c.d < 1 ||
        c.d > 365 ||
        bucketTime(c.b) - bucketTime(c.f) > (c.d - 1) * 86400_000)
    ) {
      return undefined;
    }
    return {
      b: c.b,
      f: c.f,
      d: typeof c.d === 'number' ? c.d : undefined,
      sk: typeof c.sk === 'string' ? c.sk : undefined,
      p: typeof c.p === 'string' ? c.p : undefined,
    };
  } catch {
    return undefined;
  }
};

const dayBucket = (d: Date): string => `day#${d.toISOString().slice(0, 10)}`;
/** `day#2026-02-30` and `day#2026-99-99` match BUCKET_RE but name no real day. */
const bucketTime = (bucket: string): number => Date.parse(`${bucket.slice('day#'.length)}T00:00:00.000Z`);
const isRealDayBucket = (bucket: string): boolean => {
  const t = bucketTime(bucket);
  return !Number.isNaN(t) && dayBucket(new Date(t)) === bucket;
};
/** One UTC day earlier than a `day#YYYY-MM-DD` bucket. */
const prevBucket = (bucket: string): string =>
  dayBucket(new Date(Date.parse(`${bucket.slice('day#'.length)}T00:00:00.000Z`) - 86400_000));

/**
 * Central activity feed (wildcard-only, checked by the caller). Queries the
 * byDay GSI newest-first, walking back one UTC day per underfilled page, bounded
 * by `days` (default 7, clamp 1..90) and a per-invocation Query cap so a quiet
 * install can't spin dozens of sequential Queries inside the 10s Lambda — it
 * returns a mid-walk cursor instead (never silently truncates). Optional `type`
 * filter is a FilterExpression (does NOT reduce RCUs; documented tradeoff).
 */
const MAX_BUCKET_QUERIES = 30;
const handleAdminActivity = async (
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
): Promise<APIGatewayProxyResultV2> => {
  if (!PRINCIPAL_ACTIVITY_TABLE) return json(200, { items: [], days: 0 });
  const qs = event.queryStringParameters ?? {};
  // NaN (missing/non-numeric) falls back to the default; an explicit 0 clamps to 1.
  const rawLimit = parseInt(qs.limit ?? '50', 10);
  const limit = Math.min(Math.max(Number.isNaN(rawLimit) ? 50 : rawLimit, 1), 200);
  // Reject an over-long type rather than dropping it: no filter would return
  // every type as if it matched.
  if (qs.type && qs.type.length > 64) return json(400, { error: 'type must be at most 64 characters' });
  const typeFilter = qs.type || undefined;

  const cursor = decodeAdminCursor(qs.cursor);
  // Up to the full 365-day activity retention. The per-invocation MAX_BUCKET_QUERIES
  // cap + mid-walk cursor bound the work per request regardless of the window.
  // A resumed page walks (and so reports) the window of the page that issued the cursor.
  // NaN (missing/non-numeric) falls back to the default; an explicit 0 clamps to 1.
  const rawDays = parseInt(qs.days ?? '7', 10);
  const days = cursor?.d ?? Math.min(Math.max(Number.isNaN(rawDays) ? 7 : rawDays, 1), 365);
  // Walk window. First page: anchor today, floor at today-(days-1). Resumed
  // page: both come from the cursor so the window is STABLE across pagination
  // (days = total reach, not per-page). Read the clock ONCE: two reads can
  // straddle UTC midnight and put the floor after the start bucket.
  const now = Date.now();
  let bucket = cursor ? cursor.b : dayBucket(new Date(now));
  const floorBucket = cursor?.f ?? dayBucket(new Date(now - (days - 1) * 86400_000));
  // Within-bucket GSI resume needs all of {bucket, sk, principal}.
  let exclusiveStartKey: Record<string, unknown> | undefined =
    cursor?.sk && cursor?.p ? { bucket: cursor.b, sk: cursor.sk, principal: cursor.p } : undefined;

  const items: Record<string, unknown>[] = [];
  let queries = 0;
  /** Set to the resume position whenever more data remains at loop exit. */
  let resume: { b: string; sk?: string; p?: string } | undefined;
  /** The floor bucket was fully drained — the walk is complete. */
  let floorDrained = false;

  while (items.length < limit && queries < MAX_BUCKET_QUERIES) {
    queries += 1;
    const r = await ddb.send(
      new QueryCommand({
        TableName: PRINCIPAL_ACTIVITY_TABLE,
        IndexName: 'byDay',
        // `bucket` and `type` are BOTH DynamoDB reserved words — alias them via
        // ExpressionAttributeNames (#b, #t) or the Query 400s (which surfaced as
        // a 500 on the /admin/activity feed).
        KeyConditionExpression: '#b = :b',
        ...(typeFilter
          ? {
              FilterExpression: '#t = :ty',
              ExpressionAttributeNames: { '#b': 'bucket', '#t': 'type' },
            }
          : { ExpressionAttributeNames: { '#b': 'bucket' } }),
        ExpressionAttributeValues: typeFilter ? { ':b': bucket, ':ty': typeFilter } : { ':b': bucket },
        ScanIndexForward: false,
        Limit: limit - items.length,
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    for (const it of r.Items ?? []) items.push(it);

    if (r.LastEvaluatedKey) {
      // More rows in THIS bucket. Carry the FULL GSI key (bucket+sk+principal).
      exclusiveStartKey = r.LastEvaluatedKey as Record<string, unknown>;
      if (items.length >= limit) {
        resume = { b: bucket, sk: String(r.LastEvaluatedKey.sk), p: String(r.LastEvaluatedKey.principal) };
        break;
      }
      continue; // keep draining this bucket
    }

    // Bucket fully drained. Done if we're at the window floor.
    if (bucket === floorBucket) {
      floorDrained = true;
      break;
    }
    bucket = prevBucket(bucket);
    exclusiveStartKey = undefined;
    // Filled exactly at the boundary → resume from the TOP of the next bucket.
    if (items.length >= limit) {
      resume = { b: bucket };
      break;
    }
  }

  // Stopped by the per-invocation query cap (not the limit, not the floor) with
  // data still pending: hand back where we are so nothing is silently dropped.
  // Standing ON the floor bucket is not enough: it may not have been queried
  // yet (or only partly), so only a drained floor ends the walk.
  if (!resume && queries >= MAX_BUCKET_QUERIES && !floorDrained) {
    resume = exclusiveStartKey
      ? { b: bucket, sk: String(exclusiveStartKey.sk), p: String(exclusiveStartKey.principal) }
      : { b: bucket };
  }

  return json(200, {
    items: items.slice(0, limit).map((it) => ({
      principal: it.principal,
      ts: it.ts,
      type: it.type,
      summary: it.summary,
      actor: it.actor,
      accountId: it.accountId,
    })),
    // A chain started by a cursor without `d` (issued before `d` existed) stays
    // without it: its real window is unknown, and a guessed `d` could fail the
    // span check and restart the walk.
    cursor: resume
      ? encodeAdminCursor({ ...resume, f: floorBucket, d: cursor && cursor.d === undefined ? undefined : days })
      : undefined,
    days,
  });
};

/**
 * BBG self-service activity: a signed-in user's OWN timeline. Subject is derived
 * ENTIRELY from signed claims (callerActivityKeys) — there is no principal input
 * of any kind, so nothing to tamper with. Merges up to a handful of bounded
 * per-key Queries, sorts newest-first, redacts actor→byAdmin + detail→allowlist,
 * and never 403s (unmapped users get an empty, unmapped:true response).
 *
 * Not paginated: it returns the newest `limit` (max 200) events and takes no
 * cursor. A caller's own history is bounded and one page is the design (the
 * SPA's `myActivity` says the same); raise `limit` rather than add a cursor.
 */
const handleMyActivity = async (
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
): Promise<APIGatewayProxyResultV2> => {
  if (!PRINCIPAL_ACTIVITY_TABLE) return json(200, { items: [], unmapped: true, mappedPrincipal: false });
  const { keys, mapped, legacyUserKey, usernames } = callerActivityKeys(event);
  if (keys.length === 0) {
    return json(200, { items: [], unmapped: true, mappedPrincipal: false });
  }
  const limit = Math.min(Math.max(parseInt(event.queryStringParameters?.limit ?? '50', 10) || 50, 1), 200);

  // Query each of the caller's keys (bounded), merge, sort desc, truncate.
  // Each key is a distinct partition; we over-fetch `limit` from each then trim.
  // A page can stop short of `limit` at DynamoDB's 1 MB response cap (it then
  // carries a LastEvaluatedKey), so keep reading that key until it has `limit`
  // rows or is drained — else older rows from other keys would fill the gap.
  const queryKey = async (principal: string): Promise<Record<string, unknown>[]> => {
    const rows: Record<string, unknown>[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const r = await ddb.send(
        new QueryCommand({
          TableName: PRINCIPAL_ACTIVITY_TABLE,
          KeyConditionExpression: 'principal = :p',
          ExpressionAttributeValues: { ':p': principal },
          ScanIndexForward: false,
          Limit: limit - rows.length,
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      for (const it of r.Items ?? []) rows.push(it);
      exclusiveStartKey = r.LastEvaluatedKey;
    } while (exclusiveStartKey && rows.length < limit);
    return rows;
  };
  // A failed key fails the request (a 5xx, as on the admin activity routes):
  // swallowing it would serve a partial timeline as complete.
  const perKey = await Promise.all(
    keys.map(async (principal) => {
      const items = await queryKey(principal);
      // The legacy user#<email> partition is keyed on an admin-typed address and
      // may hold another user's rows: keep only those naming the caller.
      if (principal !== legacyUserKey) return items;
      return items.filter((it) => {
        const username = (it.detail as { username?: unknown } | null | undefined)?.username;
        return typeof username === 'string' && usernames.includes(username);
      });
    }),
  );
  const merged = perKey
    .flat()
    .sort((a, b) => String(b.sk).localeCompare(String(a.sk)))
    .slice(0, limit);

  return json(200, {
    items: merged.map((it) => ({
      ts: it.ts,
      type: it.type,
      summary: it.summary,
      detail: redactDetailForSelf(it.detail),
      // Redact the actor: reveal only whether an admin (vs the system) acted —
      // never a colleague's email.
      byAdmin: Boolean(it.actor),
    })),
    unmapped: !mapped,
    mappedPrincipal: mapped,
  });
};

export const handler = async (
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
): Promise<APIGatewayProxyResultV2> => {
  // Self-service route: claim-derived, no admin gate. Handled ABOVE the
  // requireAdmin wall (exact-literal match, NOT a predicate — a predicate fails
  // OPEN on a future typo'd route string).
  if (event.routeKey === 'GET /me/activity') return handleMyActivity(event);

  // ---- everything below this line is admin-only ----
  if (!requireAdmin(event)) return json(403, { error: 'Forbidden' });
  const scope = callerScope(event);
  // Empty scope = no admin rights at all (legacy `Admins`, a BBG-Admin-* group
  // naming no account, or `bbg:scope` of `[]`).
  if (!isAdminScope(scope)) return json(403, { error: 'Forbidden' });

  // Central cross-principal activity feed. WILDCARD-ONLY: a large share of rows
  // are keyed on principals accountFromPrincipal can't resolve (user#, sso-user#,
  // sourceIdentity#), and scopeAllows fails closed on those — a scoped feed would
  // be silently holed. Scoped admins keep the per-principal timeline instead.
  if (event.routeKey === 'GET /admin/activity') {
    if (!scope.isWildcard) {
      return json(403, { error: 'Forbidden: central activity feed is super-admin only' });
    }
    return handleAdminActivity(event);
  }

  // per-principal activity timeline. Principal comes via the
  // `?principal=` QUERY param (not a path segment) — an IAM principal key
  // embeds an ARN whose `/` breaks HTTP-API path matching (see api-stack.ts).
  // API Gateway already URL-decodes query values, so read it directly.
  if (event.routeKey === 'GET /admin/principal-activity') {
    if (!PRINCIPAL_ACTIVITY_TABLE) return json(200, { items: [] });
    const principal = event.queryStringParameters?.principal ?? '';
    if (!principal) return json(400, { error: 'principal required' });
    // Per-account scope guard: a scoped admin may only read a principal in
    // an account they administer. accountFromPrincipal is strict (undefined
    // for non-ARN principals → wildcard-admin-only, fail-closed).
    if (!scope.isWildcard && !scopeAllows(scope, accountFromPrincipal(principal))) {
      return json(403, { error: 'Forbidden: principal is outside your scope' });
    }
    const limit = Math.min(Math.max(parseInt(event.queryStringParameters?.limit ?? '50', 10) || 50, 1), 200);
    // Cursor carries ONLY the DynamoDB sort key — `principal` comes from the
    // (already scope-guarded) query param, never the token, so a forged cursor
    // can't pivot to another principal. Reject anything that isn't a plausible
    // activity sort key.
    const exclusiveStartKey = decodeActivityCursor(event.queryStringParameters?.cursor, principal);
    const r = await ddb.send(
      new QueryCommand({
        TableName: PRINCIPAL_ACTIVITY_TABLE,
        KeyConditionExpression: 'principal = :p',
        ExpressionAttributeValues: { ':p': principal },
        ScanIndexForward: false, // newest first
        Limit: limit,
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    return json(200, {
      items: (r.Items ?? []).map((it) => ({
        ts: it.ts,
        type: it.type,
        summary: it.summary,
        detail: it.detail ?? {},
        actor: it.actor,
      })),
      cursor: encodeActivityCursor(r.LastEvaluatedKey),
    });
  }

  const periodHours = parsePeriodHours(event.queryStringParameters?.periodHours);
  const thresholdIso = new Date(Date.now() - periodHours * 3600 * 1000).toISOString();

  // PrincipalsSeen is a small table (~10s–1000s of rows: one per distinct
  // canonicalized principal). A scan with FilterExpression on `lastSeen`
  // is the right shape — Query would need a GSI without buying us much
  // since rows already roll off via TTL after 30d of inactivity.
  const items: PrincipalRow[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const r = await ddb.send(
      new ScanCommand({
        TableName: PRINCIPALS_SEEN_TABLE,
        FilterExpression: 'lastSeen >= :t',
        ExpressionAttributeValues: { ':t': thresholdIso },
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    for (const row of (r.Items ?? []) as PrincipalRow[]) items.push(row);
    exclusiveStartKey = r.LastEvaluatedKey;
  } while (exclusiveStartKey);

  // per-account admins only see identities whose principal ARN
  // names an account in their scope, and whose key itself does too: the
  // per-principal timeline is scope-guarded on the key alone (fail-closed
  // for non-ARN keys), so a row listed on principalArn only could not be
  // opened.
  const visible = scope.isWildcard
    ? items
    : items.filter(
        (r) =>
          // An empty principalArn counts as missing (F-05), and the row's key must
          // also be in scope, the same check the timeline guard applies (F-08).
          scopeAllows(scope, accountFromPrincipal(r.principalArn || r.principal)) &&
          scopeAllows(scope, accountFromPrincipal(r.principal)),
      );

  // Resume after the cursor's position, if any.
  const after = decodeIdentitiesCursor(event.queryStringParameters?.cursor);
  const pending = visible
    .sort(compareIdentities)
    .filter((r) => !after || compareIdentities(r, after) > 0);

  // Map to the response shape the SPA expects. `eventTime` is preserved
  // for back-compat with the original handler — it now means lastSeen.
  // Stop before the body outgrows the Lambda response limit and hand back
  // a cursor for the remaining rows (never silently truncates).
  const responseItems: Array<PrincipalRow & { eventTime?: string }> = [];
  let bodyBytes = 0;
  for (const r of pending) {
    const item = {
      principal: r.principal,
      principalType: r.principalType,
      principalArn: r.principalArn,
      ssoUser: r.ssoUser,
      firstSeen: r.firstSeen,
      lastSeen: r.lastSeen,
      eventTime: r.lastSeen,
    };
    // Size as it appears inside the proxy envelope, plus the separating comma.
    bodyBytes += Buffer.byteLength(JSON.stringify(JSON.stringify(item)), 'utf8') + 1;
    if (bodyBytes > MAX_IDENTITIES_BODY_BYTES && responseItems.length > 0) break;
    responseItems.push(item);
  }
  const cursor =
    responseItems.length < pending.length
      ? encodeIdentitiesCursor(pending[responseItems.length - 1])
      : undefined;

  return json(200, { items: responseItems, cursor, periodHours });
};
