import { QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { ddb } from '../../shared/ddb.js';
import {
  callerActivityKeys,
  callerScope,
  isAdminScope,
  json,
  jsonReplacer,
  requireAdmin,
  scopeAllows,
} from '../../shared/api.js';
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

/**
 * DynamoDB rejects an ExclusiveStartKey sort key over 1024 bytes and a
 * partition key value over 2048 bytes (ValidationException), so a cursor or
 * query value above these is forged. Real sort keys are `ts#<iso>#<uuid>`
 * (see shared/activity.ts), ~64 chars.
 */
const SORT_KEY_MAX_BYTES = 1024;
const PARTITION_KEY_MAX_BYTES = 2048;
const fitsKey = (v: unknown, maxBytes: number): v is string =>
  typeof v === 'string' && v.length > 0 && Buffer.byteLength(v, 'utf8') <= maxBytes;
/**
 * A cursor's sort key is checked for size only, not shape: the server issues
 * whatever key DynamoDB returned, so a shape check would reject its own cursor
 * (F-05), and the key only positions the walk inside a partition the caller
 * may already read.
 */
const isCursorSortKey = (v: unknown): v is string => fitsKey(v, SORT_KEY_MAX_BYTES);
const isPartitionKey = (v: unknown): v is string => fitsKey(v, PARTITION_KEY_MAX_BYTES);

/**
 * Page size: a missing or non-numeric limit gets the default; an explicit 0
 * or a negative value clamps to 1 (F-13, F-18).
 */
const pageLimit = (raw: string | undefined): number => {
  const n = parseInt(raw ?? '50', 10);
  return Math.min(Math.max(Number.isNaN(n) ? 50 : n, 1), 200);
};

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
    if (!isCursorSortKey(parsed.sk)) return undefined;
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

/**
 * The same budget for /admin/principal-activity: one 1 MB Query page can
 * serialize to several times its size (a binary `detail` attribute is written
 * as `{"0":n,...}`), so the page is cut at the last row that fits.
 */
const MAX_ACTIVITY_BODY_BYTES = MAX_IDENTITIES_BODY_BYTES;

/** Scan pages read per request (each up to 1 MB), well inside the 10 s Lambda timeout (F-08). */
const MAX_SCAN_PAGES = 30;

/** Display order within a page: newest lastSeen first, principal as the tiebreak. */
const compareIdentities = (
  a: { principal: string; lastSeen?: string },
  b: { principal: string; lastSeen?: string },
): number => (b.lastSeen ?? '').localeCompare(a.lastSeen ?? '') || a.principal.localeCompare(b.principal);

/**
 * Identities cursor: `{ t, h, s?, k? }`.
 *   t = the first page's `lastSeen` floor and h = its periodHours, so the
 *       window stays fixed across pages (F-02).
 *   s = the PrincipalsSeen key the Scan page to resume started after (a
 *       LastEvaluatedKey DynamoDB issued; absent = the table's first page).
 *   k = the last principal returned from that Scan page (absent = its top).
 * The walk follows the table's Scan order, which a row's key fixes, so a row
 * whose lastSeen changes while a client pages is neither skipped nor repeated
 * (F-06, F-09, F-10), and each request reads at most MAX_SCAN_PAGES pages
 * (F-08). Pages are sorted for display only; the SPA sorts the whole list.
 * A forged cursor at worst moves the start of the caller's own filtered walk.
 */
interface IdentitiesCursor {
  t: string;
  h: number;
  s?: string;
  k?: string;
}

const encodeIdentitiesCursor = (c: IdentitiesCursor): string =>
  Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');

const decodeIdentitiesCursor = (raw: string | undefined, now: number): IdentitiesCursor | undefined => {
  if (!raw) return undefined;
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as {
      t?: unknown;
      h?: unknown;
      s?: unknown;
      k?: unknown;
    };
    if (typeof c.t !== 'string') return undefined;
    const t = Date.parse(c.t);
    if (Number.isNaN(t) || new Date(t).toISOString() !== c.t) return undefined;
    if (typeof c.h !== 'number' || !Number.isInteger(c.h) || c.h < MIN_HOURS || c.h > MAX_HOURS) return undefined;
    // A floor a first page could have set: at or before its now - h. No lower
    // bound: a walk may be resumed any time later, and dropping its cursor would
    // restart it from the top and repeat rows already returned. An older floor
    // only admits rows still in the table (TTL removes idle ones), in the
    // caller's scope.
    if (t > now - c.h * 3600 * 1000) return undefined;
    if (c.s !== undefined && !isPartitionKey(c.s)) return undefined;
    if (c.k !== undefined && !isPartitionKey(c.k)) return undefined;
    return { t: c.t, h: c.h, s: c.s, k: c.k };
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
 * Central-feed cursor: `{ b, sk?, p?, f, d?, t? }`.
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
 *   t = the `type` filter of the page that issued the cursor (absent = none). The
 *     resume position lies past rows that filter skipped, so the whole chain
 *     keeps it; without it, the follow-up request's `type` applies.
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
  t?: string;
}

const encodeAdminCursor = (c: AdminCursor): string =>
  Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');

const decodeAdminCursor = (raw: string | undefined, now: number): AdminCursor | undefined => {
  if (!raw) return undefined;
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as {
      b?: unknown;
      sk?: unknown;
      p?: unknown;
      f?: unknown;
      d?: unknown;
      t?: unknown;
    };
    if (typeof c.b !== 'string' || !BUCKET_RE.test(c.b)) return undefined;
    if (typeof c.f !== 'string' || !BUCKET_RE.test(c.f)) return undefined;
    // The walk only moves back in time and stops AT the floor, so both must be
    // real days, and a start bucket older than its floor would never stop
    // (bucket keys sort by date).
    if (!isRealDayBucket(c.b) || !isRealDayBucket(c.f) || c.b < c.f) return undefined;
    // A walk starts at today and only moves back, so no page issues a start
    // bucket after today; future buckets hold no rows.
    if (c.b > dayBucket(new Date(now))) return undefined;
    // No wider than the 365-day `days` clamp a first page can ask for.
    if (bucketTime(c.b) - bucketTime(c.f) > 364 * 86400_000) return undefined;
    // sk and p travel together (both or neither).
    const hasSk = c.sk !== undefined;
    const hasP = c.p !== undefined;
    if (hasSk !== hasP) return undefined;
    // Size-checked so a forged key cannot reach DynamoDB as a 500 (F-04); not
    // shape-checked, so every key the server issues decodes (F-05).
    if (hasSk && !isCursorSortKey(c.sk)) return undefined;
    if (hasP && !isPartitionKey(c.p)) return undefined;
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
    // t is a `type` filter: the same 64-character bound as qs.type.
    if (c.t !== undefined && (typeof c.t !== 'string' || c.t.length < 1 || c.t.length > 64)) return undefined;
    return {
      b: c.b,
      f: c.f,
      d: typeof c.d === 'number' ? c.d : undefined,
      sk: typeof c.sk === 'string' ? c.sk : undefined,
      p: typeof c.p === 'string' ? c.p : undefined,
      t: typeof c.t === 'string' ? c.t : undefined,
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
// GET /me/activity: page size and Query cap for a user# key, whose rows are
// filtered to the caller's own (the legacy user#<email> partition can hold
// another user's rows).
const FILTERED_PAGE_SIZE = 100;
const MAX_FILTERED_QUERIES = 10;
const handleAdminActivity = async (
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
): Promise<APIGatewayProxyResultV2> => {
  if (!PRINCIPAL_ACTIVITY_TABLE) return json(200, { items: [], days: 0 });
  const qs = event.queryStringParameters ?? {};
  const limit = pageLimit(qs.limit);
  // Reject an over-long type rather than dropping it: no filter would return
  // every type as if it matched.
  if (qs.type && qs.type.length > 64) return json(400, { error: 'type must be at most 64 characters' });
  // Read the clock ONCE: two reads can straddle UTC midnight and put the floor
  // after the start bucket.
  const now = Date.now();
  const cursor = decodeAdminCursor(qs.cursor, now);
  // A resumed page keeps the filter of the page that issued the cursor.
  const typeFilter = cursor?.t ?? (qs.type || undefined);
  // Up to the full 365-day activity retention. The per-invocation MAX_BUCKET_QUERIES
  // cap + mid-walk cursor bound the work per request regardless of the window.
  // A resumed page walks (and so reports) the window of the page that issued the cursor.
  // NaN (missing/non-numeric) falls back to the default; an explicit 0 clamps to 1.
  // A cursor without `d` (issued before it existed) still walks b down to f, so
  // its page reports at least that span.
  const rawDays = parseInt(qs.days ?? '7', 10);
  const qsDays = Math.min(Math.max(Number.isNaN(rawDays) ? 7 : rawDays, 1), 365);
  const days = cursor
    ? (cursor.d ?? Math.max(qsDays, (bucketTime(cursor.b) - bucketTime(cursor.f)) / 86400_000 + 1))
    : qsDays;
  // Walk window. First page: anchor today, floor at today-(days-1). Resumed
  // page: both come from the cursor so the window is STABLE across pagination
  // (days = total reach, not per-page).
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

  // One byDay Query of the current bucket, after the current exclusiveStartKey.
  const queryBucket = (queryLimit: number) =>
    ddb.send(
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
        Limit: queryLimit,
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );

  while (items.length < limit && queries < MAX_BUCKET_QUERIES) {
    queries += 1;
    const r = await queryBucket(limit - items.length);
    for (const it of r.Items ?? []) items.push(it);

    if (r.LastEvaluatedKey) {
      // More rows in THIS bucket. Carry the FULL GSI key (bucket+sk+principal).
      exclusiveStartKey = r.LastEvaluatedKey as Record<string, unknown>;
      if (items.length >= limit) {
        // DynamoDB returns a LastEvaluatedKey whenever the Query stops at Limit,
        // even on the bucket's last row. The floor has no older bucket to fall
        // back to, so check that a row remains before handing out a cursor whose
        // only page would be empty.
        if (bucket === floorBucket && queries < MAX_BUCKET_QUERIES) {
          queries += 1;
          const rest = await queryBucket(1);
          if (!rest.Items?.length && !rest.LastEvaluatedKey) {
            floorDrained = true;
            break;
          }
        }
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
      ? encodeAdminCursor({
          ...resume,
          f: floorBucket,
          d: cursor && cursor.d === undefined ? undefined : days,
          t: typeFilter,
        })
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
  const { keys, mapped, legacyUserKey, usernames } = callerActivityKeys(event);
  // No table means no activity to show, not "no IAM mapping" (F-15).
  if (!PRINCIPAL_ACTIVITY_TABLE) return json(200, { items: [], unmapped: !mapped, mappedPrincipal: mapped });
  if (keys.length === 0) {
    return json(200, { items: [], unmapped: true, mappedPrincipal: false });
  }
  const limit = pageLimit(event.queryStringParameters?.limit);

  // The legacy user#<email> partition is keyed on an admin-typed address and
  // may hold another user's rows: keep only those naming the caller. When the
  // username is such an address, user#<username> is that same partition, so a
  // row there that names another user is dropped too.
  const isCallers = (principal: string, it: Record<string, unknown>): boolean => {
    if (!principal.startsWith('user#')) return true;
    const username = (it.detail as { username?: unknown } | null | undefined)?.username;
    if (principal !== legacyUserKey && typeof username !== 'string') return true;
    return typeof username === 'string' && usernames.includes(username);
  };
  // Set once any key's read fails, so the other keys stop paging for a request
  // that is already failing (F-16).
  let failed = false;

  // Query each of the caller's keys (bounded), merge, sort desc, truncate.
  // We over-fetch `limit` of the caller's rows from each key then trim.
  // A page can stop short of `limit` at DynamoDB's 1 MB response cap (it then
  // carries a LastEvaluatedKey), so keep reading that key until it has `limit`
  // rows or is drained — else older rows from other keys would fill the gap.
  // Only the caller's own rows count toward `limit` (F-17).
  // A page that carries a LastEvaluatedKey holds at least one item, so an
  // unfiltered key is done within `limit` Queries. A filtered user# key's
  // rejected rows never count toward `limit`, so it reads full pages and stops
  // after MAX_FILTERED_QUERIES instead of walking a partition full of another
  // user's rows one short page at a time (C2 scan 6 F-11).
  const queryKey = async (principal: string): Promise<Record<string, unknown>[]> => {
    const rows: Record<string, unknown>[] = [];
    const filtered = principal.startsWith('user#');
    const maxQueries = filtered ? MAX_FILTERED_QUERIES : limit;
    let exclusiveStartKey: Record<string, unknown> | undefined;
    let queries = 0;
    do {
      queries += 1;
      const r = await ddb.send(
        new QueryCommand({
          TableName: PRINCIPAL_ACTIVITY_TABLE,
          KeyConditionExpression: 'principal = :p',
          ExpressionAttributeValues: { ':p': principal },
          ScanIndexForward: false,
          Limit: filtered ? FILTERED_PAGE_SIZE : limit - rows.length,
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      for (const it of r.Items ?? []) if (isCallers(principal, it)) rows.push(it);
      exclusiveStartKey = r.LastEvaluatedKey;
    } while (exclusiveStartKey && rows.length < limit && queries < maxQueries && !failed);
    return rows;
  };
  // A failed key fails the request (a 5xx, as on the admin activity routes):
  // swallowing it would serve a partial timeline as complete.
  const perKey = await Promise.all(
    keys.map((principal) =>
      queryKey(principal).catch((err: unknown) => {
        failed = true;
        throw err;
      }),
    ),
  );
  // One event stored under two of the caller's keys (same sk) is listed once,
  // so a copy cannot take a distinct event's slot (F-14).
  const seenSk = new Set<string>();
  const merged = perKey
    .flat()
    .sort((a, b) => String(b.sk).localeCompare(String(a.sk)))
    .filter((it) => {
      const sk = String(it.sk);
      if (seenSk.has(sk)) return false;
      seenSk.add(sk);
      return true;
    })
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
    const principal = event.queryStringParameters?.principal ?? '';
    if (!principal) return json(400, { error: 'principal required' });
    // Per-account scope guard: a scoped admin may only read a principal in
    // an account they administer. accountFromPrincipal is strict (undefined
    // for non-ARN principals → wildcard-admin-only, fail-closed).
    if (!scope.isWildcard && !scopeAllows(scope, accountFromPrincipal(principal))) {
      return json(403, { error: 'Forbidden: principal is outside your scope' });
    }
    // DynamoDB would reject the key with a ValidationException, a 500 (F-12).
    if (!isPartitionKey(principal)) return json(400, { error: 'principal too long' });
    // After the 400 and 403 checks, so they hold without the table too (F-11).
    if (!PRINCIPAL_ACTIVITY_TABLE) return json(200, { items: [] });
    const limit = pageLimit(event.queryStringParameters?.limit);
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
    const items: Record<string, unknown>[] = [];
    let cursor = encodeActivityCursor(r.LastEvaluatedKey);
    let bodyBytes = 0;
    let lastSk: unknown;
    for (const it of r.Items ?? []) {
      const item = {
        ts: it.ts,
        type: it.type,
        summary: it.summary,
        detail: it.detail ?? {},
        actor: it.actor,
      };
      // Size as it appears inside the proxy envelope, plus the separating
      // comma, serialized as json() will write it.
      bodyBytes += Buffer.byteLength(JSON.stringify(JSON.stringify(item, jsonReplacer)), 'utf8') + 1;
      if (bodyBytes > MAX_ACTIVITY_BODY_BYTES && items.length > 0) {
        // Resume right after the last row returned.
        cursor = encodeActivityCursor({ sk: lastSk });
        break;
      }
      items.push(item);
      lastSk = it.sk;
    }
    return json(200, { items, cursor });
  }

  // A resumed page keeps the first page's window (F-02).
  const now = Date.now();
  const resume = decodeIdentitiesCursor(event.queryStringParameters?.cursor, now);
  const periodHours = resume?.h ?? parsePeriodHours(event.queryStringParameters?.periodHours);
  const thresholdIso = resume?.t ?? new Date(now - periodHours * 3600 * 1000).toISOString();

  // per-account admins only see identities whose principal ARN
  // names an account in their scope, and whose key itself does too: the
  // per-principal timeline is scope-guarded on the key alone (fail-closed
  // for non-ARN keys), so a row listed on principalArn only could not be
  // opened.
  const visible = (r: PrincipalRow): boolean =>
    scope.isWildcard ||
    // An empty principalArn counts as missing (F-05), and the row's key must
    // also be in scope, the same check the timeline guard applies (F-08).
    (scopeAllows(scope, accountFromPrincipal(r.principalArn || r.principal)) &&
      scopeAllows(scope, accountFromPrincipal(r.principal)));

  // PrincipalsSeen holds one row per distinct canonicalized principal and
  // rows roll off via TTL after 30d of inactivity. A Scan with a `lastSeen`
  // filter walks it; Query would need a GSI. Map to the response shape the
  // SPA expects: `eventTime` is kept for back-compat and means lastSeen.
  // Stop before the body outgrows the Lambda response limit, or after
  // MAX_SCAN_PAGES, and hand back a cursor for the rest (never silently
  // truncates).
  const responseItems: Array<PrincipalRow & { eventTime?: string }> = [];
  let bodyBytes = 0;
  let cursor: string | undefined;
  let pageStart = resume?.s;
  let scans = 0;
  const scanFrom = (start: string | undefined) => {
    scans += 1;
    return ddb.send(
      new ScanCommand({
        TableName: PRINCIPALS_SEEN_TABLE,
        FilterExpression: 'lastSeen >= :t',
        ExpressionAttributeValues: { ':t': thresholdIso },
        // Every page reads the latest lastSeen, so the filter is the same on all of them (F-06).
        ConsistentRead: true,
        ExclusiveStartKey: start === undefined ? undefined : { principal: start },
      }),
    );
  };
  let skipThrough = resume?.k;
  for (;;) {
    let r = await scanFrom(pageStart);
    let rows = (r.Items ?? []) as PrincipalRow[];
    if (skipThrough !== undefined) {
      const at = rows.findIndex((row) => row.principal === skipThrough);
      if (at >= 0) {
        rows = rows.slice(at + 1);
      } else {
        // The resume row is gone (deleted between requests). Start the page at
        // its key instead: a Scan resumes after a key's place in the table
        // even when that item no longer exists, so no returned row repeats.
        pageStart = skipThrough;
        r = await scanFrom(pageStart);
        rows = (r.Items ?? []) as PrincipalRow[];
      }
      skipThrough = undefined;
    }
    let lastInPage: string | undefined;
    for (const row of rows) {
      if (!visible(row)) continue;
      const item = {
        principal: row.principal,
        principalType: row.principalType,
        principalArn: row.principalArn,
        ssoUser: row.ssoUser,
        firstSeen: row.firstSeen,
        lastSeen: row.lastSeen,
        eventTime: row.lastSeen,
      };
      // Size as it appears inside the proxy envelope, plus the separating
      // comma, serialized as json() will write it (F-07).
      bodyBytes += Buffer.byteLength(JSON.stringify(JSON.stringify(item, jsonReplacer)), 'utf8') + 1;
      if (bodyBytes > MAX_IDENTITIES_BODY_BYTES && responseItems.length > 0) {
        cursor = encodeIdentitiesCursor({ t: thresholdIso, h: periodHours, s: pageStart, k: lastInPage });
        break;
      }
      responseItems.push(item);
      lastInPage = row.principal;
    }
    if (cursor) break;
    const next: unknown = r.LastEvaluatedKey?.principal;
    if (typeof next !== 'string') break;
    pageStart = next;
    if (scans >= MAX_SCAN_PAGES) {
      cursor = encodeIdentitiesCursor({ t: thresholdIso, h: periodHours, s: pageStart });
      break;
    }
  }

  return json(200, { items: responseItems.sort(compareIdentities), cursor, periodHours });
};
