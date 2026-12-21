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

const centralEvent = (qs: Record<string, string>): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /admin/activity',
    requestContext: { authorizer: { jwt: { claims: { 'cognito:groups': ['BBG-Admin-Wildcard'] } } } },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

interface Row {
  bucket: string;
  sk: string;
  principal: string;
  type: string;
  summary: string;
}

interface QueryInput {
  IndexName: string;
  FilterExpression?: string;
  ExpressionAttributeValues: Record<string, string>;
  Limit: number;
  ExclusiveStartKey?: { sk: string; principal: string };
}

/**
 * Minimal in-memory byDay GSI: one partition per `bucket`, newest (highest sk)
 * first. Like DynamoDB, `Limit` caps the rows EVALUATED (before the
 * FilterExpression), and a Query that evaluates `Limit` rows returns a
 * LastEvaluatedKey naming the last one.
 */
const fakeByDay = (rows: Row[]) => (cmd: unknown) => {
  const input = (cmd as { input: QueryInput }).input;
  const bucket = input.ExpressionAttributeValues[':b'];
  const partition = rows
    .filter((r) => r.bucket === bucket)
    .sort((a, b) => (a.sk < b.sk ? 1 : a.sk > b.sk ? -1 : 0));
  const esk = input.ExclusiveStartKey;
  const start = esk ? partition.findIndex((r) => r.sk === esk.sk && r.principal === esk.principal) + 1 : 0;
  const evaluated = partition.slice(start, start + input.Limit);
  const type = input.ExpressionAttributeValues[':ty'];
  const items = input.FilterExpression ? evaluated.filter((r) => r.type === type) : evaluated;
  const last = evaluated[evaluated.length - 1];
  return Promise.resolve({
    Items: items.map((r) => ({ ...r, ts: r.sk.slice(3, 27) })),
    LastEvaluatedKey:
      evaluated.length === input.Limit && last
        ? { bucket: last.bucket, sk: last.sk, principal: last.principal }
        : undefined,
  });
};

const DAY_MS = 86400_000;
const NOW = Date.parse('2026-08-31T12:00:00.000Z');
const bucketDaysAgo = (n: number) => `day#${new Date(NOW - n * DAY_MS).toISOString().slice(0, 10)}`;

describe('GET /admin/activity — window across pages', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
    ddbSendMock.mockReset();
  });

  it('walks the whole days=30 window of a filtered feed when a page stops on a row whose sort key is not ts#-shaped', async () => {
    const principal = 'principal#arn:aws:iam::1:role/X';
    // 28 days ago: two rows of another type. The second one's sort key is not
    // `ts#<iso>`-shaped. 29 days ago (the window floor): the one matching row.
    const rows: Row[] = [
      { bucket: bucketDaysAgo(28), sk: 'ts#2026-08-03T10:00:00.000Z#a', principal, type: 'user.updated', summary: 'other-1' },
      { bucket: bucketDaysAgo(28), sk: 'legacy#2026-08-03#b', principal, type: 'user.updated', summary: 'other-2' },
      { bucket: bucketDaysAgo(29), sk: 'ts#2026-08-02T09:00:00.000Z#c', principal, type: 'threshold.warning', summary: 'wanted' },
    ];
    ddbSendMock.mockImplementation(fakeByDay(rows));

    const delivered: string[] = [];
    const reportedDays: number[] = [];
    let qs: Record<string, string> = { days: '30', type: 'threshold.warning', limit: '1' };
    // Follow the cursor chain like a client does: later pages send the cursor
    // and the filter, not `days` (the window travels in the cursor).
    for (let page = 0; page < 10; page += 1) {
      const r = (await handler(centralEvent(qs))) as { statusCode: number; body: string };
      expect(r.statusCode).toBe(200);
      const body = JSON.parse(r.body) as { items: Array<{ summary: string }>; cursor?: string; days: number };
      delivered.push(...body.items.map((i) => i.summary));
      reportedDays.push(body.days);
      if (!body.cursor) break;
      qs = { cursor: body.cursor, type: 'threshold.warning', limit: '1' };
    }

    // Once the chain ends, the matching row inside the 30-day window was returned ...
    expect(delivered).toEqual(['wanted']);
    // ... and every page walked the window the first page asked for.
    expect(reportedDays).toEqual(reportedDays.map(() => 30));
  });
});
