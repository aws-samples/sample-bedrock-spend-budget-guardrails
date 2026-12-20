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

const SCOPED_ACCOUNT = '222222222222';

// A per-account admin of SCOPED_ACCOUNT (not a wildcard admin).
const scopedActivityEvent = (principal: string): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /admin/principal-activity',
    requestContext: {
      authorizer: {
        jwt: {
          claims: {
            'bbg:scope': JSON.stringify([SCOPED_ACCOUNT]),
            'cognito:groups': [`BBG-Admin-${SCOPED_ACCOUNT}`],
          },
        },
      },
    },
    queryStringParameters: { principal },
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

describe('GET /admin/principal-activity scope guard for non-ARN principal keys', () => {
  afterEach(() => {
    ddbSendMock.mockReset();
  });

  // Session-tag principals are not ARN-keyed, so they belong to no account and
  // are visible to wildcard admins only — even when the tag value contains
  // text that looks like an IAM ARN of the caller's account.
  it.each([
    `sessionTag/arn:aws:iam::${SCOPED_ACCOUNT}:x`,
    `sessionTag/arn:aws:iam:::x/arn:aws:iam::${SCOPED_ACCOUNT}:y`,
  ])('forbids a scoped admin from reading the session-tag timeline %s', async (principal) => {
    ddbSendMock.mockResolvedValue({
      Items: [{ ts: '2026-07-30T00:00:00.000Z', type: 'threshold.warning', summary: 's', detail: {} }],
    });
    const r = (await handler(scopedActivityEvent(principal))) as { statusCode: number; body: string };
    expect({ statusCode: r.statusCode, body: JSON.parse(r.body), ddbCalls: ddbSendMock.mock.calls.length }).toEqual({
      statusCode: 403,
      body: { error: 'Forbidden: principal is outside your scope' },
      ddbCalls: 0,
    });
  });

  it.each([
    `principal#arn:aws:iam::${SCOPED_ACCOUNT}:role/AdminRole`,
    `principal#arn:aws:sts::${SCOPED_ACCOUNT}:assumed-role/AdminRole/alice`,
    `arn:aws:iam::${SCOPED_ACCOUNT}:user/alice`,
  ])('lets a scoped admin read the timeline of %s in their account', async (principal) => {
    ddbSendMock.mockResolvedValue({ Items: [] });
    const r = (await handler(scopedActivityEvent(principal))) as { statusCode: number };
    expect(r.statusCode).toBe(200);
    expect(ddbSendMock).toHaveBeenCalledTimes(1);
  });
});
