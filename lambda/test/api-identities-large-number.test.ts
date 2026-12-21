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

const adminEvent = (qs: Record<string, string> = {}): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    requestContext: {
      authorizer: { jwt: { claims: { 'cognito:groups': ['BBG-Admin-Wildcard'] } } },
    },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

describe('GET /admin/identities with a numeric attribute outside the safe-integer range', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
  });

  it('lists a row whose firstSeen is a large N instead of failing the whole request', async () => {
    const lastSeen = new Date().toISOString();
    // The DocumentClient (src/shared/ddb.ts, no wrapNumbers) unmarshalls an N
    // beyond Number.MAX_SAFE_INTEGER to a bigint; build the page the same way.
    const bigRow = unmarshall({
      principal: { S: 'principal#arn:aws:iam::111122223333:user/alice' },
      principalType: { S: 'IAMUser' },
      principalArn: { S: 'arn:aws:iam::111122223333:user/alice' },
      firstSeen: { N: '17790000000000000001' },
      lastSeen: { S: lastSeen },
    });
    expect(typeof bigRow.firstSeen).toBe('bigint');
    ddbSendMock.mockResolvedValueOnce({ Items: [bigRow] });

    // json() in src/shared/api.ts serializes a bigint as its decimal string,
    // so the listing is expected to succeed and carry that value through.
    const r = (await handler(adminEvent({ periodHours: '24' }))) as {
      statusCode: number;
      body: string;
    };
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.body) as { items: Array<{ principal: string; firstSeen?: unknown }> };
    expect(body.items).toHaveLength(1);
    expect(body.items[0].principal).toBe('principal#arn:aws:iam::111122223333:user/alice');
    expect(body.items[0].firstSeen).toBe('17790000000000000001');
  });
});
