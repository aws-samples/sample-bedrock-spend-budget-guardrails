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

// Cognito group names may contain brackets, so `[BBG-Admin-Wildcard]` is a
// legal group name distinct from `BBG-Admin-Wildcard`. A caller whose only
// group is that name, delivered as a plain string, arrives as the claim
// '[BBG-Admin-Wildcard]', which is also the bracketed form of
// ['BBG-Admin-Wildcard']. Like the comma form 'Team,BBG-Admin-Wildcard', it
// does not name the wildcard group exactly and must not grant super-admin scope.
const BRACKET_NAMED_GROUP = '[BBG-Admin-Wildcard]';

const eventWithGroupsString = (
  routeKey: string,
  groups: string,
): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey,
    requestContext: { authorizer: { jwt: { claims: { 'cognito:groups': groups } } } },
    queryStringParameters: {},
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

describe('a single group whose name is wrapped in brackets', () => {
  afterEach(() => ddbSendMock.mockReset());

  it('does not derive wildcard scope from a bracket-named group without bbg:scope', () => {
    const scope = callerScope(eventWithGroupsString('GET /admin/activity', BRACKET_NAMED_GROUP));
    expect(scope.isWildcard).toBe(false);
    expect(scope.accounts).not.toContain('*');
  });

  it('does not open the super-admin-only central activity feed to a bracket-named group', async () => {
    ddbSendMock.mockResolvedValue({
      Items: [
        {
          principal: 'principal#arn:aws:iam::111122223333:role/X',
          sk: 'ts#2026-07-30T00:00:00.000Z#a',
          ts: '2026-07-30T00:00:00.000Z',
          type: 'threshold.warning',
          summary: 'central feed row',
          accountId: '111122223333',
        },
      ],
    });
    const r = (await handler(eventWithGroupsString('GET /admin/activity', BRACKET_NAMED_GROUP))) as {
      statusCode: number;
      body: string;
    };
    expect(r.statusCode).toBe(403);
    expect(ddbSendMock).not.toHaveBeenCalled();
  });

  it('still derives wildcard scope from a bracketed list of several groups', () => {
    const scope = callerScope(eventWithGroupsString('GET /admin/activity', '[Users BBG-Admin-Wildcard]'));
    expect(scope).toEqual({ accounts: ['*'], isWildcard: true });
  });
});
