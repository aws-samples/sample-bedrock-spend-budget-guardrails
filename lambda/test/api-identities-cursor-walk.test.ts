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

interface Page {
  items: Array<{ principal: string }>;
  cursor?: string;
}

const iso = (minutesAgo: number): string => new Date(Date.now() - minutesAgo * 60_000).toISOString();

// Every row has the same shape and the same UTF-8 size, so the page break
// lands at the same position whichever rows fill the page.
const ssoRow = (localPart: string, lastSeen: string): Row => ({
  principal: `principal#sso-user#${localPart}@example.com`,
  principalType: 'SSOUser',
  principalArn: 'arn:aws:sts::123456789012:assumed-role/AWSReservedSSO_Admin/x',
  ssoUser: `${localPart}@example.com`,
  firstSeen: '2026-05-01T00:00:00.000Z',
  lastSeen,
});

const fillerRow = (i: number, lastSeen: string): Row => ssoRow(`u${String(i).padStart(7, '0')}`, lastSeen);

const scanReturns = (rows: Row[]): void => {
  ddbSendMock.mockImplementation(async () => ({ Items: rows.map((r) => ({ ...r })) }));
};

const walkAllPages = async (): Promise<string[]> => {
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const r = (await handler(adminEvent(cursor ? { cursor } : {}))) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.body) as Page;
    seen.push(...body.items.map((i) => i.principal));
    cursor = body.cursor;
    if (!cursor) return seen;
  }
  throw new Error('identities walk did not finish within 10 pages');
};

describe('GET /admin/identities cursor walk', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
  });

  it('returns both of two distinct principals that differ only in Unicode normalization when a page breaks between them', async () => {
    // Two distinct PrincipalsSeen keys for an internationalized SSO email:
    // one stored precomposed (NFC, "é") and one decomposed (NFD, "e" + U+0301).
    // They are different DynamoDB partition keys and share a lastSeen.
    const tieLastSeen = iso(10);
    const nfc = ssoRow('ren\u00e9e.b', tieLastSeen);
    const nfd = ssoRow('rene\u0301e.b', tieLastSeen);
    const older = ssoRow('zoe.old', iso(20));
    expect(nfc.principal).not.toBe(nfd.principal);
    expect(Buffer.byteLength(nfc.principal, 'utf8')).toBe(Buffer.byteLength(fillerRow(0, '').principal, 'utf8'));

    // Find how many rows of this size fill the first page.
    const newer = iso(1);
    scanReturns(Array.from({ length: 25_000 }, (_, i) => fillerRow(i, newer)));
    const probe = JSON.parse(((await handler(adminEvent())) as { body: string }).body) as Page;
    expect(typeof probe.cursor).toBe('string');
    const perPage = probe.items.length;

    // Newer rows fill the first page up to the NFC row, so the page breaks
    // right after it and the NFD row is the first row of the next page.
    const fillers = Array.from({ length: perPage - 1 }, (_, i) => fillerRow(i, newer));
    const all = [...fillers, nfc, nfd, older];
    scanReturns(all);

    const seen = await walkAllPages();

    // Walking every page must list every identity exactly once.
    const timesListed = (p: string): number => seen.filter((s) => s === p).length;
    expect({
      rowsInTable: all.length,
      rowsListed: seen.length,
      nfcListed: timesListed(nfc.principal),
      nfdListed: timesListed(nfd.principal),
      olderListed: timesListed(older.principal),
    }).toEqual({
      rowsInTable: all.length,
      rowsListed: all.length,
      nfcListed: 1,
      nfdListed: 1,
      olderListed: 1,
    });
  });
});
