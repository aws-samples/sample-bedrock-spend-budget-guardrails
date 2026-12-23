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
const { callerScope, requireAdmin } = await import('../src/shared/api.js');

// A token without bbg:scope whose cognito:groups claim arrives in the
// comma-separated form. Cognito group names may contain commas, so
// 'Team,BBG-Admin-222222222222' may be the single group of that name rather
// than membership of BBG-Admin-222222222222.
const commaGroupEvent = (principal: string): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /admin/principal-activity',
    requestContext: {
      authorizer: { jwt: { claims: { 'cognito:groups': 'Team,BBG-Admin-222222222222' } } },
    },
    queryStringParameters: { principal },
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

describe('legacy cognito:groups fallback in the comma-separated form', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
  });

  it('grants no account scope from a comma-separated groups claim', () => {
    const event = commaGroupEvent('principal#arn:aws:iam::222222222222:role/x');
    // Like BBG-Admin-Wildcard, a BBG-Admin-<account> group is only honored
    // from a form that names each group exactly.
    expect(callerScope(event)).toEqual({ accounts: [], isWildcard: false });
  });

  it('forbids the principal-activity timeline for an account named only in a comma-separated groups claim', async () => {
    ddbSendMock.mockResolvedValue({
      Items: [{ ts: '2026-07-30T00:00:00.000Z', type: 'threshold.warning', summary: 's', detail: {} }],
    });
    const event = commaGroupEvent('principal#arn:aws:iam::222222222222:role/x');
    expect(requireAdmin(event)).toBe(true);
    const r = (await handler(event)) as { statusCode: number; body: string };
    expect({ statusCode: r.statusCode, ddbCalls: ddbSendMock.mock.calls.length, body: JSON.parse(r.body) }).toEqual({
      statusCode: 403,
      ddbCalls: 0,
      body: { error: 'Forbidden' },
    });
  });
});
