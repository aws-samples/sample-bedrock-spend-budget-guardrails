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

interface QueryInput {
  ExpressionAttributeValues: Record<string, string>;
  Limit?: number;
  ExclusiveStartKey?: { sk: string };
}

describe('GET /me/activity legacy user#<email> partition', () => {
  afterEach(() => ddbSendMock.mockReset());

  it('reads a bounded number of pages from a legacy partition full of another user\'s rows', async () => {
    const email = 'shared@example.com';
    const legacyKey = `user#${email}`;
    // The legacy partition is keyed on an admin-typed address and here holds
    // only another user's rows, which the handler filters out.
    const foreignRows = Array.from({ length: 2000 }, (_, i) => ({
      principal: legacyKey,
      sk: `ts#2026-07-01T00:00:00.000Z#${String(100000 - i).padStart(6, '0')}`,
      ts: '2026-07-01T00:00:00.000Z',
      type: 'user.groups',
      summary: `other-${i}`,
      detail: { username: 'someone-else' },
    }));

    // Descending Query honouring Limit + ExclusiveStartKey.
    ddbSendMock.mockImplementation((cmd: { input: QueryInput }) => {
      const { ExpressionAttributeValues, Limit, ExclusiveStartKey } = cmd.input;
      if (ExpressionAttributeValues[':p'] !== legacyKey) return Promise.resolve({ Items: [] });
      const partition = foreignRows.filter((r) => !ExclusiveStartKey || r.sk < ExclusiveStartKey.sk);
      const items = partition.slice(0, Limit ?? partition.length);
      const last = items[items.length - 1];
      return Promise.resolve({
        Items: items,
        ...(last && partition.length > items.length ? { LastEvaluatedKey: { principal: legacyKey, sk: last.sk } } : {}),
      });
    });

    const r = (await handler(
      meEvent(
        {
          'bbg:principal': 'arn:aws:iam::1:role/X',
          'cognito:username': 'u',
          email,
          email_verified: 'true',
        },
        { limit: '1' },
      ),
    )) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body).items).toEqual([]);

    const legacyQueries = ddbSendMock.mock.calls.filter(
      (c) => (c[0] as { input: QueryInput }).input.ExpressionAttributeValues[':p'] === legacyKey,
    ).length;
    // One request must not walk the whole foreign partition one page at a
    // time: the read count has to stay bounded (as /admin/identities caps
    // itself at 30 Scan pages) no matter how many foreign rows the partition holds.
    expect(legacyQueries).toBeLessThanOrEqual(30);
  });
});
