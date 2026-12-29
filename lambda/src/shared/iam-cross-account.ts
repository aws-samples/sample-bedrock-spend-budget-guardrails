import {
  IAMClient,
  ListEntitiesForPolicyCommand,
  type ListEntitiesForPolicyCommandOutput,
} from '@aws-sdk/client-iam';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';

/**
 * per-account IAM client cache. Home-account calls use the
 * Lambda's own role; cross-account calls use temporary credentials
 * obtained via sts:AssumeRole into the member account's
 * `bbg-enforcement` role. STS session credentials are valid for 1 hour
 * by default; we refresh ~5 minutes before expiry to avoid in-flight
 * failures.
 *
 * Used by both `enforcement` (Create/Attach) and `period-rollover` /
 * `api/budgets` (Detach/Delete) so they cooperate across accounts.
 */
const homeIam = new IAMClient({});
const sts = new STSClient({});

interface CachedClient {
  client: IAMClient;
  expiresAt: number;
  // An early refresh of these credentials failed: serve them until they
  // expire instead of sending another AssumeRole on every call.
  refreshFailed?: boolean;
}

const crossAccountClients = new Map<string, CachedClient>();
// In-flight AssumeRole per cache key, so concurrent misses share one call.
const pendingClients = new Map<string, Promise<IAMClient>>();
const CACHE_REFRESH_BUFFER_MS = 5 * 60 * 1000;
// Minimum validity a cached client must have left to be served when a
// refresh fails; closer to expiry the caller's IAM calls would hit
// ExpiredToken, so the AssumeRole error is surfaced instead.
const FALLBACK_MIN_VALIDITY_MS = 60 * 1000;

/**
 * Returns an `IAMClient` scoped to the given account. For the home
 * account this is the Lambda's own role. For any other account it
 * assumes `arn:aws:iam::<accountId>:role/<roleName>` (`bbg-enforcement`
 * unless another member role is named) and caches the resulting client
 * until ~5 minutes before credential expiry.
 */
export const iamForAccount = async (
  accountId: string,
  roleName = 'bbg-enforcement',
): Promise<IAMClient> => {
  const homeAccount = process.env.AWS_ACCOUNT_ID;
  if (homeAccount && accountId === homeAccount) return homeIam;
  if (!accountId) return homeIam;

  const cacheKey = `${roleName}@${accountId}`;
  const cached = crossAccountClients.get(cacheKey);
  if (cached && cached.expiresAt - Date.now() > CACHE_REFRESH_BUFFER_MS) {
    return cached.client;
  }
  // Cached credentials with at least FALLBACK_MIN_VALIDITY_MS left still work.
  const usable = cached && cached.expiresAt - Date.now() > FALLBACK_MIN_VALIDITY_MS ? cached.client : undefined;
  // An early refresh already failed: serve the cached client until it is
  // close to expiry instead of sending another AssumeRole on every call.
  if (cached?.refreshFailed && usable) return usable;

  // Inside the refresh window the cached credentials still work: serve them
  // while the refresh runs, rather than make the caller wait on STS.
  const pending = pendingClients.get(cacheKey);
  if (pending) return usable ?? pending;
  const assumed = assumeRoleClient(accountId, roleName, cacheKey)
    .catch((err: unknown) => {
      // An early refresh that fails must not fail callers while the cached
      // credentials still work (F-19), but must not hand out a client that
      // is about to expire either.
      const current = crossAccountClients.get(cacheKey);
      if (current && current.expiresAt - Date.now() > FALLBACK_MIN_VALIDITY_MS) {
        current.refreshFailed = true;
        return current.client;
      }
      throw err;
    })
    .finally(() => {
      pendingClients.delete(cacheKey);
    });
  pendingClients.set(cacheKey, assumed);
  if (usable) {
    // Nobody awaits this refresh; a failure marks the cached entry above.
    assumed.catch(() => undefined);
    return usable;
  }
  return assumed;
};

const assumeRoleClient = async (
  accountId: string,
  roleName: string,
  cacheKey: string,
): Promise<IAMClient> => {
  const roleArn = `arn:aws:iam::${accountId}:role/${roleName}`;
  const r = await sts.send(
    new AssumeRoleCommand({
      RoleArn: roleArn,
      RoleSessionName: `bbg-${Date.now()}`,
      DurationSeconds: 3600,
    }),
  );
  if (
    !r.Credentials?.AccessKeyId ||
    !r.Credentials.SecretAccessKey ||
    !r.Credentials.SessionToken ||
    !r.Credentials.Expiration
  ) {
    throw new Error(`AssumeRole ${roleArn} returned incomplete credentials`);
  }
  const client = new IAMClient({
    credentials: {
      accessKeyId: r.Credentials.AccessKeyId,
      secretAccessKey: r.Credentials.SecretAccessKey,
      sessionToken: r.Credentials.SessionToken,
    },
  });
  const expiresAt = new Date(r.Credentials.Expiration).getTime();
  crossAccountClients.set(cacheKey, { client, expiresAt });
  return client;
};

