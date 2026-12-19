/**
 * The gateway trusts the identity claims of the JWT it is given, so API
 * Gateway's JWT authorizer must check the signature, the issuer (this user
 * pool) and the audience (this app client) on every gateway route. API Gateway
 * validates `aud`, or `client_id` when there is no `aud`; the gateway Lambda
 * itself then admits only ID tokens (token_use 'id'), whose `aud` is the app
 * client ID.
 * Docs: https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-jwt-authorizer.html
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { DataStack } from '../lib/data-stack.js';
import { GatewayStack } from '../lib/gateway-stack.js';
import { NetworkAndAuthStack } from '../lib/network-and-auth-stack.js';

const env = { account: '123456789012', region: 'us-west-2' };
const app = new cdk.App();
const data = new DataStack(app, 'Data', { env, stagePrefix: 'prod' });
const auth = new NetworkAndAuthStack(app, 'Auth', { env, stagePrefix: 'prod' });
const gateway = new GatewayStack(app, 'Gateway', { env, stagePrefix: 'prod', auth, data });
const template = Template.fromStack(gateway);
const authTemplate = Template.fromStack(auth);

const logicalId = (t: Template, type: string): string => {
  const ids = Object.keys(t.findResources(type));
  expect(ids).toHaveLength(1);
  return ids[0];
};

describe('gateway JWT authorizer', () => {
  const authorizers = template.findResources('AWS::ApiGatewayV2::Authorizer');
  const [authorizerId, authorizer] = Object.entries(authorizers)[0] ?? [];

  it('is the only authorizer, of type JWT', () => {
    expect(Object.keys(authorizers)).toHaveLength(1);
    expect(authorizer?.Properties?.AuthorizerType).toBe('JWT');
    expect(authorizer?.Properties?.IdentitySource).toEqual(['$request.header.Authorization']);
  });

  it("checks the issuer: this user pool's Cognito issuer URL", () => {
    const issuer = JSON.stringify(authorizer?.Properties?.JwtConfiguration?.Issuer);
    expect(issuer).toContain('https://cognito-idp.');
    // The pool ID arrives as a cross-stack import of the Auth stack's pool.
    const poolId = logicalId(authTemplate, 'AWS::Cognito::UserPool');
    expect(issuer).toContain(poolId);
  });

  it("checks the audience: this app client's ID, and nothing else", () => {
    const audience = authorizer?.Properties?.JwtConfiguration?.Audience as unknown[];
    expect(audience).toHaveLength(1);
    const clientId = logicalId(authTemplate, 'AWS::Cognito::UserPoolClient');
    expect(JSON.stringify(audience[0])).toContain(clientId);
  });

  it('guards every gateway route', () => {
    const routes = Object.values(template.findResources('AWS::ApiGatewayV2::Route'));
    const keys = routes.map((r) => r.Properties?.RouteKey).sort();
    expect(keys).toEqual(['POST /gateway/agents/{agentId}', 'POST /gateway/invoke']);
    for (const r of routes) {
      expect(r.Properties?.AuthorizationType).toBe('JWT');
      expect(r.Properties?.AuthorizerId).toEqual({ Ref: authorizerId });
    }
  });
});
