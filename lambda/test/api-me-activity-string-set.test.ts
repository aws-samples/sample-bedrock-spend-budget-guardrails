import { describe, expect, it } from 'vitest';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';

// Env must be set BEFORE the handler module is imported — it reads these table
// names into module-level consts at load time. Static credentials + region let
// the DynamoDB client sign requests without touching any credential chain.
process.env.PRINCIPALS_SEEN_TABLE = 'test-principals-seen';
process.env.PRINCIPAL_ACTIVITY_TABLE = 'test-principal-activity';
process.env.HOME_REGION = 'us-east-1';
process.env.AWS_REGION = 'us-east-1';
process.env.AWS_ACCESS_KEY_ID = 'AKIDTEST';
process.env.AWS_SECRET_ACCESS_KEY = 'secret';

// Uses the shared DocumentClient (default unmarshall options) and replaces only
// its HTTP transport with a canned DynamoDB wire response, so the row goes
// through the same unmarshalling as in production.
const { ddb } = await import('../src/shared/ddb.js');
const { handler } = await import('../src/api/identities/index.js');

// A principal-activity row whose detail.groups is a DynamoDB string set (SS),
// which the DocumentClient writes when given a JS Set and reads back as a Set.
const wireBody = JSON.stringify({
  Count: 1,
  ScannedCount: 1,
  Items: [
    {
      principal: { S: 'principal#arn:aws:iam::1:role/X' },
      sk: { S: 'ts#2026-07-30T00:00:00.000Z#a' },
      ts: { S: '2026-07-30T00:00:00.000Z' },
      type: { S: 'user.groups.updated' },
      summary: { S: 'Groups updated' },
      actor: { M: { email: { S: 'admin@example.com' } } },
      detail: {
        M: {
          username: { S: 'me@example.com' },
          groups: { SS: ['Engineering', 'Research'] },
        },
      },
    },
  ],
});

(ddb.config as unknown as { requestHandler: unknown }).requestHandler = {
  handle: async () => ({
    response: {
      statusCode: 200,
      reason: 'OK',
      headers: { 'content-type': 'application/x-amz-json-1.0' },
      body: new TextEncoder().encode(wireBody),
    },
  }),
  updateHttpClientConfig: () => undefined,
  httpHandlerConfigs: () => ({}),
};

const meEvent = (claims: Record<string, string | string[]>): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /me/activity',
    requestContext: { authorizer: { jwt: { claims } } },
    queryStringParameters: {},
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

describe('GET /me/activity with a string-set detail field', () => {
  it('returns allowlisted detail.groups stored as a DynamoDB string set as a list of group names', async () => {
    const r = (await handler(meEvent({ 'bbg:principal': 'arn:aws:iam::1:role/X' }))) as {
      statusCode: number;
      body: string;
    };
    expect(r.statusCode).toBe(200);
    const item = JSON.parse(r.body).items[0];
    expect(item.byAdmin).toBe(true);
    expect(item.detail.username).toBe('me@example.com');
    // `groups` is on the self-service allowlist: the caller sees the stored
    // group names, not an empty object.
    expect(item.detail.groups).toEqual(['Engineering', 'Research']);
  });
});
