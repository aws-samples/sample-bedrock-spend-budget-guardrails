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
  firstSeen: string;
  lastSeen: string;
}

const minutesAgo = (m: number): string => new Date(Date.now() - m * 60 * 1000).toISOString();

describe('GET /admin/identities cursor walk over a replicated table', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
  });

  it('returns each principal once when a later page would hit a lagging replica', async () => {
    const alice = 'principal#arn:aws:iam::111111111111:user/alice';
    const bob = 'principal#arn:aws:iam::111111111111:user/bob';
    const bobRow: SeenRow = {
      principal: bob,
      principalArn: 'arn:aws:iam::111111111111:user/bob',
      // Large enough that bob cannot share a page with alice (5 MB body budget).
      ssoUser: 'x'.repeat(6 * 1024 * 1024),
      firstSeen: minutesAgo(120),
      lastSeen: minutesAgo(20),
    };
    // alice's lastSeen was raised from 30 min ago to 10 min ago just before
    // the walk; nothing writes during the walk.
    const alicePrevious: SeenRow = {
      principal: alice,
      principalArn: 'arn:aws:iam::111111111111:user/alice',
      firstSeen: minutesAgo(120),
      lastSeen: minutesAgo(30),
    };
    const aliceLatest: SeenRow = { ...alicePrevious, lastSeen: minutesAgo(10) };

    // A strongly consistent Scan always returns the latest write. An
    // eventually consistent Scan may be served by any replica: the first one
    // is up to date, later ones have not applied alice's last write yet.
    const scanInputs: Array<Record<string, unknown>> = [];
    let eventualScans = 0;
    ddbSendMock.mockImplementation(async (cmd: { input: Record<string, unknown> }) => {
      scanInputs.push(cmd.input);
      let a = aliceLatest;
      if (cmd.input.ConsistentRead !== true) {
        eventualScans += 1;
        if (eventualScans > 1) a = alicePrevious;
      }
      return { Items: [{ ...a }, { ...bobRow }] };
    });

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const qs: Record<string, string> = { periodHours: '24' };
      if (cursor) qs.cursor = cursor;
      const r = (await handler(adminEvent(qs))) as { statusCode: number; body: string };
      expect(r.statusCode).toBe(200);
      const body = JSON.parse(r.body) as { items: Array<{ principal: string }>; cursor?: string };
      for (const item of body.items) seen.push(item.principal);
      cursor = body.cursor;
      pages += 1;
    } while (cursor && pages < 10);

    expect(seen).toEqual([alice, bob]);
    expect(pages).toBe(2);
    expect(scanInputs.every((i) => i.ConsistentRead === true)).toBe(true);
  });
});
