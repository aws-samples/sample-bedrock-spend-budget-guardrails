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

const meEvent = (
  claims: Record<string, string | string[]>,
  qs: Record<string, string> = {},
): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /me/activity',
    requestContext: { authorizer: { jwt: { claims } } },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

describe('GET /me/activity when the Cognito username is the verified email', () => {
  afterEach(() => ddbSendMock.mockReset());

  // user#<email> is the compatibility partition for user.created rows written
  // before api/users keyed on the username. It holds whatever address an admin
  // typed, so it can carry another user's row. When the caller's username is
  // that same address, user#<email> is also the caller's canonical key, and the
  // other user's legacy row must still be filtered out by detail.username.
  it("does not return another user's legacy user.created row from the shared user#<email> partition", async () => {
    const email = 'me@example.com';
    const partition = `user#${email}`;
    const ownRow = {
      principal: partition,
      sk: 'ts#2026-07-30T00:00:00.000Z#own',
      ts: '2026-07-30T00:00:00.000Z',
      type: 'user.updated',
      summary: 'own event',
      detail: { username: email },
    };
    const otherUsersRow = {
      principal: partition,
      sk: 'ts#2026-07-29T00:00:00.000Z#other',
      ts: '2026-07-29T00:00:00.000Z',
      type: 'user.created',
      summary: 'other user created',
      actor: 'admin@example.com',
      detail: { username: 'uuid-other-user' },
    };
    ddbSendMock.mockImplementation((cmd: { input: { ExpressionAttributeValues: Record<string, string> } }) =>
      Promise.resolve({
        Items: cmd.input.ExpressionAttributeValues[':p'] === partition ? [ownRow, otherUsersRow] : [],
      }),
    );

    const r = (await handler(
      meEvent({ 'cognito:username': email, email, email_verified: 'true' }, { limit: '10' }),
    )) as { statusCode: number; body: string };

    expect(r.statusCode).toBe(200);
    const items = JSON.parse(r.body).items as Array<{ summary: string; type: string }>;
    expect(items.map((i) => i.summary)).toEqual(['own event']);
  });
});
