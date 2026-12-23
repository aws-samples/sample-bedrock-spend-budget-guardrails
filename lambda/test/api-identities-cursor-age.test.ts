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

interface SeenRow {
  principal: string;
  principalArn: string;
  ssoUser?: string;
  lastSeen: string;
}

interface ScanInput {
  ExpressionAttributeValues: Record<string, string>;
  ExclusiveStartKey?: { principal: string };
}

/**
 * A single-page PrincipalsSeen table: Scan honors ExclusiveStartKey (resumes
 * after that key's place in key order) and the `lastSeen >= :t` filter.
 */
const serveTable = (rows: SeenRow[]) => {
  ddbSendMock.mockImplementation(async (cmd: { input: ScanInput }) => {
    const { ExpressionAttributeValues, ExclusiveStartKey } = cmd.input;
    const floor = ExpressionAttributeValues[':t'];
    const after = ExclusiveStartKey?.principal;
    return {
      Items: rows.filter((r) => (after === undefined || r.principal > after) && r.lastSeen >= floor),
    };
  });
};

describe('GET /admin/identities cursor across a slow 720h walk', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
    vi.useRealTimers();
  });

  it('continues the walk without repeating rows when the next page is requested more than an hour later', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.parse('2026-07-01T12:00:00.000Z');
    vi.setSystemTime(t0);

    // Two principals with large display fields so the response body budget
    // (5 MB) cuts the first page after one row; all are recently active.
    const big = 'x'.repeat(3 * 1024 * 1024);
    const lastSeen = new Date(t0 - 3600 * 1000).toISOString();
    const rows: SeenRow[] = [
      { principal: 'principal#arn:aws:iam::1:user/a', principalArn: 'arn:aws:iam::1:user/a', ssoUser: big, lastSeen },
      { principal: 'principal#arn:aws:iam::1:user/b', principalArn: 'arn:aws:iam::1:user/b', ssoUser: big, lastSeen },
      { principal: 'principal#arn:aws:iam::1:user/c', principalArn: 'arn:aws:iam::1:user/c', lastSeen },
    ];
    serveTable(rows);

    const first = (await handler(adminEvent({ periodHours: '720' }))) as { statusCode: number; body: string };
    expect(first.statusCode).toBe(200);
    const page1 = JSON.parse(first.body) as { items: Array<{ principal: string }>; cursor?: string };
    expect(page1.items.map((i) => i.principal)).toEqual(['principal#arn:aws:iam::1:user/a']);
    expect(typeof page1.cursor).toBe('string');

    // "Load more" 90 minutes later; nothing in the table changed.
    vi.setSystemTime(t0 + 90 * 60 * 1000);
    const second = (await handler(adminEvent({ periodHours: '720', cursor: page1.cursor as string }))) as {
      statusCode: number;
      body: string;
    };
    expect(second.statusCode).toBe(200);
    const page2 = JSON.parse(second.body) as { items: Array<{ principal: string }>; cursor?: string };

    // The cursor resumes after the last returned row, with the first page's window.
    expect(page2.items.map((i) => i.principal)).toEqual([
      'principal#arn:aws:iam::1:user/b',
      'principal#arn:aws:iam::1:user/c',
    ]);
    expect(page2.cursor).toBeUndefined();
    for (const call of ddbSendMock.mock.calls) {
      const input = (call[0] as { input: ScanInput }).input;
      expect(input.ExpressionAttributeValues[':t']).toBe(new Date(t0 - 720 * 3600 * 1000).toISOString());
    }
  });
});
