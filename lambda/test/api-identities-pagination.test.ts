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
  firstSeen: string;
  lastSeen: string;
}

interface IdentitiesPage {
  items: Array<{ principal: string; lastSeen?: string }>;
  cursor?: string;
}

const adminEvent = (qs: Record<string, string>): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /admin/identities',
    requestContext: {
      authorizer: { jwt: { claims: { 'cognito:groups': ['BBG-Admin-Wildcard'] } } },
    },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

describe('GET /admin/identities multi-page walk', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
  });

  it('returns an identity whose lastSeen is refreshed between pages on some page of the walk', async () => {
    // A PrincipalsSeen table large enough that the response is split across
    // pages by the 5 MB body budget. Every row is inside the 24h window.
    const now = Date.now();
    const ROWS = 20000;
    const table = new Map<string, SeenRow>();
    for (let i = 0; i < ROWS; i++) {
      const arn = `arn:aws:iam::111122223333:role/service-role-${String(i).padStart(6, '0')}`;
      table.set(`principal#${arn}`, {
        principal: `principal#${arn}`,
        principalType: 'AssumedRole',
        principalArn: arn,
        firstSeen: new Date(now - 20 * 3600 * 1000).toISOString(),
        lastSeen: new Date(now - (i + 1) * 1000).toISOString(),
      });
    }

    // The scan reads the table as it is at the time of the request, applying
    // the `lastSeen >= :t` filter, as DynamoDB does.
    ddbSendMock.mockImplementation((cmd: { input: { ExpressionAttributeValues: Record<string, string> } }) => {
      const t = cmd.input.ExpressionAttributeValues[':t'];
      return Promise.resolve({ Items: [...table.values()].filter((r) => r.lastSeen >= t).map((r) => ({ ...r })) });
    });

    const seen = new Set<string>();
    const page1 = JSON.parse(((await handler(adminEvent({ periodHours: '24' }))) as { body: string }).body) as IdentitiesPage;
    for (const item of page1.items) seen.add(item.principal);
    expect(page1.cursor).toBeTypeOf('string');
    expect(page1.items.length).toBeLessThan(ROWS);

    // Between page requests the identity ingest records new activity for an
    // identity the walk has not returned yet, bumping its lastSeen to the
    // current time.
    const refreshed = [...table.values()].find((r) => !seen.has(r.principal))!;
    refreshed.lastSeen = new Date(now).toISOString();

    let cursor = page1.cursor;
    for (let pages = 1; cursor && pages < 20; pages++) {
      const page = JSON.parse(
        ((await handler(adminEvent({ periodHours: '24', cursor }))) as { body: string }).body,
      ) as IdentitiesPage;
      for (const item of page.items) seen.add(item.principal);
      cursor = page.cursor;
    }
    expect(cursor).toBeUndefined();

    // The identity stayed in the window throughout (it is now the most
    // recently active one), so the walk must have returned it.
    expect(seen.has(refreshed.principal), `missing ${refreshed.principal}`).toBe(true);
    expect(seen.size).toBe(ROWS);
  });
});
