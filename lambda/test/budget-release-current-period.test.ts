import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { denyPolicyName } from '../src/shared/policies';

// POST /admin/budget/release when the budget has a stamped RunningSpend row
// for a closed period (period-rollover keeps the stamp when detach/delete did
// not fully succeed, so the cleanup can be redriven) next to the current
// period's row. The current period's deny is the one blocking the principal,
// so the release only reports released:true once that deny is lifted.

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
const TARGET = 'model#anthropic.claude-sonnet-4-6';
const CLOSED_PERIOD = '2026-04';
const CURRENT_PERIOD = '2026-05';
const policyArnFor = (period: string): string =>
  `arn:aws:iam::123456789012:policy/${denyPolicyName(PRINCIPAL, TARGET, period)}`;
const CLOSED_ARN = policyArnFor(CLOSED_PERIOD);
const CURRENT_ARN = policyArnFor(CURRENT_PERIOD);

const releaseEvent = (): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'POST /admin/budget/release',
    requestContext: {
      authorizer: { jwt: { claims: { 'bbg:scope': '["*"]', 'cognito:groups': ['BBG-Admin-Wildcard'] } } },
    },
    queryStringParameters: { principal: PRINCIPAL, target: TARGET },
    isBase64Encoded: false,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

const commandName = (cmd: unknown): string => (cmd as { constructor: { name: string } }).constructor.name;
const commandInput = (cmd: unknown): Record<string, unknown> =>
  (cmd as { input: Record<string, unknown> }).input;

type SpendRow = {
  principal: string;
  sk: string;
  period: string;
  target: string;
  spendUsd: number;
  enforcementPolicyArn?: string;
};

const spendRow = (period: string, enforcementPolicyArn?: string): SpendRow => ({
  principal: PRINCIPAL,
  sk: `period#${period}#target#${TARGET}`,
  period,
  target: TARGET,
  spendUsd: 12,
  ...(enforcementPolicyArn ? { enforcementPolicyArn } : {}),
});

const commandsNamed = (mock: typeof iamSendMock, name: string): Record<string, unknown>[] =>
  mock.mock.calls.map(([cmd]) => cmd).filter((cmd) => commandName(cmd) === name).map(commandInput);

