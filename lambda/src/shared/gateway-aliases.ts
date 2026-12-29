import { BedrockClient } from '@aws-sdk/client-bedrock';
import { SignatureV4 } from '@smithy/signature-v4';
import { logger, metrics, MetricUnit } from './powertools.js';

/**
 * Amazon Bedrock gateways (preview) let a caller name a model by an alias the
 * gateway's policy defines (`models.user_models.model_groups[]` entries with
 * `type: "alias"`). The model invocation log of such a request carries the
 * alias in `modelId` (for example `my-chatbot`), not the model that served
 * it. These helpers tell a model id from an alias and resolve the alias to
 * its model by reading the account's gateway policies.
 */

/**
 * A Bedrock model id has a `<provider>.<model>` shape
 * (`anthropic.claude-haiku-4-5-20251001-v1:0`, `us.amazon.nova-lite-v1:0`),
 * and every resource identifier is an ARN. A bare name with neither is not a
 * model id. The web console's `isBedrockModelId` mirrors this rule.
 */
export const isBedrockModelId = (id: string): boolean =>
  id === '*' || id.startsWith('arn:') || id.includes('.');

/** The `alias` model groups of one gateway policy document. */
export const aliasesFromPolicy = (policyDocument: unknown): Array<{ name: string; model: string }> => {
  let doc = policyDocument;
  if (typeof doc === 'string') {
    try {
      doc = JSON.parse(doc);
    } catch {
      return [];
    }
  }
  const groups = (doc as { models?: { user_models?: { model_groups?: unknown } } } | null)
    ?.models?.user_models?.model_groups;
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((g) => {
    const { type, name, model } = (g ?? {}) as { type?: unknown; name?: unknown; model?: unknown };
    return type === 'alias' && typeof name === 'string' && typeof model === 'string' && name && model
      ? [{ name, model }]
      : [];
  });
};

/** alias name -> model id; `null` when gateways in the Region disagree. */
export type AliasMap = Map<string, string | null>;

/**
 * A gateway policy authorizes callers with AWS IAM (the invocation log then
 * names the caller) or with a token such as `CUSTOM_JWT` (the log names no
 * caller and no CloudTrail event follows).
 */
export const hasNonIamAuthorizer = (policyDocument: unknown): boolean => {
  let doc = policyDocument;
  if (typeof doc === 'string') {
    try {
      doc = JSON.parse(doc);
    } catch {
      return false;
    }
  }
  const authorizers = (doc as { gateway?: { authorizers?: unknown } } | null)?.gateway?.authorizers;
  return Array.isArray(authorizers)
    && authorizers.some((a) => typeof (a as { type?: unknown })?.type === 'string' && (a as { type: string }).type !== 'AWS_IAM');
};

/**
 * Spend key for a gateway request whose caller is not known: the gateway
 * authorized it with a token, so neither the invocation log nor CloudTrail
 * names an AWS identity. Keyed by account (for admin scope) and gateway.
 */
export const unattributedPrincipal = (accountId: string, gatewayId?: string): string =>
  `principal#unattributed#${accountId}#gateway/${gatewayId ?? 'unknown'}`;

/** The aliases of a Region's gateways, and for each the one token-authorized gateway defining it. */
export interface GatewayAliases {
  models: AliasMap;
  /** alias -> the only non-IAM gateway defining it; `null` when several do. */
  callerless: Map<string, string | null>;
}

const CACHE_TTL_MS = 5 * 60 * 1000;
const FAILURE_TTL_MS = 60 * 1000;
const cache = new Map<string, { map: GatewayAliases; expiresAt: number }>();

/** Test hook: forget cached alias maps. */
export const clearGatewayAliasCache = (): void => cache.clear();

/**
 * The gateway control plane has no AWS SDK client yet, so its two read
 * operations are SigV4-signed GETs on the Bedrock endpoint, with the
 * credentials and hash of a regular Bedrock client.
 * IAM: `bedrock:ListGateways`, `bedrock:GetGatewayPolicyVersion`.
 */
