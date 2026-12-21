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

interface SeenRow {
  principal: string;
  principalType: string;
  principalArn: string;
  ssoUser: string;
  firstSeen: string;
  lastSeen: string;
}

interface IdentitiesBody {
  items: Array<{ principal: string; lastSeen?: string }>;
  cursor?: string;
  periodHours: number;
}

const adminEvent = (qs: Record<string, string> = {}): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    requestContext: {
      authorizer: { jwt: { claims: { 'cognito:groups': ['BBG-Admin-Wildcard'] } } },
    },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

/**
 * In-memory PrincipalsSeen table that answers the handler's Scan the way
 * DynamoDB does: `FilterExpression: 'lastSeen >= :t'` evaluated against the
 * rows as they are at the time of the call.
 */
const serveTable = (rows: SeenRow[]): void => {
  ddbSendMock.mockImplementation(async (cmd: unknown) => {
    const input = (cmd as { input: { FilterExpression?: string; ExpressionAttributeValues?: Record<string, string> } })
      .input;
    expect(input.FilterExpression).toBe('lastSeen >= :t');
    const t = input.ExpressionAttributeValues?.[':t'] ?? '';
    return { Items: rows.filter((r) => r.lastSeen >= t).map((r) => ({ ...r })) };
  });
};

describe('GET /admin/identities cursor walk', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
    vi.useRealTimers();
  });

  it('keeps the periodHours window stable across pages: a walk returns every identity in the window of its first page', async () => {
    const start = new Date('2026-05-17T12:00:00.000Z').getTime();
    const hourMs = 3600 * 1000;

    // Enough identities that the response outgrows the per-page body budget
    // (~5 MB), all active within the last hour at `start`, spread evenly over
    // it. Nobody writes to the table during the walk.
    const count = 20000;
    const stepMs = Math.floor(hourMs / count);
    const rows: SeenRow[] = [];
    for (let i = 0; i < count; i++) {
      const id = String(i).padStart(5, '0');
      const arn = `arn:aws:sts::123456789012:assumed-role/AWSReservedSSO_Developer_0123456789abcdef/user${id}@example.com`;
      rows.push({
        principal: `principal#${arn}`,
        principalType: 'AssumedRole',
        principalArn: arn,
        ssoUser: `user${id}@example.com`,
        firstSeen: '2026-05-01T00:00:00.000Z',
        lastSeen: new Date(start - i * stepMs).toISOString(),
      });
    }
    serveTable(rows);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);

    const first = (await handler(adminEvent({ periodHours: '1' }))) as { statusCode: number; body: string };
    expect(first.statusCode).toBe(200);
    const page1 = JSON.parse(first.body) as IdentitiesBody;
    // The window really is split across pages.
    expect(page1.cursor).toBeDefined();
    expect(page1.items.length).toBeLessThan(count);

    // Each follow-up page is requested a few seconds after the previous one.
    const seen = new Set(page1.items.map((r) => r.principal));
    let cursor = page1.cursor;
    let pages = 1;
    while (cursor && pages < 10) {
      vi.setSystemTime(Date.now() + 5000);
      const next = (await handler(adminEvent({ periodHours: '1', cursor }))) as { statusCode: number; body: string };
      expect(next.statusCode).toBe(200);
      const body = JSON.parse(next.body) as IdentitiesBody;
      for (const r of body.items) seen.add(r.principal);
      cursor = body.cursor;
      pages++;
    }
    expect(cursor).toBeUndefined();

    // Every identity active in the hour before the first page, none of which
    // changed, must appear somewhere in the walk.
    const missing = rows.filter((r) => !seen.has(r.principal));
    expect({
      pages,
      returned: seen.size,
      missing: missing.length,
      newestMissingLastSeen: missing[0]?.lastSeen,
    }).toEqual({ pages, returned: count, missing: 0, newestMissingLastSeen: undefined });
  });
});
