/**
 * The attack: a gateway user whose per-user deny is in place changes their own
 * email (left unverified, or verified at a second address they own) and calls
 * the gateway again. The deny must still apply.
 *
 * The test drives the real gateway handler (STS and Bedrock mocked) and the
 * real deny builder, against the real synthesized Cognito user pool and app
 * client. Cognito itself is modelled from its documented rules:
 * - An app client may write an attribute only if it is in the client's
 *   WriteAttributes (all attributes when WriteAttributes is unset) or is a
 *   required attribute; otherwise UpdateUserAttributes returns
 *   NotAuthorizedException.
 * - A self-service email change sets email_verified to false, unless the pool
 *   lists email in UserAttributeUpdateSettings.AttributesRequireVerificationBeforeUpdate,
 *   in which case the old email stays until the new one is verified.
 * Docs: https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-attributes.html
 * and https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-email-phone-verification.html
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { mockClient } from 'aws-sdk-client-mock';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NetworkAndAuthStack } from '../lib/network-and-auth-stack.js';

process.env.INVOKE_ROLE_ARN = 'arn:aws:iam::111122223333:role/bbg-gateway-invoke';

type DenyPolicy = { Statement: Array<{ Condition?: Record<string, Record<string, string>> }> };
let handler: (e: APIGatewayProxyEventV2WithJWTAuthorizer) => Promise<unknown>;
let buildDenyPolicy: (i: Record<string, unknown>) => DenyPolicy;
type TriggerEvent = {
  request: { userAttributes: Record<string, string>; groupConfiguration: { groupsToOverride: string[] } };
  response: {
    claimsAndScopeOverrideDetails?: { idTokenGeneration?: { claimsToAddOrOverride?: Record<string, string> } };
  };
};
let preTokenGen: (e: TriggerEvent, c: unknown, cb: unknown) => Promise<TriggerEvent>;

// Loaded at run time so the infra build does not compile lambda sources.
const lambdaSrc = (p: string): string => pathToFileURL(path.resolve(__dirname, '../../lambda/src', p)).href;
beforeAll(async () => {
  ({ handler } = await import(lambdaSrc('gateway/index.ts')));
  ({ buildDenyPolicy } = await import(lambdaSrc('shared/policies.ts')));
  ({ handler: preTokenGen } = await import(lambdaSrc('pre-token-gen/index.ts')));
});

const sts = mockClient(STSClient);
const bedrock = mockClient(BedrockRuntimeClient);

// ---- The deployed pool, from the real stack --------------------------------
const template = Template.fromStack(
  new NetworkAndAuthStack(new cdk.App(), 'Auth', {
    stagePrefix: 'prod',
    env: { account: '123456789012', region: 'us-west-2' },
  }),
);
const only = (type: string) => {
  const found = Object.values(template.findResources(type));
  expect(found).toHaveLength(1);
  return found[0].Properties as Record<string, unknown>;
};
const pool = only('AWS::Cognito::UserPool');
const appClient = only('AWS::Cognito::UserPoolClient');

const clientMayWrite = (attr: string): boolean => {
  const write = appClient.WriteAttributes as string[] | undefined;
  const schema = (pool.Schema as Array<{ Name: string; Required?: boolean }> | undefined) ?? [];
  if (schema.some((s) => s.Name === attr && s.Required)) return true;
  return write === undefined || write.includes(attr);
};
const keepsOriginalUntilVerified = (attr: string): boolean => {
  const s = pool.UserAttributeUpdateSettings as
    | { AttributesRequireVerificationBeforeUpdate?: string[] }
    | undefined;
  return (s?.AttributesRequireVerificationBeforeUpdate ?? []).includes(attr);
};

// ---- A user and a model of Cognito's self-service email change -------------
interface User {
  sub: string;
  email: string;
  email_verified: 'true' | 'false';
  team: string;
  pendingEmail?: string;
}

/** UpdateUserAttributes({ email }) with the user's own access token. */
const changeOwnEmail = (u: User, email: string): void => {
  if (!clientMayWrite('email')) return; // NotAuthorizedException: nothing changes
  if (keepsOriginalUntilVerified('email')) {
    u.pendingEmail = email;
    return;
  }
  u.email = email;
  u.email_verified = 'false';
};

/** VerifyUserAttribute with the code sent to the new address the user owns. */
const verifyOwnEmail = (u: User): void => {
  if (u.pendingEmail) {
    u.email = u.pendingEmail;
    delete u.pendingEmail;
  }
  if (clientMayWrite('email')) u.email_verified = 'true';
};

