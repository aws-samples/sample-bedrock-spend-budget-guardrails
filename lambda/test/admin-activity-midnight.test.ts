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

const centralEvent = (qs: Record<string, string>): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /admin/activity',
    requestContext: { authorizer: { jwt: { claims: { 'cognito:groups': ['BBG-Admin-Wildcard'] } } } },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

type QueryInput = { input: { ExpressionAttributeValues: Record<string, string> } };

const queriedBuckets = (): string[] =>
  ddbSendMock.mock.calls.map((c) => (c[0] as QueryInput).input.ExpressionAttributeValues[':b']);

describe('GET /admin/activity at UTC midnight', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('keeps a days=1 window to a single page with no cursor when the clock ticks past midnight', async () => {
    // The clock moves 1 ms across UTC midnight while the request runs:
    // `new Date()` still reads 23:59:59.999, `Date.now()` already reads
    // 00:00:00.000 of the next day.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-30T23:59:59.999Z'));
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-07-31T00:00:00.000Z'));

    // Quiet install: every bucket is empty.
    ddbSendMock.mockResolvedValue({ Items: [] });

    // Follow cursors, bounded: a one-day window fits in one page.
    let cursor: string | undefined;
    let pages = 0;
    do {
      const qs: Record<string, string> = { days: '1' };
      if (cursor) qs.cursor = cursor;
      const r = (await handler(centralEvent(qs))) as { statusCode: number; body: string };
      expect(r.statusCode).toBe(200);
      cursor = JSON.parse(r.body).cursor as string | undefined;
      pages += 1;
    } while (cursor && pages < 5);

    const buckets = queriedBuckets();
    // A one-day window only ever touches the two days the clock straddled.
    const outside = buckets.filter((b) => b !== 'day#2026-07-30' && b !== 'day#2026-07-31');
    expect({ pages, outsideWindow: outside.length, oldest: outside.at(-1) }).toEqual({
      pages: 1,
      outsideWindow: 0,
      oldest: undefined,
    });
    expect(cursor).toBeUndefined();
  });

  it('ignores a cursor whose start day is older than its floor instead of paging forever', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-31T12:00:00.000Z'));
    ddbSendMock.mockResolvedValue({ Items: [] });

    // Hand-built (or corrupted) token with b one day before f.
    const bad = Buffer.from(JSON.stringify({ b: 'day#2026-07-29', f: 'day#2026-07-30' }), 'utf8').toString(
      'base64url',
    );
    const r = (await handler(centralEvent({ days: '1', cursor: bad }))) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    // Treated like any invalid cursor: a fresh first page for today.
    expect(queriedBuckets()).toEqual(['day#2026-07-31']);
    expect(JSON.parse(r.body).cursor).toBeUndefined();
  });

  it.each([
    ['a floor day that does not exist', { b: 'day#2026-03-05', f: 'day#2026-02-30' }],
    ['a start day that does not exist', { b: 'day#2026-99-99', f: 'day#2026-01-01' }],
  ])('ignores a cursor with %s instead of walking past it or failing', async (_label, c) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-31T12:00:00.000Z'));
    ddbSendMock.mockResolvedValue({ Items: [] });

    const token = Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
    const r = (await handler(centralEvent({ days: '1', cursor: token }))) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    expect(queriedBuckets()).toEqual(['day#2026-07-31']);
  });

  it.each([
    ['9999-12-31 back to 0001-01-01', { b: 'day#9999-12-31', f: 'day#0001-01-01' }, false],
    ['365 days', { b: 'day#2026-07-31', f: 'day#2025-07-31' }, false],
    ['364 days (the widest a days=365 page makes)', { b: 'day#2026-07-31', f: 'day#2025-08-01' }, true],
  ])('a cursor spanning %s is accepted: %s', async (_label, c, accepted) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-31T12:00:00.000Z'));
    ddbSendMock.mockResolvedValue({ Items: [] });

    const token = Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
    const r = (await handler(centralEvent({ days: '1', cursor: token }))) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    const buckets = queriedBuckets();
    if (accepted) {
      // Resumed at b with its own floor: walks 30 days and hands back a cursor.
      expect(buckets[0]).toBe(c.b);
      expect(buckets).toHaveLength(30);
    } else {
      // Rejected: a fresh one-day first page.
      expect(buckets).toEqual(['day#2026-07-31']);
    }
  });

  it('still accepts a cursor that starts on its floor day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-31T12:00:00.000Z'));
    ddbSendMock.mockResolvedValue({ Items: [] });

    const onFloor = Buffer.from(JSON.stringify({ b: 'day#2026-07-25', f: 'day#2026-07-25' }), 'utf8').toString(
      'base64url',
    );
    const r = (await handler(centralEvent({ cursor: onFloor }))) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    expect(queriedBuckets()).toEqual(['day#2026-07-25']);
    expect(JSON.parse(r.body).cursor).toBeUndefined();
  });
});
