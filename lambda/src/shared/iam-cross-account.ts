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
}

const crossAccountClients = new Map<string, CachedClient>();
// In-flight AssumeRole per cache key, so concurrent misses share one call.
const pendingClients = new Map<string, Promise<IAMClient>>();
const CACHE_REFRESH_BUFFER_MS = 5 * 60 * 1000;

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

  const pending = pendingClients.get(cacheKey);
  if (pending) return pending;
  const assumed = assumeRoleClient(accountId, roleName, cacheKey)
    .catch((err: unknown) => {
      // An early refresh that fails must not fail callers while the cached
      // credentials still work (F-19).
      const current = crossAccountClients.get(cacheKey);
      if (current && current.expiresAt > Date.now()) return current.client;
      throw err;
    })
    .finally(() => {
      pendingClients.delete(cacheKey);
    });
  pendingClients.set(cacheKey, assumed);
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
  const match = /^(?:principal#)?arn:aws:(?:iam|sts)::(\d+):/.exec(principal);
  return match ? match[1] : undefined;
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

/** Every page of ListEntitiesForPolicy merged into one output: callers detach
 *  each listed entity before DeletePolicy, so none may be left out (F-20). */
const listAllPolicyEntities = async (
  iam: IAMClient,
  policyArn: string,
): Promise<ListEntitiesForPolicyCommandOutput> => {
  const first = await iam.send(new ListEntitiesForPolicyCommand({ PolicyArn: policyArn }));
  const users = [...(first.PolicyUsers ?? [])];
  const roles = [...(first.PolicyRoles ?? [])];
  const groups = [...(first.PolicyGroups ?? [])];
  let page = first;
  while (page.IsTruncated && page.Marker) {
    page = await iam.send(new ListEntitiesForPolicyCommand({ PolicyArn: policyArn, Marker: page.Marker }));
    users.push(...(page.PolicyUsers ?? []));
    roles.push(...(page.PolicyRoles ?? []));
    groups.push(...(page.PolicyGroups ?? []));
  }
  return { ...first, PolicyUsers: users, PolicyRoles: roles, PolicyGroups: groups, IsTruncated: false, Marker: undefined };
};
