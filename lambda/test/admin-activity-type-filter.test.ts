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

const centralEvent = (qs: Record<string, string>): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'GET /admin/activity',
    requestContext: { authorizer: { jwt: { claims: { 'cognito:groups': ['BBG-Admin-Wildcard'] } } } },
    queryStringParameters: qs,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

type QueryInput = { input: { FilterExpression?: string; ExpressionAttributeValues: Record<string, string> } };

// Stand-in for the byDay GSI: applies the FilterExpression the handler sends.
const rows = [
  { principal: 'principal#a', sk: 'ts#2026-07-30T00:00:02.000Z#a', ts: '2026-07-30T00:00:02.000Z', type: 'threshold.warning', summary: 's' },
  { principal: 'principal#b', sk: 'ts#2026-07-30T00:00:01.000Z#b', ts: '2026-07-30T00:00:01.000Z', type: 'policy.attached', summary: 's' },
];
const byDayGsi = (cmd: QueryInput) => {
  const ty = cmd.input.FilterExpression ? cmd.input.ExpressionAttributeValues[':ty'] : undefined;
  return Promise.resolve({ Items: rows.filter((r) => ty === undefined || r.type === ty) });
};

describe('GET /admin/activity type filter', () => {
  afterEach(() => ddbSendMock.mockReset());

  it('rejects a type filter longer than 64 characters instead of returning every type', async () => {
    ddbSendMock.mockImplementation(byDayGsi);
    const longType = `budget.${'x'.repeat(60)}`; // 67 characters

    const r = (await handler(centralEvent({ type: longType, days: '1' }))) as { statusCode: number; body: string };

    expect(r.statusCode).toBe(400);
    expect(JSON.parse(r.body)).not.toHaveProperty('items');
    expect(ddbSendMock).not.toHaveBeenCalled();
  });

  it('returns only rows of the requested type for a 64-character type filter', async () => {
    ddbSendMock.mockImplementation(byDayGsi);
    const maxType = `policy.${'y'.repeat(57)}`; // 64 characters

    const r = (await handler(centralEvent({ type: maxType, days: '1' }))) as { statusCode: number; body: string };

    expect(r.statusCode).toBe(200);
    expect((JSON.parse(r.body) as { items: unknown[] }).items).toEqual([]);
    expect((ddbSendMock.mock.calls[0][0] as QueryInput).input.ExpressionAttributeValues[':ty']).toBe(maxType);
  });
});
