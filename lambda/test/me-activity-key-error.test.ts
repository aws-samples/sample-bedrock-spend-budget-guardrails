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

type Row = { principal: string; sk: string; ts: string; type: string; summary: string };

const row = (principal: string, iso: string, summary: string): Row => ({
  principal,
  sk: `ts#${iso}#${summary}`,
  ts: iso,
  type: 'budget.created',
  summary,
});

// The caller owns four activity rows split across two of its claim-derived
// partitions: the newest two under principal#, the older two under user#.
const PRINCIPAL_KEY = 'principal#arn:aws:iam::1:role/X';
const USER_KEY = 'user#u';
const TABLE: Row[] = [
  row(PRINCIPAL_KEY, '2026-07-30T03:00:00.000Z', 'r3'),
  row(PRINCIPAL_KEY, '2026-07-30T02:00:00.000Z', 'r2'),
  row(USER_KEY, '2026-07-30T01:00:00.000Z', 'r1'),
  row(USER_KEY, '2026-07-30T00:00:00.000Z', 'r0'),
];

const throttled = (): Error => {
  const err = new Error('Rate of requests exceeds the allowed throughput.');
  err.name = 'ProvisionedThroughputExceededException';
  return err;
};

// In-memory stand-in for a DynamoDB Query on the activity table: one partition,
// newest-first (ScanIndexForward:false), honoring Limit. The Query for the
// principal# partition is throttled.
const queryWithThrottledPrincipalKey = (cmd: {
  input: { ExpressionAttributeValues: Record<string, unknown>; Limit?: number };
}) => {
  const { ExpressionAttributeValues, Limit } = cmd.input;
  const principal = ExpressionAttributeValues[':p'];
  if (principal === PRINCIPAL_KEY) return Promise.reject(throttled());
  const rows = TABLE.filter((r) => r.principal === principal).sort((a, b) => b.sk.localeCompare(a.sk));
  return Promise.resolve({ Items: Limit === undefined ? rows : rows.slice(0, Limit) });
};

const meEvent = (qs: Record<string, string>): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /me/activity',
    requestContext: {
      authorizer: {
        jwt: { claims: { 'bbg:principal': 'arn:aws:iam::1:role/X', 'cognito:username': 'u' } },
      },
    },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

describe('GET /me/activity when one key Query fails', () => {
  afterEach(() => ddbSendMock.mockReset());

  it('fails the request instead of serving older rows from the other keys as the newest page', async () => {
    ddbSendMock.mockImplementation(queryWithThrottledPrincipalKey);

    // The caller's two newest rows (r3, r2) live in the partition whose Query
    // failed, so no 200 page built from the remaining keys is correct: the
    // error propagates (→ 500), as on the admin activity routes.
    await expect(handler(meEvent({ limit: '2' }))).rejects.toMatchObject({
      name: 'ProvisionedThroughputExceededException',
    });
    expect(ddbSendMock).toHaveBeenCalledTimes(2);
  });
});
