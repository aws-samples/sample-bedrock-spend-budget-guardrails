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

const listEvent = (claims: Record<string, string | string[]>): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /admin/identities',
    requestContext: { authorizer: { jwt: { claims } } },
    queryStringParameters: { periodHours: '24' },
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

// The JWT authorizer can hand an array claim to the Lambda as a real JS array
// (see requireAdmin). A `bbg:scope` delivered that way is a present scope and
// takes precedence over cognito:groups, exactly like the JSON-string form.
describe('GET /admin/identities with bbg:scope as a real array', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
  });

  it.each<[string, Record<string, string | string[]>]>([
    [
      'comma-string groups naming an account',
      { 'cognito:groups': 'BBG-Admin-111111111111,BBG-Admin-Foo', 'bbg:scope': [] },
    ],
    ['array groups naming an account', { 'cognito:groups': ['BBG-Admin-111111111111'], 'bbg:scope': [] }],
    ['wildcard group', { 'cognito:groups': ['BBG-Admin-Wildcard'], 'bbg:scope': [] }],
  ])('forbids a caller whose bbg:scope is an empty array (%s) without scanning PrincipalsSeen', async (_label, claims) => {
    const lastSeen = new Date(Date.now() - 60 * 1000).toISOString();
    ddbSendMock.mockResolvedValue({
      Items: [
        {
          principal: 'principal#arn:aws:iam::111111111111:role/Dev',
          principalType: 'AssumedRole',
          principalArn: 'arn:aws:iam::111111111111:role/Dev',
          firstSeen: lastSeen,
          lastSeen,
        },
      ],
    });
    const r = (await handler(listEvent(claims))) as { statusCode: number; body: string };
    expect({ statusCode: r.statusCode, body: JSON.parse(r.body) as unknown }).toEqual({
      statusCode: 403,
      body: { error: 'Forbidden' },
    });
    expect(ddbSendMock).not.toHaveBeenCalled();
  });

  it('limits a wildcard-group caller to the accounts in an array bbg:scope', async () => {
    const lastSeen = new Date(Date.now() - 60 * 1000).toISOString();
    const inScope = 'principal#arn:aws:iam::111111111111:role/Dev';
    const outOfScope = 'principal#arn:aws:iam::999999999999:role/Prod';
    ddbSendMock.mockResolvedValueOnce({
      Items: [
        { principal: inScope, principalType: 'AssumedRole', principalArn: 'arn:aws:iam::111111111111:role/Dev', firstSeen: lastSeen, lastSeen },
        { principal: outOfScope, principalType: 'AssumedRole', principalArn: 'arn:aws:iam::999999999999:role/Prod', firstSeen: lastSeen, lastSeen },
      ],
    });
    const r = (await handler(
      listEvent({ 'cognito:groups': ['BBG-Admin-Wildcard'], 'bbg:scope': ['111111111111'] }),
    )) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.body) as { items: Array<{ principal: string }> };
    expect(body.items.map((i) => i.principal)).toEqual([inScope]);
  });
});
