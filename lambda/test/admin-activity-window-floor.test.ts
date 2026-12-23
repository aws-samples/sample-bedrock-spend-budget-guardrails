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

const encodeCursor = (c: Record<string, string>): string =>
  Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
const decodeCursor = (c: string): Record<string, string> =>
  JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as Record<string, string>;

const queriedBuckets = (): string[] =>
  ddbSendMock.mock.calls.map(
    (c) => (c[0] as { input: { ExpressionAttributeValues: Record<string, string> } }).input.ExpressionAttributeValues[':b'],
  );

const getPage = async (qs: Record<string, string>): Promise<{ cursor?: string }> => {
  const r = (await handler(centralEvent(qs))) as { statusCode: number; body: string };
  expect(r.statusCode).toBe(200);
  return JSON.parse(r.body) as { cursor?: string };
};

describe('GET /admin/activity query cap reached one day above the window floor', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-31T12:00:00.000Z'));
    // Quiet install: every day bucket is empty and drains in a single Query.
    ddbSendMock.mockResolvedValue({ Items: [] });
  });
  afterEach(() => {
    vi.useRealTimers();
    ddbSendMock.mockReset();
  });

  it('returns a cursor to the floor day when days=31 uses up the query cap before reaching it', async () => {
    // days=31 → 2026-07-31 back to the floor 2026-07-01: 31 buckets, 30 Queries per invocation.
    const floor = 'day#2026-07-01';
    const page1 = await getPage({ days: '31' });
    expect(queriedBuckets()).toHaveLength(30);
    expect(queriedBuckets()).not.toContain(floor);
    expect(page1.cursor).toBeDefined();
    expect(decodeCursor(page1.cursor as string)).toEqual({ b: floor, f: floor, d: 31 });

    // Following the cursor reads the floor day and ends the walk.
    ddbSendMock.mockClear();
    const page2 = await getPage({ cursor: page1.cursor as string });
    expect(queriedBuckets()).toEqual([floor]);
    expect(page2.cursor).toBeUndefined();
  });

  it('returns a cursor to the floor day when a resumed page has exactly 31 days left', async () => {
    const floor = 'day#2026-05-31';
    const page = await getPage({ cursor: encodeCursor({ b: 'day#2026-06-30', f: floor }) });
    expect(queriedBuckets()).toHaveLength(30);
    expect(queriedBuckets()).not.toContain(floor);
    expect(page.cursor).toBeDefined();
    expect(decodeCursor(page.cursor as string)).toEqual({ b: floor, f: floor });
  });

  it('returns no cursor when the floor day is drained by the last allowed Query', async () => {
    // days=30 → 30 buckets: the 30th Query drains the floor, nothing is pending.
    const floor = 'day#2026-07-02';
    const page = await getPage({ days: '30' });
    expect(queriedBuckets()).toHaveLength(30);
    expect(queriedBuckets()[29]).toBe(floor);
    expect(page.cursor).toBeUndefined();
  });

  it('returns a mid-bucket cursor when a type filter keeps the walk on a partly read floor day', async () => {
    // days=1: today is the floor. The filter matches nothing on each page, but
    // DynamoDB keeps handing back a LastEvaluatedKey for more of the day.
    const floor = 'day#2026-07-31';
    const lek = { bucket: floor, sk: 'ts#2026-07-31T08:00:00.000Z#abc', principal: 'principal#p' };
    ddbSendMock.mockResolvedValue({ Items: [], LastEvaluatedKey: lek });
    const page = await getPage({ days: '1', type: 'enforcement.released' });
    expect(queriedBuckets()).toHaveLength(30);
    expect(new Set(queriedBuckets())).toEqual(new Set([floor]));
    expect(page.cursor).toBeDefined();
    expect(decodeCursor(page.cursor as string)).toEqual({
      b: floor,
      sk: lek.sk,
      p: lek.principal,
      f: floor,
      d: 1,
      t: 'enforcement.released',
    });

    // The next page resumes inside the floor day and ends once it drains.
    ddbSendMock.mockReset();
    ddbSendMock.mockResolvedValue({ Items: [] });
    const page2 = await getPage({ cursor: page.cursor as string, type: 'enforcement.released' });
    const resumed = ddbSendMock.mock.calls[0][0] as { input: { ExclusiveStartKey?: Record<string, string> } };
    expect(resumed.input.ExclusiveStartKey).toEqual(lek);
    expect(page2.cursor).toBeUndefined();
  });

  it('ends the walk when the floor drains partway through a page', async () => {
    // days=3 with rows on the middle day: well under the cap, so no cursor.
    ddbSendMock.mockImplementation(async (cmd: { input: { ExpressionAttributeValues: Record<string, string> } }) =>
      cmd.input.ExpressionAttributeValues[':b'] === 'day#2026-07-30'
        ? { Items: [{ principal: 'principal#p', ts: '2026-07-30T10:00:00.000Z', type: 'x' }] }
        : { Items: [] },
    );
    const page = await getPage({ days: '3' });
    expect(queriedBuckets()).toEqual(['day#2026-07-31', 'day#2026-07-30', 'day#2026-07-29']);
    expect(page.cursor).toBeUndefined();
  });
});
