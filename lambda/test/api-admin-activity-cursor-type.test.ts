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
  FilterExpression?: string;
  Limit: number;
  ExclusiveStartKey?: { sk: string };
}

/**
 * In-memory byDay GSI with DynamoDB Query semantics: rows of one bucket newest
 * first (ScanIndexForward: false), `Limit` counts EVALUATED rows, the
 * FilterExpression is applied after evaluation, and LastEvaluatedKey is the
 * last evaluated row whenever the Limit was reached.
 */
const fakeByDayIndex = (rows: Row[]) => (cmd: { input: QueryInput }) => {
  const { ExpressionAttributeValues: values, Limit, ExclusiveStartKey } = cmd.input;
  const bucketRows = rows
    .filter((r) => r.bucket === values[':b'])
    .sort((a, b) => (a.sk < b.sk ? 1 : a.sk > b.sk ? -1 : 0))
    .filter((r) => !ExclusiveStartKey || r.sk < ExclusiveStartKey.sk);
  const evaluated = bucketRows.slice(0, Limit);
  const typeFilter = cmd.input.FilterExpression ? values[':ty'] : undefined;
  const items = evaluated.filter((r) => !typeFilter || r.type === typeFilter);
  const last = evaluated[evaluated.length - 1];
  return Promise.resolve({
    Items: items,
    ...(evaluated.length === Limit && last
      ? { LastEvaluatedKey: { bucket: last.bucket, sk: last.sk, principal: last.principal } }
      : {}),
  });
};

describe('GET /admin/activity cursor and the type filter', () => {
  afterEach(() => ddbSendMock.mockReset());

  it('a cursor from a type-filtered page keeps that filter when the follow-up omits type', async () => {
    const today = `day#${new Date().toISOString().slice(0, 10)}`;
    const day = today.slice('day#'.length);
    const row = (hh: string, type: string, summary: string): Row => ({
      bucket: today,
      sk: `ts#${day}T${hh}:00:00.000Z#${summary}`,
      principal: `principal#arn:aws:iam::1:role/${summary}`,
      ts: `${day}T${hh}:00:00.000Z`,
      type,
      summary,
    });
    // Newest first: a non-matching row, the one matching row, another non-matching row.
    const rows = [
      row('03', 'threshold.warning', 'newest-warning'),
      row('02', 'budget.blocked', 'blocked'),
      row('01', 'threshold.warning', 'oldest-warning'),
    ];
    ddbSendMock.mockImplementation(fakeByDayIndex(rows));

    // Page 1, filtered: 'newest-warning' is evaluated and filtered out, 'blocked'
    // fills the page, and the cursor points just past 'blocked'.
    const r1 = (await handler(centralEvent({ type: 'budget.blocked', limit: '1', days: '1' }))) as {
      statusCode: number;
      body: string;
    };
    expect(r1.statusCode).toBe(200);
    const page1 = JSON.parse(r1.body) as { items: Array<{ summary: string }>; cursor?: string };
    expect(page1.items.map((i) => i.summary)).toEqual(['blocked']);
    expect(page1.cursor).toBeDefined();

    // Page 2 follows that cursor without `type`. Like `d`, the filter of the page
    // that issued the cursor governs the rest of the chain: the cursor's position
    // lies past rows that filter skipped, so an unfiltered follow-up would end the
    // chain without ever returning 'newest-warning'.
    const r2 = (await handler(centralEvent({ cursor: page1.cursor as string, limit: '50' }))) as {
      statusCode: number;
      body: string;
    };
    expect(r2.statusCode).toBe(200);
    const page2 = JSON.parse(r2.body) as {
      items: Array<{ summary: string; type: string }>;
      cursor?: string;
    };
    const resumedQueries = ddbSendMock.mock.calls.slice(2).map((c) => (c[0] as { input: QueryInput }).input);
    expect(resumedQueries.length).toBeGreaterThan(0);
    expect({
      page2Rows: page2.items.map((i) => `${i.summary} (${i.type})`),
      resumedFilters: resumedQueries.map((q) => (q.FilterExpression ? q.ExpressionAttributeValues[':ty'] : undefined)),
      chainComplete: page2.cursor === undefined,
    }).toEqual({
      page2Rows: [],
      resumedFilters: resumedQueries.map(() => 'budget.blocked'),
      chainComplete: true,
    });
  });
});
