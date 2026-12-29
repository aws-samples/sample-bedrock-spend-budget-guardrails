/**
 * Amazon Bedrock gateway (preview) model aliases.
 *
 * A request sent through a Bedrock gateway logs the alias the caller named as
 * its `modelId`. Live record shape, 2026-12-21 (role, session and alias names
 * anonymized, request id shortened):
 *
 *   { "operation": "Messages", "modelId": "my-chatbot",
 *     "input": { "inputTokenCount": 12 }, "output": { "outputTokenCount": 4 },
 *     "identity": { "arn": "arn:aws:sts::…:assumed-role/app-caller/app-session" } }
 *
 * The gateway's policy defined `my-chatbot` as an alias of
 * `anthropic.claude-haiku-4-5-20251001-v1:0`. Before this fix the meter keyed
 * the spend `model#my-chatbot`, could not price it, and the console listed
 * the alias as a model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { GetRoleCommand, IAMClient } from '@aws-sdk/client-iam';
import { PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { handler, type BedrockInvocationLog } from '../src/meter/index.js';
import { ddb } from '../src/shared/ddb.js';
import { metrics } from '../src/shared/powertools.js';
import {
  aliasesFromPolicy,
  clearGatewayAliasCache,
  hasNonIamAuthorizer,
  isBedrockModelId,
  resolveGatewayAlias,
} from '../src/shared/gateway-aliases.js';

vi.mock('../src/shared/ddb.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/shared/ddb.js')>(),
  ddb: { send: vi.fn(async () => ({})) },
}));

// Sign with fixed test credentials, never a developer's profile.
delete process.env.AWS_PROFILE;
process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLE';
process.env.AWS_SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';

/** The shape GET /gateways/{id}/policy-versions/{v} returns: the policy as a JSON string. */
const policyVersion = (groups: unknown[]) => ({
  policyVersion: '1',
  policyDocument: JSON.stringify({
    schema_version: 1,
    models: {
      resource_providers: [{ provider_id: 'bedrock-us', type: 'connector', connector_id: 'bedrock-runtime', geo: 'us' }],
      user_models: { model_groups: groups },
    },
  }),
});

const APP_ALIASES = [
  { type: 'alias', name: 'my-chatbot', model: 'anthropic.claude-haiku-4-5-20251001-v1:0' },
  { type: 'alias', name: 'my-gpt', model: 'openai.gpt-5.4' },
];

/** A fake gateway control plane: gateway id -> its active policy's model groups. */
const gatewayApi = (gateways: Record<string, unknown[]>) =>
  vi.fn(async (url: string | URL) => {
    const path = new URL(String(url)).pathname;
    if (path === '/gateways') {
      return Response.json({
        gatewaySummaries: Object.keys(gateways).map((gatewayId) => ({ gatewayId, activePolicyVersion: '1' })),
        nextToken: null,
      });
    }
    const id = path.match(/^\/gateways\/([^/]+)\/policy-versions\/1$/)?.[1];
    if (id && gateways[id]) return Response.json(policyVersion(gateways[id]));
    return new Response('{}', { status: 404 });
  });

const log: BedrockInvocationLog = {
  schemaType: 'ModelInvocationLog',
  timestamp: '2026-12-21T12:01:25Z',
  region: 'us-west-2',
  requestId: 'req_alias_1',
  operation: 'Messages',
  modelId: 'my-chatbot',
  input: { inputTokenCount: 12, cacheReadInputTokenCount: 0, cacheWriteInputTokenCount: 0 },
  output: { outputTokenCount: 4 },
};

const invoke = (l: BedrockInvocationLog) => handler({
  'detail-type': 'bbg.bedrock-invocation',
  detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(l) },
});

/** The payload the meter parked for the CloudTrail join (the log has no identity.arn). */
const parked = () => vi.mocked(ddb.send).mock.calls
  .map(([command]) => command)
  .filter((command): command is PutCommand => command instanceof PutCommand)
  .map((command) => command.input.Item!);

beforeEach(() => clearGatewayAliasCache());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('isBedrockModelId', () => {
  it.each([
    'anthropic.claude-haiku-4-5-20251001-v1:0',
    'us.amazon.nova-lite-v1:0',
    'openai.gpt-5.4',
    'arn:aws:bedrock:us-west-2:111122223333:application-inference-profile/abc123',
  ])('accepts %s', (id) => expect(isBedrockModelId(id)).toBe(true));

  it.each(['my-chatbot', 'chatbot-claude', 'my-assistant'])('rejects the gateway alias %s', (id) =>
    expect(isBedrockModelId(id)).toBe(false));
});

describe('aliasesFromPolicy', () => {
  it('reads the alias groups of a policy document string, and nothing else', () => {
    const doc = policyVersion([...APP_ALIASES, { type: 'fallback', name: 'x', model: 'y' }, { type: 'alias' }]);
    expect(aliasesFromPolicy(doc.policyDocument)).toEqual([
      { name: 'my-chatbot', model: 'anthropic.claude-haiku-4-5-20251001-v1:0' },
      { name: 'my-gpt', model: 'openai.gpt-5.4' },
    ]);
    expect(aliasesFromPolicy('not json')).toEqual([]);
    expect(aliasesFromPolicy({})).toEqual([]);
  });
});

