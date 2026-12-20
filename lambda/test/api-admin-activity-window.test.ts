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

type QueryCall = { input: { ExpressionAttributeValues: Record<string, string> } };

describe('GET /admin/activity (central feed) days window across pages', () => {
  beforeEach(() => {
    // Pin the clock mid-day so the walk cannot straddle a UTC midnight.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-30T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    ddbSendMock.mockReset();
  });

  it('reports the cursor window days on a page fetched with only cursor and limit', async () => {
    // Page 1: a 30-day window that fills mid-bucket, so the cursor's floor is today-29.
    const lek = { bucket: 'day#2026-07-30', sk: 'ts#2026-07-30T10:00:00.000Z#a', principal: 'principal#p' };
    ddbSendMock.mockResolvedValueOnce({
      Items: [{ principal: 'principal#p', sk: 'ts#2026-07-30T11:00:00.000Z#b', ts: 't', type: 'x', summary: 's' }],
      LastEvaluatedKey: lek,
    });
    const r1 = (await handler(centralEvent({ limit: '1', days: '30' }))) as { body: string };
    const page1 = JSON.parse(r1.body) as { cursor: string; days: number };
    expect(page1.days).toBe(30);
    expect(typeof page1.cursor).toBe('string');
    ddbSendMock.mockReset();

    // Page 2: the cursor alone, no `days` in the query.
    ddbSendMock.mockResolvedValue({ Items: [] });
    const r2 = (await handler(centralEvent({ cursor: page1.cursor, limit: '1' }))) as {
      statusCode: number;
      body: string;
    };
    expect(r2.statusCode).toBe(200);
    const page2 = JSON.parse(r2.body) as { days: number; cursor?: string };

    // The resumed walk runs down to the 30-day floor carried in the cursor...
    const buckets = ddbSendMock.mock.calls.map((c) => (c[0] as QueryCall).input.ExpressionAttributeValues[':b']);
    expect(buckets[0]).toBe('day#2026-07-30');
    expect(buckets[buckets.length - 1]).toBe('day#2026-07-01');
    expect(page2.cursor).toBeUndefined();

    // ...and the page reports that same 30-day window.
    expect(page2.days).toBe(page1.days);
  });

  it('reports the cursor window days even when a later page sends a different days', async () => {
    ddbSendMock.mockResolvedValueOnce({
      Items: [{ principal: 'principal#p', sk: 'ts#2026-07-30T11:00:00.000Z#b', ts: 't', type: 'x', summary: 's' }],
    });
    const r1 = (await handler(centralEvent({ limit: '1', days: '30' }))) as { body: string };
    const page1 = JSON.parse(r1.body) as { cursor: string; days: number };
    expect(typeof page1.cursor).toBe('string');
    ddbSendMock.mockReset();

    ddbSendMock.mockResolvedValue({ Items: [] });
    const r2 = (await handler(centralEvent({ cursor: page1.cursor, limit: '1', days: '1' }))) as { body: string };
    expect(JSON.parse(r2.body).days).toBe(30);
  });
});