/**
 * Strictly derive the AWS account ID from a principal key/ARN. Matches
 * both `iam` ARNs (users/roles) and `sts` ARNs (assumed-role and
 * federated-user sessions — federated principals are stored as sts
 * ARNs, see shared/arn.ts), so a member account's federated spend is
 * attributed to its true account, never the home account. Returns
 * `undefined` for genuinely non-ARN principals (`principal#unknown`,
 * `principal#sso-user#...`, `sessionTag/...`).
 *
 * IMPORTANT — no home-account fallback here (it used to silently
 * return `process.env.AWS_ACCOUNT_ID`):
 *   - AUTHORIZATION sites (scopeAllows visibility / scope-guard
 *     checks) must fail CLOSED for non-ARN principals:
 *     `scopeAllows(scope, undefined)` matches no scope entry, so those
 *     rows are visible only to wildcard admins.
 *   - PLACEMENT sites (which account a deny policy is created or
 *     attached in) DO need the home account for Condition-only
 *     session-tag principals: apply an explicit
 *     `?? process.env.AWS_ACCOUNT_ID` AT THE CALL SITE (see
 *     enforcement/index.ts) so the fallback is visible and deliberate
 *     instead of inherited silently by every caller.
 */
export const accountFromPrincipal = (principal: string): string | undefined => {
  // Anchored: only a bare ARN or a `principal#<arn>` key carries an account.
  // An ARN-looking substring inside a non-ARN key (e.g. a session-tag value)
  // must not attribute it to that account.
  // `principal#unattributed#<account>#...` is the meter's key for a gateway
  // request with no caller (see unattributedPrincipal): the account comes
  // from the invocation log itself.
  const match = /^(?:principal#)?(?:arn:aws:(?:iam|sts)::(\d+):|unattributed#(\d{12})#)/.exec(principal);
  return match ? match[1] ?? match[2] : undefined;
};

/** Pull the AWS account ID out of a customer-managed IAM policy ARN. */
export const accountFromPolicyArn = (policyArn: string): string => {
  const match = /arn:aws:iam::(\d+):/.exec(policyArn);
  return match ? match[1] : (process.env.AWS_ACCOUNT_ID ?? '');
};

/**
 * ListEntitiesForPolicy, or `undefined` when the policy does not exist (an
 * earlier release or rollover deleted it but stopped before clearing the
 * spend row's stamp). IAM is eventually consistent, so a policy created a
 * moment ago can briefly read as missing: NoSuchEntity is believed only when
 * it repeats after each wait in `confirmDelaysMs` (3 s in all by default).
 * Any other error is thrown.
 * shortcut: IAM documents no consistency bound, so a read lagging past 3 s,
 * or a same-name deny re-created during the wait and still unseen, is taken
 * as gone and its stamp cleared. Upgrade to a per-stamp token if that shows
 * up (stamps carry no unique id today; deny names repeat per period).
 */
export const listPolicyEntitiesIfExists = async (
  iam: IAMClient,
  policyArn: string,
  confirmDelaysMs: readonly number[] = [1000, 2000],
): Promise<ListEntitiesForPolicyCommandOutput | undefined> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await listAllPolicyEntities(iam, policyArn);
    } catch (err) {
      if ((err as { name?: string }).name !== 'NoSuchEntityException') throw err;
      if (attempt >= confirmDelaysMs.length) return undefined;
      await new Promise((resolve) => setTimeout(resolve, confirmDelaysMs[attempt]));
    }
  }
};

/** IAM's largest ListEntitiesForPolicy page (MaxItems). */
const MAX_ENTITIES_PER_PAGE = 1000;

/** Every entity attached to the policy, read in one ListEntitiesForPolicy page:
 *  callers detach each listed entity before DeletePolicy, so none may be left
 *  out (F-20). Pages fetched with a Marker come from a list that can change
 *  between requests (a detach on a page already read can move a later entity
 *  behind the Marker), so they are never merged: a listing that does not fit
 *  the default page is re-read from the start in IAM's largest page, and one
 *  that does not fit that is refused. */
const listAllPolicyEntities = async (
  iam: IAMClient,
  policyArn: string,
): Promise<ListEntitiesForPolicyCommandOutput> => {
  const first = await iam.send(new ListEntitiesForPolicyCommand({ PolicyArn: policyArn }));
  if (!first.IsTruncated) return first;
  const all = await iam.send(
    new ListEntitiesForPolicyCommand({ PolicyArn: policyArn, MaxItems: MAX_ENTITIES_PER_PAGE }),
  );
  if (all.IsTruncated) {
    throw new Error(`ListEntitiesForPolicy ${policyArn}: listing does not fit one page of ${MAX_ENTITIES_PER_PAGE}`);
  }
  return all;
};
