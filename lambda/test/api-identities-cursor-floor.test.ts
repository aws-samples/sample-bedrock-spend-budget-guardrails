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

const adminEvent = (qs: Record<string, string> = {}): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    requestContext: {
      authorizer: { jwt: { claims: { 'cognito:groups': ['BBG-Admin-Wildcard'] } } },
    },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

const NOW = Date.parse('2026-07-01T12:00:00.000Z');
const HOUR_MS = 3600 * 1000;

const identitiesCursor = (c: { t: string; h: number; s?: string; k?: string }): string =>
  Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');

const scanThreshold = (): string => {
  const cmd = ddbSendMock.mock.calls[0][0] as { input: { ExpressionAttributeValues: Record<string, string> } };
  return cmd.input.ExpressionAttributeValues[':t'];
};

describe('GET /admin/identities cursor window', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    ddbSendMock.mockReset();
  });

  it('never reports a periodHours wider than the lastSeen floor it scanned with', async () => {
    ddbSendMock.mockResolvedValue({ Items: [] });
    // A floor of "now" with a 30-day window: no first page issues this pair,
    // since a first page's floor is its own now - periodHours.
    const cursor = identitiesCursor({ t: new Date(NOW).toISOString(), h: 720 });

    const r = (await handler(adminEvent({ cursor }))) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.body) as { periodHours: number };
    expect(Date.parse(scanThreshold())).toBeLessThanOrEqual(NOW - body.periodHours * HOUR_MS);
  });

  it('resumes a cursor whose floor is now - periodHours with that window', async () => {
    ddbSendMock.mockResolvedValue({ Items: [] });
    const t = new Date(NOW - 720 * HOUR_MS).toISOString();
    const cursor = identitiesCursor({ t, h: 720 });

    const r = (await handler(adminEvent({ cursor }))) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body).periodHours).toBe(720);
    expect(scanThreshold()).toBe(t);
  });
});
