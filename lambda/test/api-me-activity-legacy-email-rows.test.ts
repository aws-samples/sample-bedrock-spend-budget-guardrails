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

const meEvent = (claims: Record<string, string | string[]>): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /me/activity',
    requestContext: { authorizer: { jwt: { claims } } },
    queryStringParameters: {},
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

interface QueryInput {
  input: { ExpressionAttributeValues: Record<string, string> };
}

type Row = {
  principal: string;
  sk: string;
  ts: string;
  type: string;
  summary: string;
  actor?: Record<string, string>;
  detail?: Record<string, unknown>;
};

// Legacy user.created rows were keyed on `user#<email at creation time>`, the
// address the admin typed. Here an admin created Bob's Cognito user with
// alice@example.com (a typo, or a shared mailbox), so Bob's user.created row
// sits in `user#alice@example.com` next to Alice's own legacy row until the
// 1-year activity TTL expires. Alice owns and has verified alice@example.com,
// so her token carries email_verified=true and that partition is read for her.
const ALICE_EMAIL = 'alice@example.com';
const table: Record<string, Row[]> = {
  'user#alice-uuid': [
    {
      principal: 'user#alice-uuid',
      sk: 'ts#2026-07-01T00:00:00.000Z#alice',
      ts: '2026-07-01T00:00:00.000Z',
      type: 'user.updated',
      summary: 'User updated',
      actor: { email: 'admin@example.com', sub: 'admin-sub' },
      detail: { username: 'alice-uuid', groups: ['Users'] },
    },
  ],
  [`user#${ALICE_EMAIL}`]: [
    {
      principal: `user#${ALICE_EMAIL}`,
      sk: 'ts#2026-07-20T00:00:00.000Z#bob',
      ts: '2026-07-20T00:00:00.000Z',
      type: 'user.created',
      summary: `User ${ALICE_EMAIL} created`,
      actor: { email: 'admin@example.com', sub: 'admin-sub' },
      detail: { username: 'bob-uuid', groups: ['BBG-Admin-123456789012', 'Users'] },
    },
    {
      principal: `user#${ALICE_EMAIL}`,
      sk: 'ts#2026-06-01T00:00:00.000Z#alice',
      ts: '2026-06-01T00:00:00.000Z',
      type: 'user.created',
      summary: `User ${ALICE_EMAIL} created`,
      actor: { email: 'admin@example.com', sub: 'admin-sub' },
      detail: { username: 'alice-uuid', groups: ['Users'] },
    },
  ],
};

describe('GET /me/activity legacy user#<email> rows', () => {
  afterEach(() => ddbSendMock.mockReset());

  it('returns only the legacy user#<email> rows that name the caller', async () => {
    ddbSendMock.mockImplementation(async (cmd: QueryInput) => ({
      Items: table[cmd.input.ExpressionAttributeValues[':p']] ?? [],
    }));

    const r = (await handler(
      meEvent({
        'cognito:username': 'alice-uuid',
        sub: 'alice-uuid',
        email: ALICE_EMAIL,
        email_verified: 'true',
      }),
    )) as { statusCode: number; body: string };

    expect(r.statusCode).toBe(200);
    const queried = ddbSendMock.mock.calls.map((c) => (c[0] as QueryInput).input.ExpressionAttributeValues[':p']);
    // The caller's canonical and legacy partitions are both read.
    expect(queried).toContain('user#alice-uuid');
    expect(queried).toContain(`user#${ALICE_EMAIL}`);

    const items = JSON.parse(r.body).items as Array<{ ts: string; type: string; detail: Record<string, unknown> }>;
    // Alice's own timeline holds only rows about Alice: her canonical row and
    // her own legacy user.created row, but not Bob's username or groups.
    expect(items.map((it) => it.detail.username)).toEqual(['alice-uuid', 'alice-uuid']);
    expect(items.map((it) => it.ts)).toEqual(['2026-07-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z']);
  });
});
