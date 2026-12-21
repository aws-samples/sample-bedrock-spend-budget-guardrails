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

interface Row {
  principal: string;
  principalType: string;
  principalArn: string;
  ssoUser: string;
  firstSeen: string;
  lastSeen: string;
}

/**
 * A PrincipalsSeen table that answers Scan the way DynamoDB does: items in a
 * fixed key order (DynamoDB's hash order), pages of PAGE_ROWS, and an
 * ExclusiveStartKey that resumes after that key's place in the order even when
 * the item has since been deleted.
 */
const PAGE_ROWS = 3000;
const serveTable = (order: string[], live: Map<string, Row>): void => {
  ddbSendMock.mockImplementation(async (cmd: { input: { ExclusiveStartKey?: { principal: string } } }) => {
    const esk = cmd.input.ExclusiveStartKey;
    const start = esk ? order.indexOf(esk.principal) + 1 : 0;
    const keys = order.slice(start, start + PAGE_ROWS);
    const more = start + PAGE_ROWS < order.length;
    return {
      Items: keys.filter((k) => live.has(k)).map((k) => ({ ...live.get(k)! })),
      ...(more ? { LastEvaluatedKey: { principal: keys[keys.length - 1] } } : {}),
    };
  });
};

describe('GET /admin/identities when the resume row is deleted mid-walk', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
  });

  it('returns every remaining identity once, with no repeats from the API itself', async () => {
    // Rows of ~2 KB, so one 3000-row Scan page is larger than the 5 MB body
    // budget and the first response breaks in the middle of that page.
    const now = Date.now();
    const order: string[] = [];
    const live = new Map<string, Row>();
    for (let i = 0; i < 5000; i++) {
      const arn = `arn:aws:iam::111122223333:role/r${String(i).padStart(5, '0')}`;
      const principal = `principal#${arn}`;
      order.push(principal);
      live.set(principal, {
        principal,
        principalType: 'AssumedRole',
        principalArn: arn,
        ssoUser: `${'u'.repeat(1800)}${i}@example.com`,
        firstSeen: new Date(now - 48 * 3600 * 1000).toISOString(),
        lastSeen: new Date(now - (i + 1) * 1000).toISOString(),
      });
    }
    serveTable(order, live);

    const first = JSON.parse(((await handler(adminEvent({ periodHours: '24' }))) as { body: string }).body) as {
      items: Array<{ principal: string }>;
      cursor?: string;
    };
    expect(first.cursor).toBeTypeOf('string');
    expect(first.items.length).toBeLessThan(PAGE_ROWS);
    const seen = first.items.map((it) => it.principal);

    // The last row the first page returned is deleted before the next request
    // (TTL, or a cleanup), so the next request cannot find where it stopped.
    const lastReturned = order[first.items.length - 1];
    expect(seen).toContain(lastReturned);
    live.delete(lastReturned);

    let cursor = first.cursor;
    for (let pages = 1; cursor && pages < 10; pages++) {
      const page = JSON.parse(
        ((await handler(adminEvent({ periodHours: '24', cursor }))) as { body: string }).body,
      ) as { items: Array<{ principal: string }>; cursor?: string };
      seen.push(...page.items.map((it) => it.principal));
      cursor = page.cursor;
    }
    expect(cursor).toBeUndefined();

    const repeated = seen.filter((p, i) => seen.indexOf(p) !== i);
    expect({ repeated: repeated.length, returned: new Set(seen).size }).toEqual({ repeated: 0, returned: order.length });
  });
});