describe('POST /admin/budget/release with a stamped closed-period row', () => {
  let rows: SpendRow[];
  // Called on each DetachUserPolicy, i.e. while the release is in progress.
  let onDetach: () => void;

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    // Keep the clock in CURRENT_PERIOD (2026-05), so 2026-04 is the closed one.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-20T12:00:00Z'));
    rows = [];
    onDetach = () => undefined;
    ddbSendMock.mockReset();
    iamSendMock.mockReset();
    ddbSendMock.mockImplementation(async (cmd: unknown) => {
      const input = commandInput(cmd);
      if (commandName(cmd) === 'QueryCommand') {
        // Like DynamoDB: ascending sort-key order unless ScanIndexForward is
        // false, and the filter keeps stamped rows only.
        const items = rows
          .filter((r) => r.enforcementPolicyArn)
          .sort((a, b) => a.sk.localeCompare(b.sk))
          .map((r) => ({ ...r }));
        return { Items: input.ScanIndexForward === false ? items.reverse() : items };
      }
      if (commandName(cmd) === 'UpdateCommand') {
        const key = input.Key as { sk: string };
        const target = rows.find((r) => r.sk === key.sk);
        const values = input.ExpressionAttributeValues as Record<string, unknown>;
        if (!target || target.enforcementPolicyArn !== values[':arn']) {
          throw Object.assign(new Error('conditional check failed'), { name: 'ConditionalCheckFailedException' });
        }
        delete target.enforcementPolicyArn;
        return {};
      }
      return {};
    });
    iamSendMock.mockImplementation(async (cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'ListEntitiesForPolicyCommand':
          return { PolicyUsers: [{ UserName: 'alice' }], PolicyRoles: [] };
        case 'ListPolicyVersionsCommand':
          return { Versions: [] };
        case 'DetachUserPolicyCommand':
          onDetach();
          return {};
        default:
          return {};
      }
    });
  });

  it('releases the current period deny, not only the closed period deny', async () => {
    rows = [spendRow(CLOSED_PERIOD, CLOSED_ARN), spendRow(CURRENT_PERIOD, CURRENT_ARN)];

    const r = (await handler(releaseEvent())) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.body) as { released: boolean; policyArn?: string };

    // The IAM mock reports alice attached to BOTH policies, and the leftover
    // closed-period deny has no time condition, so it must go too: releasing
    // only the current one would still leave alice blocked.
    expect({
      released: body.released,
      policyArn: body.policyArn,
      detached: commandsNamed(iamSendMock, 'DetachUserPolicyCommand').map((c) => c.PolicyArn),
      deleted: commandsNamed(iamSendMock, 'DeletePolicyCommand').map((c) => c.PolicyArn),
      stamps: rows.map((row) => [row.period, row.enforcementPolicyArn]),
    }).toEqual({
      released: true,
      policyArn: CURRENT_ARN,
      detached: [CLOSED_ARN, CURRENT_ARN],
      deleted: [CLOSED_ARN, CURRENT_ARN],
      stamps: [
        [CLOSED_PERIOD, undefined],
        [CURRENT_PERIOD, undefined],
      ],
    });
  });

  it('does not report released when the current period is enforced while the release runs', async () => {
    rows = [spendRow(CLOSED_PERIOD, CLOSED_ARN), spendRow(CURRENT_PERIOD)];
    onDetach = () => {
      const current = rows.find((row) => row.period === CURRENT_PERIOD);
      if (current) current.enforcementPolicyArn = CURRENT_ARN;
    };

    const r = (await handler(releaseEvent())) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(200);
    const body = JSON.parse(r.body) as { released: boolean; policyArn?: string };

    expect({
      released: body.released,
      policyArn: body.policyArn,
      deleted: commandsNamed(iamSendMock, 'DeletePolicyCommand').map((c) => c.PolicyArn),
      stamps: rows.map((row) => [row.period, row.enforcementPolicyArn]),
    }).toEqual({
      released: false,
      policyArn: CLOSED_ARN,
      deleted: [CLOSED_ARN],
      stamps: [
        [CLOSED_PERIOD, undefined],
        [CURRENT_PERIOD, CURRENT_ARN],
      ],
    });
  });

  it('still releases a closed period leftover deny when no newer period is enforced', async () => {
    rows = [spendRow(CLOSED_PERIOD, CLOSED_ARN), spendRow(CURRENT_PERIOD)];

    const r = (await handler(releaseEvent())) as { statusCode: number; body: string };
    expect(JSON.parse(r.body)).toEqual({ released: true, policyArn: CLOSED_ARN });
    expect(commandsNamed(iamSendMock, 'DeletePolicyCommand').map((c) => c.PolicyArn)).toEqual([CLOSED_ARN]);
    expect(rows.map((row) => row.enforcementPolicyArn)).toEqual([undefined, undefined]);
  });

  it('reads every page, so a stamped row after an empty 1 MB page is still released', async () => {
    rows = [spendRow(CLOSED_PERIOD), spendRow(CURRENT_PERIOD, CURRENT_ARN)];
    // First page: 1 MB read before the filter kept anything.
    let firstPage = true;
    const base = ddbSendMock.getMockImplementation()!;
    ddbSendMock.mockImplementation(async (cmd: unknown) => {
      if (commandName(cmd) === 'QueryCommand' && firstPage) {
        firstPage = false;
        return { Items: [], LastEvaluatedKey: { principal: PRINCIPAL, sk: 'period#2026-04#target#zzz' } };
      }
      return base(cmd);
    });

    const r = (await handler(releaseEvent())) as { statusCode: number; body: string };
    expect(JSON.parse(r.body)).toEqual({ released: true, policyArn: CURRENT_ARN });
    expect(rows.map((row) => row.enforcementPolicyArn)).toEqual([undefined, undefined]);
  });

  it('names the current deny when an older weekly leftover sorts after it (budget window changed)', async () => {
    // A weekly budget was switched to monthly. Sort keys order by window
    // prefix ("weekly:" > "2026-"), not by time, so the leftover weekly row
    // comes back after the current monthly row.
    const weekly = 'weekly:2026-W10';
    rows = [spendRow(weekly, policyArnFor(weekly)), spendRow(CURRENT_PERIOD, CURRENT_ARN)];

    const r = (await handler(releaseEvent())) as { statusCode: number; body: string };
    expect(JSON.parse(r.body)).toEqual({ released: true, policyArn: CURRENT_ARN });
    expect(commandsNamed(iamSendMock, 'DeletePolicyCommand').map((c) => c.PolicyArn).sort()).toEqual(
      [CURRENT_ARN, policyArnFor(weekly)].sort(),
    );
    expect(rows.map((row) => row.enforcementPolicyArn)).toEqual([undefined, undefined]);
  });

  it('stops with 500 and keeps the stamps it did not reach when a detach fails', async () => {
    rows = [spendRow(CLOSED_PERIOD, CLOSED_ARN), spendRow(CURRENT_PERIOD, CURRENT_ARN)];
    const base = iamSendMock.getMockImplementation()!;
    iamSendMock.mockImplementation(async (cmd: unknown) => {
      if (commandName(cmd) === 'DetachUserPolicyCommand' && commandInput(cmd).PolicyArn === CURRENT_ARN) {
        throw Object.assign(new Error('throttled'), { name: 'Throttling' });
      }
      return base(cmd);
    });

    const r = (await handler(releaseEvent())) as { statusCode: number; body: string };
    expect(r.statusCode).toBe(500);
    // The closed leftover was fully released; the current deny keeps its record.
    expect(rows.map((row) => row.enforcementPolicyArn)).toEqual([undefined, CURRENT_ARN]);
  });
});
