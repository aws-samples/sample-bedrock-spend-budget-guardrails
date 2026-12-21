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

describe('GET /me/activity: one event stored under two of the caller\'s keys', () => {
  afterEach(() => ddbSendMock.mockReset());

  it('returns an event stored under both principal#<arn> and the identity-lens key only once', async () => {
    const arnKey = 'principal#arn:aws:iam::1:role/X';
    const lensKey = 'principal#sso-user#me@example.com';
    const row = (principal: string, day: string, summary: string) => ({
      principal,
      sk: `ts#2026-07-${day}T00:00:00.000Z#${summary}`,
      ts: `2026-07-${day}T00:00:00.000Z`,
      type: 'enforcement.applied',
      summary,
    });
    // The same event (same sk) is recorded under the caller's ARN partition
    // and under their identity-lens partition; an older, distinct event sits
    // only under the ARN partition.
    const rows = [row(arnKey, '30', 'shared'), row(lensKey, '30', 'shared'), row(arnKey, '29', 'older')];
    // Descending Query honouring Limit + ExclusiveStartKey.
    ddbSendMock.mockImplementation(
      (cmd: {
        input: {
          ExpressionAttributeValues: Record<string, string>;
          Limit?: number;
          ExclusiveStartKey?: { sk: string };
        };
      }) => {
        const { ExpressionAttributeValues, Limit, ExclusiveStartKey } = cmd.input;
        const principal = ExpressionAttributeValues[':p'];
        const partition = rows
          .filter((r) => r.principal === principal && (!ExclusiveStartKey || r.sk < ExclusiveStartKey.sk))
          .sort((a, b) => b.sk.localeCompare(a.sk));
        const items = partition.slice(0, Limit ?? Infinity);
        const last = items[items.length - 1];
        return Promise.resolve({
          Items: items,
          ...(last && partition.length > items.length ? { LastEvaluatedKey: { principal, sk: last.sk } } : {}),
        });
      },
    );

    const r = (await handler(
      meEvent(
        { 'bbg:principal': 'arn:aws:iam::1:role/X', email: 'me@example.com', email_verified: 'true' },
        { limit: '2' },
      ),
    )) as { statusCode: number; body: string };

    expect(r.statusCode).toBe(200);
    const items = JSON.parse(r.body).items as Array<{ summary: string }>;
    // The shared event is shown once, and the second slot goes to the older event.
    expect(items.map((i) => i.summary)).toEqual(['shared', 'older']);
  });
});
