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

const adminEvent = (qs: Record<string, string> = {}): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    requestContext: {
      authorizer: { jwt: { claims: { 'cognito:groups': ['BBG-Admin-Wildcard'] } } },
    },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

// IdentitiesApi runs with a 10 s timeout (infra/lib/api-stack.ts).
const LAMBDA_TIMEOUT_MS = 10_000;
// A Scan page reads up to 1 MB before the FilterExpression applies; a
// conservative per-page round trip for that is 50 ms.
const SCAN_PAGE_MS = 50;
// A PrincipalsSeen table that takes 400 Scan pages (rows that have not yet
// rolled off via TTL are still read, then filtered out).
const TABLE_PAGES = 400;

describe('GET /admin/identities on a table with many Scan pages', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
  });

  it('stops scanning within the Lambda timeout and returns a page with a cursor', async () => {
    let elapsedMs = 0;
    let scanCalls = 0;
    ddbSendMock.mockImplementation(async () => {
      scanCalls += 1;
      elapsedMs += SCAN_PAGE_MS;
      const page = scanCalls;
      return {
        // Every page holds one recently seen principal; the rest of the page
        // was filtered out by `lastSeen >= :t`.
        Items: [{ principal: `principal#arn:aws:iam::1:user/u${page}`, lastSeen: new Date().toISOString() }],
        ...(page < TABLE_PAGES ? { LastEvaluatedKey: { principal: `principal#arn:aws:iam::1:user/u${page}` } } : {}),
      };
    });

    const r = (await handler(adminEvent({ periodHours: '720' }))) as { statusCode: number; body: string };

    // The handler must answer before Lambda kills the invocation; otherwise
    // the caller gets a gateway timeout with no items and no cursor.
    expect(
      elapsedMs,
      `handler issued ${scanCalls} sequential Scan calls (~${elapsedMs} ms of DynamoDB time) in one request`,
    ).toBeLessThanOrEqual(LAMBDA_TIMEOUT_MS);
    expect(r.statusCode).toBe(200);
    // The table was not fully read, so the response must hand back a cursor.
    expect(JSON.parse(r.body).cursor).toEqual(expect.any(String));
  });
});
