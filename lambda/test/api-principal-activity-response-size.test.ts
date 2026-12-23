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

/** Lambda rejects a synchronous invocation response larger than 6 MB. */
const LAMBDA_RESPONSE_LIMIT_BYTES = 6 * 1024 * 1024;

/** DynamoDB stops a single Query page once it has read 1 MB of item data. */
const QUERY_PAGE_LIMIT_BYTES = 1024 * 1024;

const principal = 'principal#arn:aws:iam::111122223333:role/Heavy';

const activityEvent = (qs: Record<string, string>): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /admin/principal-activity',
    requestContext: { authorizer: { jwt: { claims: { 'cognito:groups': ['BBG-Admin-Wildcard'] } } } },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

/**
 * An activity row whose `detail` map holds a binary (B) attribute. The
 * DocumentClient unmarshals B as a Uint8Array, and DynamoDB counts it at its
 * raw byte length, so three ~340 KB rows (each under the 400 KB item limit)
 * fit in one 1 MB Query page.
 */
const binaryRow = (i: number, bytes: number) => {
  const payload = new Uint8Array(bytes);
  for (let b = 0; b < bytes; b++) payload[b] = (b * 31 + i) % 256;
  return {
    principal,
    sk: `ts#2026-07-30T00:00:0${i}.000Z#row-${i}`,
    ts: `2026-07-30T00:00:0${i}.000Z`,
    type: 'bedrock.invoke',
    summary: `invocation ${i}`,
    detail: { payload },
    actor: 'system',
  };
};

describe('GET /admin/principal-activity response size', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
  });

  it('keeps a full 1 MB Query page of binary detail inside the 6 MB Lambda response limit', async () => {
    const rowBytes = 340_000;
    const items = [0, 1, 2].map((i) => binaryRow(i, rowBytes));
    expect(items.length * rowBytes).toBeLessThan(QUERY_PAGE_LIMIT_BYTES);
    ddbSendMock.mockResolvedValueOnce({
      Items: items,
      LastEvaluatedKey: { principal, sk: items[2].sk },
    });

    const r = (await handler(activityEvent({ principal, limit: '200' }))) as {
      statusCode: number;
      body: string;
    };
    expect(r.statusCode).toBe(200);

    // What Lambda measures: the proxy result serialized as JSON, which
    // re-encodes the body string.
    const responseBytes = Buffer.byteLength(JSON.stringify(r), 'utf8');
    expect(responseBytes).toBeLessThanOrEqual(LAMBDA_RESPONSE_LIMIT_BYTES);
  });
});
