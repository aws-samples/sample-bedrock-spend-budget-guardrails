import { afterEach, describe, expect, it, vi } from 'vitest';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { unmarshall } from '@aws-sdk/util-dynamodb';

// Env must be set BEFORE the handler module is imported — it reads these table
// names into module-level consts at load time.
process.env.PRINCIPALS_SEEN_TABLE = 'test-principals-seen';
process.env.PRINCIPAL_ACTIVITY_TABLE = 'test-principal-activity';

const ddbSendMock = vi.fn();
vi.mock('../src/shared/ddb.js', () => ({
  ddb: { send: (cmd: unknown) => ddbSendMock(cmd) },
}));

const { handler } = await import('../src/api/identities/index.js');

const meEvent = (claims: Record<string, unknown>): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /me/activity',
    requestContext: { authorizer: { jwt: { claims } } },
    queryStringParameters: {},
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

// The shared DocumentClient (src/shared/ddb.ts) sets no unmarshallOptions, so
// a stored N value above Number.MAX_SAFE_INTEGER comes back as a JS bigint —
// exactly what `unmarshall` with default options returns for the raw item.
const rowWithLargeAllowlistedNumber = unmarshall({
  principal: { S: 'principal#arn:aws:iam::1:role/X' },
  sk: { S: 'ts#2026-07-30T00:00:00.000Z#a' },
  ts: { S: '2026-07-30T00:00:00.000Z' },
  type: { S: 'budget.updated' },
  summary: { S: 'Budget raised' },
  detail: { M: { target: { S: 'model#m' }, limitUsd: { N: '90071992547409930' } } },
});

describe('GET /me/activity with a large numeric detail field', () => {
  afterEach(() => ddbSendMock.mockReset());

  it('unmarshalls the stored number as a bigint (default DocumentClient options)', () => {
    const detail = rowWithLargeAllowlistedNumber.detail as Record<string, unknown>;
    expect(typeof detail.limitUsd).toBe('bigint');
  });

  it('still returns the caller timeline when an allowlisted number exceeds the safe-integer range', async () => {
    ddbSendMock.mockResolvedValue({ Items: [rowWithLargeAllowlistedNumber] });
    const result = handler(meEvent({ 'bbg:principal': 'arn:aws:iam::1:role/X' }));
    await expect(result).resolves.toMatchObject({ statusCode: 200 });
    const body = JSON.parse(((await result) as { body: string }).body);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].detail.target).toBe('model#m');
  });
});
