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

interface Row {
  principal: string;
  sk: string;
  ts: string;
  type: string;
  summary: string;
  detail?: Record<string, unknown>;
}

// Descending Query over an in-memory table that honours Limit and
// ExclusiveStartKey, returning a LastEvaluatedKey when the partition has more.
const serveTable = (rows: Row[]) =>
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
      const items = partition.slice(0, Limit ?? partition.length);
      const last = items[items.length - 1];
      return Promise.resolve({
        Items: items,
        ...(last && partition.length > items.length ? { LastEvaluatedKey: { principal, sk: last.sk } } : {}),
      });
    },
  );

describe('GET /me/activity legacy user#<email> partition', () => {
  afterEach(() => ddbSendMock.mockReset());

  it("returns the caller's own legacy row even when another user's newer rows share the email partition", async () => {
    const legacyKey = 'user#me@example.com';
    const row = (day: string, summary: string, username: string): Row => ({
      principal: legacyKey,
      sk: `ts#2026-07-${day}T00:00:00.000Z#${summary}`,
      ts: `2026-07-${day}T00:00:00.000Z`,
      type: 'user.created',
      summary,
      detail: { username },
    });
    // The address was reused: a different user's newer row sits above the
    // caller's own older user.created row in the same partition.
    serveTable([row('30', 'someone-else', 'other-user'), row('20', 'mine', 'u')]);

    const r = (await handler(
      meEvent(
        {
          'bbg:principal': 'arn:aws:iam::1:role/X',
          'cognito:username': 'u',
          email: 'me@example.com',
          email_verified: 'true',
        },
        { limit: '1' },
      ),
    )) as { statusCode: number; body: string };

    expect(r.statusCode).toBe(200);
    const items = JSON.parse(r.body).items as Array<{ summary: string }>;
    // The caller has exactly one event anywhere, so a limit of 1 must return it.
    expect(items.map((i) => i.summary)).toEqual(['mine']);
  });
});
