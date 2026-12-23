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

const centralEvent = (qs: Record<string, string> = {}): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /admin/activity',
    requestContext: { authorizer: { jwt: { claims: { 'cognito:groups': ['BBG-Admin-Wildcard'] } } } },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

const dayBucket = (t: number): string => `day#${new Date(t).toISOString().slice(0, 10)}`;
const decodeCursor = (raw: string): { b: string; f: string; d?: number } =>
  JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { b: string; f: string; d?: number };

describe('GET /admin/activity cursor bounds', () => {
  afterEach(() => ddbSendMock.mockReset());

  it('does not walk day buckets after today when the cursor names future days', async () => {
    // No activity row can live in a future day bucket.
    ddbSendMock.mockResolvedValue({ Items: [] });
    const now = Date.now();
    const today = dayBucket(now);
    // Real days, b >= f, span under 364 days and inside d: every shape check
    // passes, but the whole window lies after today, so no first page could
    // have issued this cursor.
    const futureStart = dayBucket(now + 200 * 86400_000);
    const futureFloor = dayBucket(now + 30 * 86400_000);
    const cursor = Buffer.from(JSON.stringify({ b: futureStart, f: futureFloor, d: 365 }), 'utf8').toString(
      'base64url',
    );

    const r = (await handler(centralEvent({ cursor, limit: '50' }))) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);

    const queried = ddbSendMock.mock.calls.map(
      (c) => (c[0] as { input: { ExpressionAttributeValues: { ':b': string } } }).input.ExpressionAttributeValues[':b'],
    );
    const futureQueries = queried.filter((b) => b > today);
    const body = JSON.parse(r.body) as { items: unknown[]; cursor?: string };
    const next = body.cursor ? decodeCursor(body.cursor) : undefined;

    // Every Query targets a bucket no newer than today, and the returned
    // cursor does not send the client further into the future.
    expect(futureQueries).toEqual([]);
    expect(next === undefined || next.b <= today).toBe(true);
  });
});
