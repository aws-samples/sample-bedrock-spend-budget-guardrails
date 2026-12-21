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

const activityEvent = (
  qs: Record<string, string>,
  groups: string[] = ['BBG-Admin-Wildcard'],
): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /admin/principal-activity',
    requestContext: { authorizer: { jwt: { claims: { 'cognito:groups': groups } } } },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

describe('GET /admin/principal-activity limit parsing', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
  });

  // Same contract as GET /admin/activity: a missing/non-numeric limit falls
  // back to the default page size, but an explicit 0 clamps up to 1.
  it('clamps limit=0 up to 1 instead of falling back to the default page size', async () => {
    ddbSendMock.mockResolvedValueOnce({ Items: [] });
    const r = (await handler(
      activityEvent({ principal: 'principal#arn:aws:iam::111111111111:role/X', limit: '0' }),
    )) as { statusCode: number };
    expect(r.statusCode).toBe(200);
    const cmd = ddbSendMock.mock.calls[0][0] as { input: { Limit: number } };
    expect(cmd.input.Limit).toBe(1);
  });

  it('still uses the default page size when limit is non-numeric', async () => {
    ddbSendMock.mockResolvedValueOnce({ Items: [] });
    await handler(activityEvent({ principal: 'principal#arn:aws:iam::111111111111:role/X', limit: 'abc' }));
    const cmd = ddbSendMock.mock.calls[0][0] as { input: { Limit: number } };
    expect(cmd.input.Limit).toBe(50);
  });
});