const signedGet = async (region: string, path: string, query: Record<string, string> = {}) => {
  const client = new BedrockClient({ region });
  const signer = new SignatureV4({
    service: 'bedrock',
    region,
    credentials: client.config.credentials,
    sha256: client.config.sha256,
  });
  const hostname = `bedrock.${region}.amazonaws.com`;
  const signed = await signer.sign({
    method: 'GET',
    protocol: 'https:',
    hostname,
    path,
    query,
    headers: { host: hostname, accept: 'application/json' },
  });
  const qs = new URLSearchParams(query).toString();
  const res = await fetch(`https://${hostname}${path}${qs ? `?${qs}` : ''}`, {
    method: 'GET',
    headers: signed.headers as Record<string, string>,
  });
  if (!res.ok) throw new Error(`GET ${path} returned ${res.status}`);
  return res.json() as Promise<Record<string, unknown>>;
};

/** Every alias defined by the active policy of every gateway in the Region. */
export const loadGatewayAliases = async (region: string): Promise<GatewayAliases> => {
  const map: AliasMap = new Map();
  const callerless = new Map<string, string | null>();
  let nextToken: string | undefined;
  do {
    const page = await signedGet(region, '/gateways', nextToken ? { nextToken } : {});
    const gateways = (page.gatewaySummaries ?? []) as Array<{ gatewayId?: string; activePolicyVersion?: string }>;
    for (const gw of gateways) {
      if (!gw.gatewayId || !gw.activePolicyVersion) continue;
      const version = await signedGet(
        region,
        `/gateways/${encodeURIComponent(gw.gatewayId)}/policy-versions/${encodeURIComponent(gw.activePolicyVersion)}`,
      );
      const tokenAuthorized = hasNonIamAuthorizer(version.policyDocument);
      for (const { name, model } of aliasesFromPolicy(version.policyDocument)) {
        const seen = map.get(name);
        // Two gateways that give one alias different models: the log does not
        // say which gateway served the request, so the alias stays unresolved.
        map.set(name, seen === undefined || seen === model ? model : null);
        if (tokenAuthorized) callerless.set(name, callerless.has(name) ? null : gw.gatewayId);
      }
    }
    nextToken = typeof page.nextToken === 'string' && page.nextToken ? page.nextToken : undefined;
  } while (nextToken);
  return { models: map, callerless };
};

/** The Region's gateway aliases, cached 5 minutes (1 minute after a failed read). */
const aliasesFor = async (region: string): Promise<GatewayAliases> => {
  const now = Date.now();
  let entry = cache.get(region);
  if (!entry || entry.expiresAt <= now) {
    try {
      entry = { map: await loadGatewayAliases(region), expiresAt: now + CACHE_TTL_MS };
    } catch (err) {
      logger.warn('Bedrock gateway aliases could not be read; keeping the alias as the model key', {
        region,
        err: (err as Error).message,
      });
      metrics.addMetric('MeterGatewayAliasReadFailed', MetricUnit.Count, 1);
      entry = { map: { models: new Map(), callerless: new Map() }, expiresAt: now + FAILURE_TTL_MS };
    }
    cache.set(region, entry);
  }
  return entry.map;
};

/**
 * The model a gateway alias stands for in `region`, or undefined when no
 * gateway there defines it, gateways disagree, or the gateways can't be read.
 * shortcut: maps an alias through the gateway's CURRENT policy (5-minute
 * cache), so a request served just before a policy change can be priced at
 * the new model. The gateway's own request log names the served model per
 * request (`bedrock.model.served`); read that if exact attribution is needed.
 */
export const resolveGatewayAlias = async (alias: string, region: string): Promise<string | undefined> => {
  const model = (await aliasesFor(region)).models.get(alias);
  if (model === null) {
    logger.warn('Gateway alias maps to different models in this Region; left unresolved', { alias, region });
  }
  return model ?? undefined;
};

/**
 * The gateway that served a request naming `alias` and no caller: the only
 * token-authorized gateway in the Region that defines the alias. An IAM
 * gateway always logs its caller, so it is never the one. Undefined when no
 * such gateway, or several, exist (a deleted gateway, for example).
 */
export const callerlessGatewayFor = async (alias: string, region: string): Promise<string | undefined> =>
  (await aliasesFor(region)).callerless.get(alias) ?? undefined;
