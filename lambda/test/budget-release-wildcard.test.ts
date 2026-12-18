import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { denyPolicyName, stampedBudgetTarget } from '../src/shared/policies';

// A `model#*` wildcard budget has no spend row of its own: when it breaches,
// enforcement stamps its deny (named after `model#*`) on the concrete model
// row. POST /admin/budget/release for the wildcard must find and lift that
// deny, and must leave a deny an exact budget put on another row alone.

beforeAll(() => {
  process.env.BUDGETS_TABLE = 'test-budgets';
  process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
  process.env.AWS_ACCOUNT_ID = '123456789012';
});

const ddbSendMock = vi.fn();
vi.mock('../src/shared/ddb.js', () => ({
  ddb: { send: (cmd: unknown) => ddbSendMock(cmd) },
  periodFor: () => '2026-05',
}));

const iamSendMock = vi.fn();
vi.mock('../src/shared/iam-cross-account.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/iam-cross-account.js')>();
  return {
    ...actual,
    iamForAccount: async () => ({ send: (cmd: unknown) => iamSendMock(cmd) }),
  };
});

vi.mock('../src/shared/activity.js', () => ({ recordActivity: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../src/shared/powertools.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  metrics: {
    addMetric: vi.fn(),
    addDimension: vi.fn(),
    publishStoredMetrics: vi.fn(),
    singleMetric: () => ({ addDimension: vi.fn(), addMetric: vi.fn() }),
  },
  MetricUnit: { Count: 'Count' },
}));

const { handler } = await import('../src/api/budgets/index.js');

const PRINCIPAL = 'principal#arn:aws:iam::123456789012:user/alice';
const HAIKU = 'model#anthropic.claude-haiku-4-5';
const OPUS = 'model#anthropic.claude-opus-4-7';
const PERIOD = '2026-05';
const arnFor = (target: string): string =>
  `arn:aws:iam::123456789012:policy/${denyPolicyName(PRINCIPAL, target, PERIOD)}`;
const WILD_ARN = arnFor('model#*');
const OPUS_ARN = arnFor(OPUS);

type SpendRow = { principal: string; sk: string; period: string; target: string; enforcementPolicyArn?: string };
const row = (target: string, enforcementPolicyArn?: string): SpendRow => ({
  principal: PRINCIPAL,
  sk: `period#${PERIOD}#target#${target}`,
  period: PERIOD,
  target,
  ...(enforcementPolicyArn ? { enforcementPolicyArn } : {}),
});

const releaseEvent = (target: string): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'POST /admin/budget/release',
    requestContext: {
      authorizer: { jwt: { claims: { 'bbg:scope': '["*"]', 'cognito:groups': ['BBG-Admin-Wildcard'] } } },
    },
    queryStringParameters: { principal: PRINCIPAL, target },
    isBase64Encoded: false,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

const name = (cmd: unknown): string => (cmd as { constructor: { name: string } }).constructor.name;
const input = (cmd: unknown): Record<string, unknown> => (cmd as { input: Record<string, unknown> }).input;
const deleted = () =>
  iamSendMock.mock.calls.map(([cmd]) => cmd).filter((cmd) => name(cmd) === 'DeletePolicyCommand').map((cmd) => input(cmd).PolicyArn);

let rows: SpendRow[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-05-20T12:00:00Z'));
  ddbSendMock.mockReset();
  iamSendMock.mockReset();
  ddbSendMock.mockImplementation(async (cmd: unknown) => {
    const inp = input(cmd);
    if (name(cmd) === 'QueryCommand') {
      // Honour the filter the way DynamoDB would.
      const filter = String(inp.FilterExpression);
      const t = String((inp.ExpressionAttributeValues as Record<string, unknown>)[':t']);
      const items = rows
        .filter((r) => r.enforcementPolicyArn)
        .filter((r) => (filter.startsWith('begins_with(target, :t)') ? r.target.startsWith(t) : r.target === t))
        .map((r) => ({ ...r }));
      return { Items: items };
    }
    if (name(cmd) === 'UpdateCommand') {
      const key = inp.Key as { sk: string };
      const target = rows.find((r) => r.sk === key.sk);
      const values = inp.ExpressionAttributeValues as Record<string, unknown>;
      if (!target || target.enforcementPolicyArn !== values[':arn']) {
        throw Object.assign(new Error('conditional check failed'), { name: 'ConditionalCheckFailedException' });
      }
      delete target.enforcementPolicyArn;
      return {};
    }
    return {};
  });
  iamSendMock.mockImplementation(async (cmd: unknown) => {
    switch (name(cmd)) {
      case 'ListEntitiesForPolicyCommand':
        return { PolicyUsers: [{ UserName: 'alice' }], PolicyRoles: [] };
      case 'ListPolicyVersionsCommand':
        return { Versions: [] };
      default:
        return {};
    }
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('POST /admin/budget/release for a model#* wildcard budget', () => {
  it('lifts the wildcard deny stamped on a concrete model row', async () => {
    rows = [row(HAIKU, WILD_ARN)];

    const r = (await handler(releaseEvent('model#*'))) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ released: true, policyArn: WILD_ARN });
    expect(deleted()).toEqual([WILD_ARN]);
    expect(rows[0].enforcementPolicyArn).toBeUndefined();
  });

  it("leaves an exact budget's deny on another row alone", async () => {
    rows = [row(HAIKU, WILD_ARN), row(OPUS, OPUS_ARN)];

    const r = (await handler(releaseEvent('model#*'))) as { statusCode: number; body: string };
    expect(JSON.parse(r.body)).toMatchObject({ released: true });
    expect(deleted()).toEqual([WILD_ARN]);
    expect(rows.map((x) => [x.target, x.enforcementPolicyArn])).toEqual([
      [HAIKU, undefined],
      [OPUS, OPUS_ARN],
    ]);
  });

  it('reports nothing to release when only an exact deny exists', async () => {
    rows = [row(OPUS, OPUS_ARN)];

    const r = (await handler(releaseEvent('model#*'))) as { statusCode: number; body: string };
    expect(JSON.parse(r.body)).toMatchObject({ released: false });
    expect(deleted()).toEqual([]);
  });

  it('still releases an exact budget by its own target', async () => {
    rows = [row(OPUS, OPUS_ARN)];

    const r = (await handler(releaseEvent(OPUS))) as { statusCode: number; body: string };
    expect(JSON.parse(r.body)).toMatchObject({ released: true, policyArn: OPUS_ARN });
  });
});

describe('stampedBudgetTarget', () => {
  it('names the exact target, the wildcard, or nothing', () => {
    expect(stampedBudgetTarget(row(OPUS, OPUS_ARN))).toBe(OPUS);
    expect(stampedBudgetTarget(row(HAIKU, WILD_ARN))).toBe('model#*');
    expect(stampedBudgetTarget(row(HAIKU, OPUS_ARN))).toBeUndefined();
    expect(stampedBudgetTarget(row(HAIKU))).toBeUndefined();
  });

  it('handles an inference profile row and its profile#* wildcard', () => {
    const profile = 'profile#arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.anthropic.claude-haiku-4-5';
    const arn = `arn:aws:iam::123456789012:policy/${denyPolicyName(PRINCIPAL, 'profile#*', PERIOD)}`;
    expect(stampedBudgetTarget(row(profile, arn))).toBe('profile#*');
  });
});