describe('hasNonIamAuthorizer', () => {
  it('tells a token-authorized gateway from an IAM one', () => {
    expect(hasNonIamAuthorizer(JSON.stringify({ gateway: { authorizers: [{ type: 'CUSTOM_JWT' }] } }))).toBe(true);
    expect(hasNonIamAuthorizer({ gateway: { authorizers: [{ type: 'AWS_IAM' }] } })).toBe(false);
    expect(hasNonIamAuthorizer('not json')).toBe(false);
  });
});

describe('resolveGatewayAlias', () => {
  it('maps an alias to its model, signing the control-plane reads', async () => {
    const fetchMock = gatewayApi({ gw_a: APP_ALIASES });
    vi.stubGlobal('fetch', fetchMock);
    expect(await resolveGatewayAlias('my-chatbot', 'us-west-2')).toBe('anthropic.claude-haiku-4-5-20251001-v1:0');
    expect(await resolveGatewayAlias('unknown-alias', 'us-west-2')).toBeUndefined();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://bedrock.us-west-2.amazonaws.com/gateways');
    expect((init.headers as Record<string, string>).authorization).toMatch(/^AWS4-HMAC-SHA256 .*\/us-west-2\/bedrock\/aws4_request/);
    // Cached: the second lookup made no new calls (1 list + 1 policy read).
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('leaves an alias unresolved when two gateways give it different models', async () => {
    vi.stubGlobal('fetch', gatewayApi({
      gw_a: APP_ALIASES,
      gw_b: [{ type: 'alias', name: 'my-chatbot', model: 'amazon.nova-lite-v1:0' }],
      gw_c: [{ type: 'alias', name: 'my-gpt', model: 'openai.gpt-5.4' }],
    }));
    expect(await resolveGatewayAlias('my-chatbot', 'us-west-2')).toBeUndefined();
    // Same alias, same model in two gateways: still resolved.
    expect(await resolveGatewayAlias('my-gpt', 'us-west-2')).toBe('openai.gpt-5.4');
  });

  it('keeps the alias when the gateways cannot be read', async () => {
    const metric = vi.spyOn(metrics, 'addMetric');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"message":"denied"}', { status: 403 })));
    expect(await resolveGatewayAlias('my-chatbot', 'us-west-2')).toBeUndefined();
    expect(metric.mock.calls.some(([name]) => name === 'MeterGatewayAliasReadFailed')).toBe(true);
  });
});

describe('meter: a request sent through a gateway alias', () => {
  it('keys and prices it by the model the alias stands for, keeping the alias', async () => {
    vi.stubGlobal('fetch', gatewayApi({ gw_a: APP_ALIASES }));
    await invoke(log);
    const [item] = parked();
    expect(item.modelId).toBe('anthropic.claude-haiku-4-5-20251001-v1:0');
    expect(item.gatewayAlias).toBe('my-chatbot');
    expect(item.usage).toMatchObject({ inputTokens: 12, outputTokens: 4 });
  });

  it('writes the spend row under the model and adds the alias to the row', async () => {
    vi.stubGlobal('fetch', gatewayApi({ gw_a: APP_ALIASES }));
    mockClient(IAMClient).on(GetRoleCommand).resolves({
      Role: { Arn: 'arn:aws:iam::111122223333:role/app-caller' } as never,
    });
    await invoke({ ...log, identity: { arn: 'arn:aws:sts::111122223333:assumed-role/app-caller/app-session' } });
    const updates = vi.mocked(ddb.send).mock.calls
      .map(([command]) => command)
      .filter((command): command is TransactWriteCommand => command instanceof TransactWriteCommand)
      .flatMap((command) => command.input.TransactItems ?? [])
      .map((t) => t.Update)
      .filter((u) => u && String(u.Key?.sk).includes('#target#model#'));
    expect(updates).toHaveLength(1);
    expect(updates[0]!.Key).toEqual({
      principal: 'principal#arn:aws:iam::111122223333:role/app-caller',
      sk: 'period#2026-12#target#model#anthropic.claude-haiku-4-5-20251001-v1:0',
    });
    expect(updates[0]!.UpdateExpression).toContain('gatewayAliases :gwAlias');
    expect(updates[0]!.ExpressionAttributeValues![':gwAlias']).toEqual(new Set(['my-chatbot']));
  });

  it('keeps an alias no gateway defines as the key, as before', async () => {
    vi.stubGlobal('fetch', gatewayApi({}));
    await invoke({ ...log, modelId: 'my-assistant' });
    const [item] = parked();
    expect(item.modelId).toBe('my-assistant');
    expect(item.gatewayAlias).toBeUndefined();
  });

  it('never calls the gateway API for a model id', async () => {
    const fetchMock = gatewayApi({ gw_a: APP_ALIASES });
    vi.stubGlobal('fetch', fetchMock);
    await invoke({ ...log, modelId: 'anthropic.claude-haiku-4-5-20251001-v1:0' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(parked()[0].gatewayAlias).toBeUndefined();
  });
});
