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

const activityEvent = (
  qs: Record<string, string>,
  groups: string[] = ['BBG-Admin-Wildcard'],
): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /admin/principal-activity',
    requestContext: { authorizer: { jwt: { claims: { 'cognito:groups': groups } } } },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

describe('GET /admin/principal-activity: over-long principal', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
  });

  it.each<[string, string[]]>([
    ['wildcard admin', ['BBG-Admin-Wildcard']],
    ['per-account admin, principal in scope', ['BBG-Admin-222222222222']],
  ])(
    'answers a principal over the DynamoDB partition-key size limit without erroring (%s)',
    async (_label, groups) => {
      // DynamoDB rejects a partition key value over 2048 bytes with a
      // ValidationException before reading anything (same class of failure as
      // the over-long cursor sort key, which the handler already screens out).
      ddbSendMock.mockImplementation(
        async (cmd: { input: { ExpressionAttributeValues?: Record<string, unknown> } }) => {
          const p = cmd.input.ExpressionAttributeValues?.[':p'];
          if (typeof p === 'string' && Buffer.byteLength(p, 'utf8') > 2048) {
            throw Object.assign(
              new Error(
                'One or more parameter values were invalid: ' +
                  'Size of hashkey has exceeded the maximum size limit of 2048 bytes',
              ),
              { name: 'ValidationException' },
            );
          }
          return { Items: [] };
        },
      );
      // Passes the per-account scope guard (anchored `arn:aws:iam::<account>:`
      // prefix) but is far longer than any real IAM/STS principal key.
      const principal = `principal#arn:aws:iam::222222222222:role/${'A'.repeat(3000)}`;
      const r = (await handler(activityEvent({ principal }, groups)).catch((err: unknown) => ({
        statusCode: 500,
        body: String(err),
      }))) as { statusCode: number; body: string };
      expect(r.statusCode).toBeLessThan(500);
    },
  );
});
