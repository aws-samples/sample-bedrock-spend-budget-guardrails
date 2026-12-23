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

const inScope = 'principal#arn:aws:iam::111111111111:role/in-scope';
const outOfScope = 'principal#arn:aws:iam::222222222222:role/out-of-scope';

describe('GET /admin/identities groups-claim compat scope', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
  });

  // Cognito group names may contain punctuation, including ','. A caller who
  // is in BBG-Admin-111111111111 and in a group literally named
  // 'Team,BBG-Admin-Wildcard' is NOT in BBG-Admin-Wildcard, so without a
  // bbg:scope claim their compat scope is account 111111111111 only. The
  // authorizer may deliver cognito:groups as a string; splitting that string
  // must not turn part of one group name into a wildcard group.
  it.each<[string, Record<string, string>]>([
    [
      'bracketed string, no bbg:scope',
      { 'cognito:groups': '[BBG-Admin-111111111111 Team,BBG-Admin-Wildcard]' },
    ],
  ])(
    'a group whose name merely contains BBG-Admin-Wildcard does not grant the unfiltered listing (%s)',
    async (_label, claims) => {
      ddbSendMock.mockResolvedValueOnce({
        Items: [
          { principal: inScope, principalArn: inScope.slice('principal#'.length), lastSeen: '2026-05-17T08:00:00.000Z' },
          {
            principal: outOfScope,
            principalArn: outOfScope.slice('principal#'.length),
            lastSeen: '2026-05-17T09:00:00.000Z',
          },
        ],
      });
      const event = {
        routeKey: 'GET /admin/identities',
        requestContext: { authorizer: { jwt: { claims } } },
        queryStringParameters: {},
      } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
      const r = (await handler(event)) as { statusCode: number; body: string };
      expect(r.statusCode).toBe(200);
      const body = JSON.parse(r.body) as { items: Array<{ principal: string }> };
      // Only the row in account 111111111111 may be listed.
      expect(body.items.map((i) => i.principal)).toEqual([inScope]);
    },
  );

  // In the comma form any name may be part of a comma-named group, so it
  // grants no scope at all (C2 scan 6 F-01).
  it('the comma-separated string form grants no scope (no bbg:scope)', async () => {
    const event = {
      routeKey: 'GET /admin/identities',
      requestContext: {
        authorizer: { jwt: { claims: { 'cognito:groups': 'BBG-Admin-111111111111,Team,BBG-Admin-Wildcard' } } },
      },
      queryStringParameters: {},
    } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
    const r = (await handler(event)) as { statusCode: number };
    expect(r.statusCode).toBe(403);
    expect(ddbSendMock).not.toHaveBeenCalled();
  });
});
