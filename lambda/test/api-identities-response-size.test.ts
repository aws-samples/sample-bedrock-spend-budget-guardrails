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

// AWS Lambda rejects a synchronous (API Gateway) response payload above 6 MB.
const LAMBDA_SYNC_RESPONSE_LIMIT_BYTES = 6 * 1024 * 1024;

const adminEvent = (qs: Record<string, string> = {}): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    requestContext: {
      authorizer: { jwt: { claims: { 'cognito:groups': ['BBG-Admin-Wildcard'] } } },
    },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

// An assumed-role session principal with an SSO user attached.
const principalRow = (i: number, now: number) => {
  const arn = `arn:aws:sts::123456789012:assumed-role/AWSReservedSSO_BedrockPowerUser_0123456789abcdef/user${i}@example.com`;
  return {
    principal: `principal#${arn}`,
    principalType: 'AssumedRole',
    principalArn: arn,
    ssoUser: `user${i}@example.com`,
    firstSeen: '2026-05-01T10:00:00.000Z',
    lastSeen: new Date(now - (i % 600) * 3600 * 1000).toISOString(),
  };
};

describe('GET /admin/identities response size', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
  });

  it('pages a large identity set into responses within the Lambda payload limit', async () => {
    // 20,000 distinct principals active in the last 30 days, served by
    // DynamoDB over several Scan pages linked by LastEvaluatedKey.
    const now = Date.now();
    const totalRows = 20_000;
    const rowsPerPage = 2_500;
    const rows = Array.from({ length: totalRows }, (_, i) => principalRow(i, now));
    ddbSendMock.mockImplementation((cmd: { input: { ExclusiveStartKey?: { principal: string } } }) => {
      const esk = cmd.input.ExclusiveStartKey;
      const start = esk ? rows.findIndex((r) => r.principal === esk.principal) + 1 : 0;
      const page = rows.slice(start, start + rowsPerPage);
      const last = start + rowsPerPage >= totalRows;
      return Promise.resolve({
        Items: page,
        LastEvaluatedKey: last ? undefined : { principal: page[page.length - 1].principal },
      });
    });

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      pages += 1;
      const qs: Record<string, string> = { periodHours: '720' };
      if (cursor) qs.cursor = cursor;
      const r = (await handler(adminEvent(qs))) as { statusCode: number; body: string };
      expect(r.statusCode).toBe(200);

      const bodyBytes = Buffer.byteLength(r.body, 'utf8');
      const body = JSON.parse(r.body) as {
        items: Array<{ principal: string; lastSeen?: string }>;
        cursor?: string;
        periodHours: number;
      };
      expect(
        bodyBytes,
        `response body is ${bodyBytes} bytes with ${body.items.length} items`,
      ).toBeLessThanOrEqual(LAMBDA_SYNC_RESPONSE_LIMIT_BYTES);
      expect(body.periodHours).toBe(720);
      expect(body.items.length).toBeGreaterThan(0);
      for (const it of body.items) seen.push(it.principal);
      cursor = body.cursor;
    } while (cursor && pages < 10);

    // Every principal is returned exactly once across the pages.
    expect(cursor).toBeUndefined();
    expect(seen).toHaveLength(totalRows);
    expect(new Set(seen).size).toBe(totalRows);
  });

  it('returns each page newest-first, and every row once across the walk', async () => {
    // The walk follows the table's Scan order (C2 scan 5 F-06/F-09/F-10), so
    // order holds within a page; the SPA sorts the merged list itself.
    const now = Date.now();
    const rows = Array.from({ length: 20_000 }, (_, i) => principalRow(i, now));
    ddbSendMock.mockResolvedValue({ Items: rows });

    const first = JSON.parse(
      ((await handler(adminEvent({ periodHours: '720' }))) as { body: string }).body,
    ) as { items: Array<{ principal: string; lastSeen: string }>; cursor?: string };
    expect(first.cursor).toBeDefined();
    const second = JSON.parse(
      ((await handler(adminEvent({ periodHours: '720', cursor: first.cursor! }))) as { body: string }).body,
    ) as { items: Array<{ principal: string; lastSeen: string }>; cursor?: string };
    expect(second.cursor).toBeUndefined();

    for (const page of [first.items, second.items]) {
      const seen = page.map((it) => it.lastSeen);
      expect(seen).toEqual([...seen].sort().reverse());
    }
    const all = [...first.items, ...second.items].map((it) => it.principal);
    expect(new Set(all).size).toBe(rows.length);
    expect(all).toHaveLength(rows.length);
  });

  it('ignores a forged cursor: a floor older than the 30-day window, a non-canonical time, or an oversized key', async () => {
    const now = Date.now();
    const enc = (c: unknown) => Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
    const forged = [
      enc({ t: new Date(now - 800 * 3600 * 1000).toISOString(), h: 720 }),
      enc({ t: '2026', h: 1 }),
      enc({ t: new Date(now - 3600 * 1000).toISOString(), h: 1, s: 'x'.repeat(2049) }),
      enc({ t: new Date(now - 3600 * 1000).toISOString(), h: 1000 }),
    ];
    for (const cursor of forged) {
      ddbSendMock.mockReset();
      ddbSendMock.mockResolvedValue({ Items: [] });
      const r = (await handler(adminEvent({ periodHours: '1', cursor }))) as { statusCode: number };
      expect(r.statusCode).toBe(200);
      const input = (ddbSendMock.mock.calls[0][0] as { input: Record<string, unknown> }).input;
      // A fresh first page: no start key, and a floor one hour back.
      expect(input.ExclusiveStartKey).toBeUndefined();
      const t = Date.parse((input.ExpressionAttributeValues as Record<string, string>)[':t']);
      expect(Math.abs(t - (now - 3600 * 1000))).toBeLessThan(60_000);
    }
  });

  it('ignores a malformed cursor and starts from the newest row', async () => {
    ddbSendMock.mockResolvedValue({
      Items: [
        { principal: 'a', lastSeen: '2026-05-17T01:00:00.000Z' },
        { principal: 'b', lastSeen: '2026-05-17T02:00:00.000Z' },
      ],
    });
    const r = (await handler(adminEvent({ cursor: 'not-a-cursor' }))) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.body) as { items: Array<{ principal: string }>; cursor?: string };
    expect(body.items.map((it) => it.principal)).toEqual(['b', 'a']);
    expect(body.cursor).toBeUndefined();
  });
});
