import { afterEach, describe, expect, it, vi } from 'vitest';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';

// Env must be set BEFORE the handler module is imported — it reads these table
// names into module-level consts at load time.
process.env.PRINCIPALS_SEEN_TABLE = 'test-principals-seen';
process.env.PRINCIPAL_ACTIVITY_TABLE = 'test-principal-activity';

const ddbSendMock = vi.fn();
vi.mock('../src/shared/ddb.js', () => ({
  ddb: { send: (cmd: unknown) => ddbSendMock(cmd) },
}));

const { handler } = await import('../src/api/identities/index.js');

const meEvent = (
  claims: Record<string, string | string[]>,
  qs: Record<string, string> = {},
): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /me/activity',
    requestContext: { authorizer: { jwt: { claims } } },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

const centralEvent = (qs: Record<string, string>): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /admin/activity',
    requestContext: { authorizer: { jwt: { claims: { 'cognito:groups': ['BBG-Admin-Wildcard'] } } } },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

describe('GET /me/activity limit parsing', () => {
  afterEach(() => ddbSendMock.mockReset());

  // /admin/activity clamps an explicit limit=0 up to 1 (only a missing or
  // non-numeric value falls back to the default of 50). The self-service feed
  // should treat the same query parameter the same way.
  it('clamps limit=0 up to 1 instead of falling back to the default page size', async () => {
    ddbSendMock.mockResolvedValue({ Items: [] });
    await handler(centralEvent({ limit: '0', days: '1' }));
    const adminCmd = ddbSendMock.mock.calls[0][0] as { input: { Limit: number } };
    expect(adminCmd.input.Limit).toBe(1);

    ddbSendMock.mockClear();
    const r = (await handler(meEvent({ 'bbg:principal': 'arn:aws:iam::1:role/X' }, { limit: '0' }))) as {
      statusCode: number;
    };
    expect(r.statusCode).toBe(200);
    const meCmd = ddbSendMock.mock.calls[0][0] as { input: { Limit: number } };
    expect(meCmd.input.Limit).toBe(1);
  });

  it('still uses the default page size of 50 for a non-numeric limit', async () => {
    ddbSendMock.mockResolvedValue({ Items: [] });
    await handler(meEvent({ 'bbg:principal': 'arn:aws:iam::1:role/X' }, { limit: 'abc' }));
    const cmd = ddbSendMock.mock.calls[0][0] as { input: { Limit: number } };
    expect(cmd.input.Limit).toBe(50);
  });
});
