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

interface Row {
  bucket: string;
  sk: string;
  principal: string;
  ts: string;
  type: string;
  summary: string;
}

interface QueryInput {
  ExpressionAttributeValues: Record<string, string>;
  Limit: number;
  ExclusiveStartKey?: { sk?: string };
}

/**
 * A byDay GSI that answers Queries the way DynamoDB does: newest-first, start
 * after ExclusiveStartKey, read at most `Limit` rows, and return a
 * LastEvaluatedKey whenever the read stopped because `Limit` was reached, even
 * when that was the last row in the partition.
 */
const byDayIndex = (rows: Row[]) => async (cmd: { input: QueryInput }) => {
  const { ExpressionAttributeValues, Limit, ExclusiveStartKey } = cmd.input;
  const inBucket = rows
    .filter((r) => r.bucket === ExpressionAttributeValues[':b'])
    .sort((a, b) => (a.sk < b.sk ? 1 : a.sk > b.sk ? -1 : 0));
  const startSk = ExclusiveStartKey?.sk;
  const remaining = startSk === undefined ? inBucket : inBucket.filter((r) => r.sk < startSk);
  const page = remaining.slice(0, Limit);
  const last = page[page.length - 1];
  return {
    Items: page,
    ...(page.length === Limit && last
      ? { LastEvaluatedKey: { bucket: last.bucket, sk: last.sk, principal: last.principal } }
      : {}),
  };
};

const row = (sk: string, summary: string): Row => ({
  bucket: 'day#2026-07-30',
  sk: `ts#${sk}#a`,
  principal: 'principal#arn:aws:iam::1:role/X',
  ts: sk,
  type: 'threshold.warning',
  summary,
});

/** Follows cursors until the feed reports no more pages, recording each page. */
const walkAllPages = async (qs: Record<string, string>) => {
  const pages: Array<{ summaries: string[]; hasCursor: boolean }> = [];
  let cursor: string | undefined;
  for (let i = 0; i < 5; i += 1) {
    const r = (await handler(centralEvent({ ...qs, ...(cursor ? { cursor } : {}) }))) as {
      statusCode: number;
      body: string;
    };
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.body) as { items: Array<{ summary: string }>; cursor?: string };
    pages.push({ summaries: body.items.map((it) => it.summary), hasCursor: body.cursor !== undefined });
    cursor = body.cursor;
    if (!cursor) break;
  }
  return pages;
};

describe('GET /admin/activity last page', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-30T12:00:00.000Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
    ddbSendMock.mockReset();
  });

  it('ends the walk without a cursor when the page fills on the last row of the floor bucket', async () => {
    // The whole 1-day window holds exactly one row, and the page asks for one.
    ddbSendMock.mockImplementation(byDayIndex([row('2026-07-30T10:00:00.000Z', 'only row')]));

    expect(await walkAllPages({ limit: '1', days: '1' })).toEqual([{ summaries: ['only row'], hasCursor: false }]);
  });

  it('still hands out a cursor when the page fills on the floor bucket with rows left', async () => {
    ddbSendMock.mockImplementation(
      byDayIndex([row('2026-07-30T10:00:00.000Z', 'newer'), row('2026-07-30T09:00:00.000Z', 'older')]),
    );

    expect(await walkAllPages({ limit: '1', days: '1' })).toEqual([
      { summaries: ['newer'], hasCursor: true },
      { summaries: ['older'], hasCursor: false },
    ]);
  });
});
