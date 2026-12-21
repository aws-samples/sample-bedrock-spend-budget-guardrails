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

type QueryInput = {
  input: { ExpressionAttributeValues: Record<string, string>; ExclusiveStartKey?: Record<string, string> };
};

const meEvent = (
  claims: Record<string, string | string[]>,
  qs: Record<string, string> = {},
): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /me/activity',
    requestContext: { authorizer: { jwt: { claims } } },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

describe('GET /me/activity when one key fails', () => {
  afterEach(() => ddbSendMock.mockReset());

  // Once one key's Query fails, the request is over (a 5xx). A sibling key
  // whose page arrives later, cut short at the 1 MB cap with a
  // LastEvaluatedKey, reads no further pages for the failed request.
  it('stops paging the other keys once one key query has failed the request', async () => {
    const principalKey = 'principal#arn:aws:iam::1:role/X';
    const userKey = 'user#u';
    let releaseFirstPage: (page: unknown) => void = () => {};
    const sentAfterFailure: string[] = [];
    let failed = false;

    ddbSendMock.mockImplementation((cmd: QueryInput) => {
      const p = cmd.input.ExpressionAttributeValues[':p'];
      if (failed) sentAfterFailure.push(p);
      if (p === userKey) {
        return Promise.reject(Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }));
      }
      if (!cmd.input.ExclusiveStartKey) {
        // The first page for the principal key is still in flight when the
        // user# key's Query is throttled.
        return new Promise((resolve) => {
          releaseFirstPage = resolve;
        });
      }
      return Promise.resolve({ Items: [] });
    });

    const outcome = handler(meEvent({ 'bbg:principal': 'arn:aws:iam::1:role/X', 'cognito:username': 'u' })).then(
      () => 'resolved',
      (err: Error) => `rejected: ${err.name}`,
    );
    await expect(outcome).resolves.toBe('rejected: ThrottlingException');
    failed = true;

    // The in-flight first page now lands: one row and a LastEvaluatedKey
    // (DynamoDB stopped at its 1 MB response cap before reaching Limit).
    releaseFirstPage({
      Items: [{ principal: principalKey, sk: 'ts#2026-07-29T00:00:00.000Z#a', ts: '2026-07-29T00:00:00.000Z' }],
      LastEvaluatedKey: { principal: principalKey, sk: 'ts#2026-07-29T00:00:00.000Z#a' },
    });
    await flush();

    expect(sentAfterFailure).toEqual([]);
  });
});
