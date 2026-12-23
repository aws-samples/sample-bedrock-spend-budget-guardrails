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
const { callerScope } = await import('../src/shared/api.js');

const centralEvent = (claims: Record<string, string | string[]>): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /admin/activity',
    requestContext: { authorizer: { jwt: { claims } } },
    queryStringParameters: {},
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

// The JWT authorizer can deliver an array claim in its bracketed form
// (`[a b]`, see groupsClaim). A bbg:scope that names exactly one account stays
// a one-account scope in that form too, whatever digits the account id has,
// and never falls back to the wider cognito:groups.
describe('bbg:scope naming one account in the bracketed array form', () => {
  afterEach(() => ddbSendMock.mockReset());

  it('keeps a one-account scope narrow whether or not the account id has a leading zero', () => {
    const groups = ['BBG-Admin-Wildcard'];
    const noLeadingZero = callerScope(centralEvent({ 'cognito:groups': groups, 'bbg:scope': '[111111111111]' }));
    const leadingZero = callerScope(centralEvent({ 'cognito:groups': groups, 'bbg:scope': '[012345678901]' }));
    expect(noLeadingZero.isWildcard).toBe(false);
    expect(leadingZero.isWildcard).toBe(false);
    expect(leadingZero.accounts).toEqual(['012345678901']);
  });

  it('refuses the central activity feed to a caller whose scope names one account', async () => {
    ddbSendMock.mockResolvedValue({ Items: [] });
    const r = (await handler(
      centralEvent({ 'cognito:groups': ['BBG-Admin-Wildcard'], 'bbg:scope': '[012345678901]' }),
    )) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(403);
    expect(ddbSendMock).not.toHaveBeenCalled();
  });
});
