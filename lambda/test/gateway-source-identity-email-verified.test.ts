import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';

// The gateway reads INVOKE_ROLE_ARN at module load.
process.env.INVOKE_ROLE_ARN = 'arn:aws:iam::111122223333:role/bbg-gateway-invoke';

vi.mock('../src/shared/powertools.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const sts = mockClient(STSClient);
const bedrock = mockClient(BedrockRuntimeClient);

const { handler } = await import('../src/gateway/index.js');

const SUB = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
// `bbg:team` is minted by the pre-token-generation trigger on every ID token.
const ID = { sub: SUB, token_use: 'id', email: 'alice@example.com', 'bbg:team': 'research' };

const invoke = (claims: Record<string, unknown>): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'POST /gateway/invoke',
    body: JSON.stringify({ modelId: 'amazon.nova-micro-v1:0', prompt: 'hi' }),
    isBase64Encoded: false,
    requestContext: { authorizer: { jwt: { claims, scopes: [] } } },
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

type Result = { statusCode: number; body: string };
const call = async (claims: Record<string, unknown>) => (await handler(invoke(claims))) as Result;

/** The AssumeRole input of the one call the handler made. */
const assumeRoleInput = () => {
  const calls = sts.commandCalls(AssumeRoleCommand);
  expect(calls).toHaveLength(1);
  return calls[0].args[0].input;
};
const tag = (input: ReturnType<typeof assumeRoleInput>, key: string) =>
  input.Tags?.find((t) => t.Key === key)?.Value;

beforeEach(() => {
  sts.reset();
  bedrock.reset();
  sts.on(AssumeRoleCommand).resolves({
    Credentials: {
      AccessKeyId: 'AKIDEXAMPLE',
      SecretAccessKey: 'secret',
      SessionToken: 'token',
      Expiration: new Date(Date.now() + 900_000),
    },
  });
  bedrock.on(ConverseCommand).resolves({
    output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    stopReason: 'end_turn',
    metrics: { latencyMs: 1 },
  });
});

// A per-user deny is keyed on the identity the gateway sets, so the gateway
// admits only an ID token with a verified email, and uses that email. It never
// falls back to sub: a caller it cannot pin to a verified email is refused.
describe('gateway admits only an ID token with a verified email', () => {
  it.each([
    ['the string "true"', 'true'],
    ['the boolean true', true],
  ])('uses the email when email_verified is %s', async (_label, verified) => {
    const r = await call({ ...ID, email_verified: verified });
    expect(r.statusCode).toBe(200);
    const input = assumeRoleInput();
    expect(input.SourceIdentity).toBe('alice@example.com');
    expect(tag(input, 'email')).toBe('alice@example.com');
    expect(tag(input, 'principal')).toBe(SUB);
    expect(tag(input, 'team')).toBe('research');
  });

  it.each([
    ['the string "false"', { email_verified: 'false' }],
    ['the boolean false', { email_verified: false }],
    ['missing', {}],
    ['"TRUE"', { email_verified: 'TRUE' }],
    ['"1"', { email_verified: '1' }],
  ])('refuses when email_verified is %s', async (_label, extra) => {
    const r = await call({ ...ID, email: 'alice+new@example.com', ...extra });
    expect(r.statusCode).toBe(403);
    expect(JSON.parse(r.body).error).toMatch(/email is not verified/i);
    expect(sts.commandCalls(AssumeRoleCommand)).toHaveLength(0);
  });

  // A scope-limited ID token (managed login, scope=openid email) carries no
  // custom:team, so the team tag must come from the trigger's bbg:team.
  it.each([
    ['missing, even with custom:team present', { 'bbg:team': undefined, 'custom:team': 'research' }],
    ['empty', { 'bbg:team': '' }],
  ])('refuses when bbg:team is %s', async (_label, extra) => {
    const r = await call({ ...ID, email_verified: 'true', ...extra });
    expect(r.statusCode).toBe(403);
    expect(JSON.parse(r.body).error).toMatch(/sign in again/i);
    expect(sts.commandCalls(AssumeRoleCommand)).toHaveLength(0);
  });

  it('tags a team with leading and trailing spaces exactly as before the upgrade', async () => {
    // Old tag: v2.1.0 gateway/index.ts:29, `String(claims['custom:team'] ?? 'default')`.
    const team = '  research  ';
    const oldTag = String(team ?? 'default');
    await call({ ...ID, email_verified: 'true', 'bbg:team': team, 'custom:team': team });
    expect(tag(assumeRoleInput(), 'team')).toBe(oldTag);
  });

  it('tags the team from bbg:team, not custom:team', async () => {
    await call({ ...ID, email_verified: 'true', 'custom:team': 'other' });
    expect(tag(assumeRoleInput(), 'team')).toBe('research');
  });

  it('refuses an ID token with no email', async () => {
    const r = await call({ sub: SUB, token_use: 'id', email_verified: 'true' });
    expect(r.statusCode).toBe(403);
    expect(sts.commandCalls(AssumeRoleCommand)).toHaveLength(0);
  });

  it.each([
    ['an access token', { token_use: 'access', client_id: 'app-client', scope: 'aws.cognito.signin.user.admin' }],
    ['a token with no token_use', { token_use: undefined }],
  ])('refuses %s, even with a verified email', async (_label, extra) => {
    const r = await call({ ...ID, email_verified: 'true', ...extra });
    expect(r.statusCode).toBe(403);
    expect(JSON.parse(r.body).error).toMatch(/ID token/);
    expect(sts.commandCalls(AssumeRoleCommand)).toHaveLength(0);
  });
});
