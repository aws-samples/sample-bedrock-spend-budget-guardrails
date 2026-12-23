import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

const NOW = Date.parse('2026-07-30T12:00:00.000Z');
const bucketDaysAgo = (n: number): string => `day#${new Date(NOW - n * 86400_000).toISOString().slice(0, 10)}`;

describe('GET /admin/activity with a cursor that carries no d', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
    ddbSendMock.mockReset();
  });

  it('reports a days window that covers every day bucket the page walks', async () => {
    // A cursor issued before `d` existed, for a 14-day window starting today:
    // b = today, f = today-13. The follow-up request carries no `days`.
    const cursor = Buffer.from(JSON.stringify({ b: bucketDaysAgo(0), f: bucketDaysAgo(13) }), 'utf8').toString(
      'base64url',
    );
    // Quiet install: every bucket is empty, so the page walks from b down to f.
    ddbSendMock.mockResolvedValue({ Items: [] });

    const r = (await handler(centralEvent({ cursor }))) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);

    const walked = new Set(
      ddbSendMock.mock.calls.map(
        (c) => (c[0] as { input: { ExpressionAttributeValues: Record<string, string> } }).input.ExpressionAttributeValues[':b'],
      ),
    );
    // The page walked all 14 day buckets down to the floor...
    expect(walked.size).toBe(14);
    expect(walked.has(bucketDaysAgo(13))).toBe(true);

    // ...so the `days` it reports must cover them, not fall back to the default 7.
    const body = JSON.parse(r.body) as { days: number; cursor?: string };
    expect(body.cursor).toBeUndefined();
    expect(body.days).toBeGreaterThanOrEqual(walked.size);
  });
});
