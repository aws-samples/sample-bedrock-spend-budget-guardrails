import { afterEach, describe, expect, it, vi } from 'vitest';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';

// Env must be set BEFORE the handler module is imported — it reads these table
// names into module-level consts at load time. This file loads it with
// PRINCIPAL_ACTIVITY_TABLE unset (activity log not configured).
process.env.PRINCIPALS_SEEN_TABLE = 'test-principals-seen';
delete process.env.PRINCIPAL_ACTIVITY_TABLE;

const ddbSendMock = vi.fn();
vi.mock('../src/shared/ddb.js', () => ({
  ddb: { send: (cmd: unknown) => ddbSendMock(cmd) },
}));

const { handler } = await import('../src/api/identities/index.js');

const meEvent = (claims: Record<string, string | string[]>): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /me/activity',
    requestContext: { authorizer: { jwt: { claims } } },
    queryStringParameters: {},
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

describe('GET /me/activity without an activity table', () => {
  afterEach(() => ddbSendMock.mockReset());

  it('reports mappedPrincipal:true for a caller with a bbg:principal claim, with no items and no query', async () => {
    const r = (await handler(
      meEvent({ 'cognito:groups': ['Users'], 'bbg:principal': 'arn:aws:iam::1:role/X', sub: 's' }),
    )) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    const b = JSON.parse(r.body);
    expect(b.items).toEqual([]);
    // A missing activity table means "no activity yet", not "no IAM mapping".
    expect(b.mappedPrincipal).toBe(true);
    expect(b.unmapped).toBe(false);
    expect(ddbSendMock).not.toHaveBeenCalled();
  });

  it('reports unmapped:true for a caller without a bbg:principal claim', async () => {
    const r = (await handler(meEvent({ 'cognito:groups': ['Users'], sub: 's' }))) as {
      statusCode: number;
      body: string;
    };
    expect(r.statusCode).toBe(200);
    const b = JSON.parse(r.body);
    expect(b.items).toEqual([]);
    expect(b.mappedPrincipal).toBe(false);
    expect(b.unmapped).toBe(true);
    expect(ddbSendMock).not.toHaveBeenCalled();
  });
});
