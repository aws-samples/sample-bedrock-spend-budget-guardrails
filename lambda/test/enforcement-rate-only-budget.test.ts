import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';

// A rate-only budget is one with `limitUsd: 0` plus an `rpm` (or `tpm`)
// limit. POST /admin/budgets accepts it: its no-op guard only refuses a
// budget that has neither a positive USD limit nor rpm nor tpm. Such a
// budget must only deny when the rate limit is reached; a request count
// below `rpm` must not attach a deny, whatever the period's USD spend.

beforeAll(() => {
  process.env.BUDGETS_TABLE = 'test-budgets';
  process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
  process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
  process.env.RATE_COUNTERS_TABLE = 'test-rate-counters';
  process.env.AWS_ACCOUNT_ID = '123456789012';
});

const iamSendMock = vi.fn();
vi.mock('@aws-sdk/client-iam', () => {
  class FakeCommand {
    constructor(public readonly input: unknown) {}
  }
  return {
    IAMClient: vi.fn().mockImplementation(function () { return { send: iamSendMock }; }),
    AttachUserPolicyCommand: class extends FakeCommand {
      readonly _kind = 'AttachUserPolicyCommand';
    },
    AttachRolePolicyCommand: class extends FakeCommand {
      readonly _kind = 'AttachRolePolicyCommand';
    },
    CreatePolicyCommand: class extends FakeCommand {
      readonly _kind = 'CreatePolicyCommand';
    },
    GetPolicyCommand: class extends FakeCommand {
      readonly _kind = 'GetPolicyCommand';
    },
    DeletePolicyCommand: class extends FakeCommand {
      readonly _kind = 'DeletePolicyCommand';
    },
  };
});

const ddbSendMock = vi.fn();
vi.mock('../src/shared/ddb.js', () => ({
  ddb: { send: (cmd: unknown) => ddbSendMock(cmd) },
  periodFor: () => '2026-05',
  periodEndEpochFor: () => 0,
  oneHourFromNowEpoch: () => 0,
}));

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

vi.mock('../src/shared/activity.js', () => ({
  recordActivity: vi.fn().mockResolvedValue(undefined),
}));

const PRINCIPAL = 'principal#arn:aws:iam::123456789012:user/alice';
const TARGET = 'model#anthropic.claude-opus-4-7-v1';

interface Cmd {
  constructor: { name: string };
  input: Record<string, unknown>;
}

const kindOf = (cmd: unknown): string => (cmd as Cmd).constructor.name;

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-05-20T12:00:00Z'), toFake: ['Date'] });
  ddbSendMock.mockReset();
  iamSendMock.mockReset();
  iamSendMock.mockResolvedValue({});
});

afterEach(() => {
  vi.useRealTimers();
});

/** Create the budget through the admin API and return the item it persisted. */
const createBudgetViaApi = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const { handler } = await import('../src/api/budgets/index.js');
  let persisted: Record<string, unknown> | undefined;
  ddbSendMock.mockImplementation(async (cmd: unknown) => {
    if (kindOf(cmd) === 'PutCommand') persisted = (cmd as Cmd).input.Item as Record<string, unknown>;
    return {};
  });
  const event = {
    routeKey: 'POST /admin/budgets',
    requestContext: {
      authorizer: {
        jwt: { claims: { 'bbg:scope': '["*"]', 'cognito:groups': ['BBG-Admin-Wildcard'] } },
      },
    },
    body: JSON.stringify(body),
    isBase64Encoded: false,
  } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
  const r = (await handler(event)) as { statusCode: number; body: string };
  expect(r.statusCode, r.body).toBe(201);
  expect(persisted).toBeDefined();
  return persisted as Record<string, unknown>;
};

const spendRecord = (spendUsd: number) => ({
  Records: [
    {
      eventName: 'MODIFY' as const,
      dynamodb: {
        NewImage: {
          principal: { S: PRINCIPAL },
          sk: { S: `period#2026-05#target#${TARGET}` },
          spendUsd: { N: String(spendUsd) },
          period: { S: '2026-05' },
          target: { S: TARGET },
        },
      },
    },
  ],
});

/**
 * Run the enforcement handler on one spend update for `budget`, with
 * `requestCount` requests in the current minute's rate bucket. Returns the
 * deny stamps written to the spend row and the IAM commands sent.
 */
const enforce = async (
  budget: Record<string, unknown>,
  requestCount: number,
  spendUsd: number,
): Promise<{ stamps: Record<string, unknown>[]; iamCalls: string[] }> => {
  const stamps: Record<string, unknown>[] = [];
  ddbSendMock.mockImplementation(async (cmd: unknown) => {
    const kind = kindOf(cmd);
    const input = (cmd as Cmd).input;
    if (kind === 'GetCommand') {
      if (input.TableName === 'test-budgets') {
        const key = input.Key as { target?: string };
        return key.target === TARGET ? { Item: budget } : {};
      }
      // Spend-row stamp read-back: report whatever was stamped.
      const last = stamps[stamps.length - 1];
      return { Item: last ? { enforcementPolicyArn: last[':a'] } : {} };
    }
    if (kind === 'BatchGetCommand') {
      return {
        Responses: {
          'test-rate-counters': [
            { principal: PRINCIPAL, bucket: '1m#2026-05-20T12:00', requestCount, tokenCount: 500 },
          ],
        },
      };
    }
    if (kind === 'QueryCommand') return { Items: [] };
    if (kind === 'UpdateCommand') {
      const values = input.ExpressionAttributeValues as Record<string, unknown>;
      if (String(input.UpdateExpression).startsWith('SET enforcementPolicyArn')) stamps.push(values);
      return {};
    }
    throw new Error(`Unexpected DDB command in test: ${kind}`);
  });

  const { handler } = await import('../src/enforcement/index.js');
  await handler(spendRecord(spendUsd) as never);

  const iamCalls = iamSendMock.mock.calls.map(([cmd]) => kindOf(cmd));
  return { stamps, iamCalls };
};

describe('rate-only budget (limitUsd 0 + rpm)', () => {
  it('does not deny a principal whose request count is below rpm', async () => {
    const budget = await createBudgetViaApi({
      principal: PRINCIPAL,
      target: TARGET,
      limitUsd: 0,
      rpm: 2,
    });
    expect(budget).toMatchObject({ limitUsd: 0, rpm: 2, enabled: true });

    // One metered request in the current minute: 1 < rpm 2, so no rate breach.
    const { stamps, iamCalls } = await enforce(budget, 1, 0.02);
    expect({ stamps, iamCalls }).toEqual({ stamps: [], iamCalls: [] });
  });

  it('denies with reason rpm once the request count reaches rpm', async () => {
    const budget = await createBudgetViaApi({
      principal: PRINCIPAL,
      target: TARGET,
      limitUsd: 0,
      rpm: 2,
    });

    const { stamps, iamCalls } = await enforce(budget, 2, 0.02);
    expect(iamCalls).toContain('AttachUserPolicyCommand');
    expect(stamps).toHaveLength(1);
    expect(stamps[0][':r']).toBe('rpm');
  });
});