// ---- The gateway call and the deny check -----------------------------------
// Claims as API Gateway's JWT authorizer passes them for each Cognito token
// type, plus the claims the real pre-token-generation trigger adds (it runs
// for managed-login, API and refresh token issuance alike):
// - a full ID token carries the user's readable attributes;
// - a scope-limited ID token (managed login, scope=openid email) carries only
//   sub, email and email_verified of them, so no custom:team;
// - an access token carries no email, email_verified or custom claims.
// https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-the-id-token.html
// https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-the-access-token.html
// https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-lambda-pre-token-generation.html
type Token = 'id' | 'id-openid-email' | 'access';
const claimsFor = async (u: User, token: Token): Promise<Record<string, string>> => {
  const attrs = { sub: u.sub, email: u.email, email_verified: u.email_verified, 'custom:team': u.team };
  const out = await preTokenGen(
    { request: { userAttributes: attrs, groupConfiguration: { groupsToOverride: [] } }, response: {} },
    {},
    () => undefined,
  );
  const added = out.response.claimsAndScopeOverrideDetails?.idTokenGeneration?.claimsToAddOrOverride ?? {};
  if (token === 'id') return { ...attrs, token_use: 'id', ...added };
  if (token === 'id-openid-email')
    return { sub: u.sub, email: u.email, email_verified: u.email_verified, token_use: 'id', ...added };
  return { sub: u.sub, token_use: 'access', client_id: 'app-client', scope: 'aws.cognito.signin.user.admin' };
};

/** The session the gateway opened for the call, or undefined when it refused it. */
const callGateway = async (u: User, token: Token = 'id') => {
  sts.resetHistory();
  const r = (await handler({
    routeKey: 'POST /gateway/invoke',
    body: JSON.stringify({ modelId: 'amazon.nova-micro-v1:0', prompt: 'hi' }),
    isBase64Encoded: false,
    requestContext: { authorizer: { jwt: { claims: await claimsFor(u, token), scopes: [] } } },
  } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer)) as { statusCode: number };
  if (sts.commandCalls(AssumeRoleCommand).length === 0) expect(r.statusCode).toBe(403);
  const calls = sts.commandCalls(AssumeRoleCommand);
  if (calls.length === 0) return undefined; // refused: no credentials, no Bedrock call
  expect(calls).toHaveLength(1);
  const input = calls[0].args[0].input;
  const context: Record<string, string> = { 'aws:SourceIdentity': String(input.SourceIdentity) };
  for (const t of input.Tags ?? []) context[`aws:PrincipalTag/${t.Key}`] = String(t.Value);
  return context;
};

/**
 * True when the user stays blocked: the gateway refused the call, or the
 * deny's StringEquals condition matches the session it opened.
 */
const denyApplies = (deny: DenyPolicy, session: Record<string, string> | undefined) =>
  session === undefined ||
  deny.Statement.every((s) =>
    Object.entries(s.Condition?.StringEquals ?? {}).every(([k, v]) => session[k] === v),
  );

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

const denyKinds: Array<[string, (s: Record<string, string>) => Record<string, unknown>]> = [
  ['sourceIdentity# deny', (s) => ({ sourceIdentity: s['aws:SourceIdentity'] })],
  ['email session-tag deny', (s) => ({ sessionTagKey: 'email', sessionTagValue: s['aws:PrincipalTag/email'] })],
  ['team session-tag deny', (s) => ({ sessionTagKey: 'team', sessionTagValue: s['aws:PrincipalTag/team'] })],
];

const newUser = (): User => ({
  sub: '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0',
  email: 'alice@example.com',
  email_verified: 'true',
  team: 'research',
});

/** The admin's per-user deny, keyed on the identity BBG saw for the user. */
const denyFromFirstCall = async (u: User, inputsFor: (s: Record<string, string>) => Record<string, unknown>) => {
  const before = await callGateway(u);
  expect(before).toBeDefined();
  const deny = buildDenyPolicy({ target: 'model#*', ...inputsFor(before!) });
  expect(denyApplies(deny, before)).toBe(true);
  return deny;
};

describe.each([
  ['left unverified', false],
  ['verified at a second address', true],
])('a gateway user changes their own email (%s)', (_label, verify) => {
  it.each(denyKinds)('the %s set before the change still applies', async (_kind, inputsFor) => {
    const user = newUser();
    const deny = await denyFromFirstCall(user, inputsFor);

    changeOwnEmail(user, 'alice+other@example.com');
    if (verify) verifyOwnEmail(user);

    expect(denyApplies(deny, await callGateway(user))).toBe(true);
  });
});

describe.each([
  ['their access token instead of their ID token', 'access'],
  ['a scope-limited ID token (scope=openid email)', 'id-openid-email'],
] as Array<[string, Token]>)('a gateway user sends %s', (_label, token) => {
  it.each(denyKinds)('the %s set from a full ID-token call still applies', async (_kind, inputsFor) => {
    const user = newUser();
    const deny = await denyFromFirstCall(user, inputsFor);
    expect(denyApplies(deny, await callGateway(user, token))).toBe(true);
  });
});
