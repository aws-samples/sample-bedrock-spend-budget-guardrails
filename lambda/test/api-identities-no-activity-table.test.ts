import { afterEach, describe, expect, it, vi } from 'vitest';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';

// A deployment without the PrincipalActivity table. Env must be set BEFORE the
// handler module is imported — it reads these table names into module-level
// consts at load time.
process.env.PRINCIPALS_SEEN_TABLE = 'test-principals-seen';
delete process.env.PRINCIPAL_ACTIVITY_TABLE;

const ddbSendMock = vi.fn();
vi.mock('../src/shared/ddb.js', () => ({
  ddb: { send: (cmd: unknown) => ddbSendMock(cmd) },
}));

const { handler } = await import('../src/api/identities/index.js');

const activityEvent = (
  qs: Record<string, string>,
  groups: string[],
): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /admin/principal-activity',
    requestContext: { authorizer: { jwt: { claims: { 'cognito:groups': groups } } } },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

const call = async (
  qs: Record<string, string>,
  groups: string[],
): Promise<{ statusCode: number; body: unknown }> => {
  const r = (await handler(activityEvent(qs, groups))) as { statusCode: number; body: string };
  return { statusCode: r.statusCode, body: JSON.parse(r.body) };
};

describe('GET /admin/principal-activity without a PrincipalActivity table', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
  });

  it('forbids a per-account admin a principal outside their scope', async () => {
    // Admin of 111111111111 only, asking for a role in 222222222222.
    expect(
      await call({ principal: 'arn:aws:iam::222222222222:role/x' }, ['BBG-Admin-111111111111']),
    ).toEqual({
      statusCode: 403,
      body: { error: 'Forbidden: principal is outside your scope' },
    });
    expect(ddbSendMock).not.toHaveBeenCalled();
  });

  it('400s when the principal query param is missing', async () => {
    expect(await call({}, ['BBG-Admin-Wildcard'])).toEqual({
      statusCode: 400,
      body: { error: 'principal required' },
    });
    expect(ddbSendMock).not.toHaveBeenCalled();
  });

  it('returns an empty timeline for an in-scope principal without querying DynamoDB', async () => {
    expect(
      await call({ principal: 'arn:aws:iam::111111111111:role/x' }, ['BBG-Admin-111111111111']),
    ).toEqual({
      statusCode: 200,
      body: { items: [] },
    });
    expect(ddbSendMock).not.toHaveBeenCalled();
  });
});
