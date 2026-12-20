import { describe, expect, it } from 'vitest';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { callerScope, scopeAllows } from '../src/shared/api.js';

const eventWithClaims = (claims: Record<string, string | string[]>): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    requestContext: {
      authorizer: { jwt: { claims } },
    },
    queryStringParameters: {},
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

describe('callerScope bbg:scope account ids', () => {
  // A non-wildcard CallerScope only ever lists 12-digit account IDs,
  // whether it comes from bbg:scope or from the cognito:groups fallback.
  it.each([
    ['short id', '["1"]'],
    ['two-digit id', '["12"]'],
    ['leading space', '[" 111111111111"]'],
    ['empty string', '[""]'],
  ])('only returns 12-digit account ids from bbg:scope (%s)', (_label, scopeClaim) => {
    const scope = callerScope(eventWithClaims({ 'bbg:scope': scopeClaim }));
    expect(scope.isWildcard).toBe(false);
    for (const id of scope.accounts) {
      expect(id).toMatch(/^\d{12}$/);
    }
  });

  it('keeps valid 12-digit ids and drops malformed ones from bbg:scope', () => {
    const scope = callerScope(eventWithClaims({ 'bbg:scope': '["111111111111","1"]' }));
    expect(scope).toEqual({ accounts: ['111111111111'], isWildcard: false });
  });

  it('does not let a non-12-digit bbg:scope entry authorize that account', () => {
    const scope = callerScope(eventWithClaims({ 'bbg:scope': '["1"]' }));
    expect(scopeAllows(scope, '1')).toBe(false);
  });

  it('treats bbg:scope and cognito:groups the same for a malformed account id', () => {
    const fromGroups = callerScope(eventWithClaims({ 'cognito:groups': ['BBG-Admin-1'] }));
    const fromScope = callerScope(eventWithClaims({ 'bbg:scope': '["1"]' }));
    expect(fromGroups).toEqual({ accounts: [], isWildcard: false });
    expect(fromScope).toEqual(fromGroups);
  });

  it('still honours the wildcard entry in bbg:scope', () => {
    const scope = callerScope(eventWithClaims({ 'bbg:scope': '["*","111111111111"]' }));
    expect(scope).toEqual({ accounts: ['*'], isWildcard: true });
  });
});
