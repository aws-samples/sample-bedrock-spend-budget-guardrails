import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { denyPolicyName } from '../src/shared/policies.js';

// Which budgets an rpm/tpm breach denies. The rule keys on the budget's
// stated action:
// - `action: alert`: a rate breach never denies. Enforcement counts it in
//   `AlertOnlyBreaches` and marks the spend row (`rateAlertReason`) once,
//   so notify sends the alert email.
// - `action: deny`, whatever its thresholds: a rate breach denies.
// - A manifest entry with no thresholds is stored as `action: alert` by
//   default (the manifest maps "no block step" to alert), not by choice;
//   it keeps its rate deny.
// The `<dimension>#*` wildcard budget is still evaluated after an alert
// budget, and the marker is written only when no budget denied the row.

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

const { addMetricMock, recordActivityMock, logInfoMock } = vi.hoisted(() => ({
  addMetricMock: vi.fn(),
  recordActivityMock: vi.fn(),
  logInfoMock: vi.fn(),
}));

vi.mock('../src/shared/powertools.js', () => ({
  logger: { info: logInfoMock, warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  metrics: {
    addMetric: addMetricMock,
    addDimension: vi.fn(),
    publishStoredMetrics: vi.fn(),
    singleMetric: () => ({ addDimension: vi.fn(), addMetric: addMetricMock }),
  },
  MetricUnit: { Count: 'Count' },
}));

vi.mock('../src/shared/activity.js', () => ({
  recordActivity: recordActivityMock,
}));

const USER = 'principal#arn:aws:iam::123456789012:user/alice';
const UNKNOWN = 'principal#unknown';
const TARGET = 'model#anthropic.claude-opus-4-7-v1';
const WILDCARD = 'model#*';
const RATE_BREACH = { requestCount: 5, tokenCount: 10 };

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
  addMetricMock.mockReset();
  logInfoMock.mockReset();
  recordActivityMock.mockReset();
  recordActivityMock.mockResolvedValue(undefined);
  delete process.env.ENFORCEMENT_PAUSED;
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.ENFORCEMENT_PAUSED;
});

const adminEvent = (routeKey: string, body: unknown) =>
  ({
    routeKey,
    requestContext: {
      authorizer: {
        jwt: { claims: { 'bbg:scope': '["*"]', 'cognito:groups': ['BBG-Admin-Wildcard'] } },
      },
    },
    body: JSON.stringify(body),
    isBase64Encoded: false,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

/** Create the budget through POST /admin/budgets and return the item it persisted. */
const createBudgetViaApi = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const { handler } = await import('../src/api/budgets/index.js');
  let persisted: Record<string, unknown> | undefined;
  ddbSendMock.mockImplementation(async (cmd: unknown) => {
    if (kindOf(cmd) === 'PutCommand') persisted = (cmd as Cmd).input.Item as Record<string, unknown>;
    return {};
  });
  const r = (await handler(adminEvent('POST /admin/budgets', body))) as { statusCode: number; body: string };
  expect(r.statusCode, r.body).toBe(201);
  expect(persisted).toBeDefined();
  return persisted as Record<string, unknown>;
};

/** Apply a one-entry manifest through POST /admin/budgets:apply and return the item it persisted. */
const applyManifestBudget = async (entry: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const { handler } = await import('../src/api/budgets/index.js');
  let persisted: Record<string, unknown> | undefined;
  ddbSendMock.mockImplementation(async (cmd: unknown) => {
    const kind = kindOf(cmd);
    if (kind === 'ScanCommand') return { Items: [] };
    if (kind === 'PutCommand') persisted = (cmd as Cmd).input.Item as Record<string, unknown>;
    return {};
  });
  const r = (await handler(
    adminEvent('POST /admin/budgets:apply', {
      manifest: { apiVersion: 'bbg/v1', kind: 'BudgetSet', budgets: [entry] },
    }),
  )) as { statusCode: number; body: string };
  expect(r.statusCode, r.body).toBe(200);
  expect(persisted).toBeDefined();
  return persisted as Record<string, unknown>;
};

interface EnforceOpts {
  principal?: string;
  period?: string;
  spendUsd?: number;
  counts?: { requestCount: number; tokenCount: number };
  /** Extra attributes on the stream record's NewImage, as raw AttributeValues. */
  image?: Record<string, unknown>;
}

/**
 * Run the enforcement handler on one spend update. `budgets` maps a budget
 * target to the row the Budgets table returns. Returns the deny stamps and
 * rate-alert marks written to the spend row, and the IAM commands sent.
 */
const enforce = async (budgets: Record<string, Record<string, unknown>>, opts: EnforceOpts = {}) => {
  const principal = opts.principal ?? USER;
  const period = opts.period ?? '2026-05';
  const counts = opts.counts ?? RATE_BREACH;
  const stamps: Record<string, unknown>[] = [];
  const marks: Record<string, unknown>[] = [];
  ddbSendMock.mockImplementation(async (cmd: unknown) => {
    const kind = kindOf(cmd);
    const input = (cmd as Cmd).input;
    if (kind === 'GetCommand') {
      if (input.TableName === 'test-budgets') {
        const key = input.Key as { target?: string };
        const item = key.target ? budgets[key.target] : undefined;
        return item ? { Item: item } : {};
      }
      // Spend-row stamp read-back: report whatever was stamped.
      const last = stamps[stamps.length - 1];
      return { Item: last ? { enforcementPolicyArn: last[':a'] } : {} };
    }
    if (kind === 'BatchGetCommand') {
      return {
        Responses: {
          'test-rate-counters': [{ principal, bucket: '1m#2026-05-20T12:00', ...counts }],
        },
      };
    }
    if (kind === 'QueryCommand') return { Items: [] };
    if (kind === 'UpdateCommand') {
      const values = input.ExpressionAttributeValues as Record<string, unknown>;
      const expr = String(input.UpdateExpression);
      if (expr.startsWith('SET enforcementPolicyArn')) stamps.push(values);
      if (expr.startsWith('SET rateAlertReason')) {
        expect(input.TableName).toBe('test-running-spend');
        expect(input.ConditionExpression).toBe(
          'attribute_not_exists(rateAlertReason) AND attribute_not_exists(enforcementPolicyArn)',
        );
        marks.push(values);
      }
      return {};
    }
    throw new Error(`Unexpected DDB command in test: ${kind}`);
  });

  const { handler } = await import('../src/enforcement/index.js');
  await handler({
    Records: [
      {
        eventName: 'MODIFY' as const,
        dynamodb: {
          NewImage: {
            principal: { S: principal },
            sk: { S: `period#${period}#target#${TARGET}` },
            spendUsd: { N: String(opts.spendUsd ?? 0.02) },
            period: { S: period },
            target: { S: TARGET },
            ...opts.image,
          },
        },
      },
    ],
  } as never);

  const iamCalls = iamSendMock.mock.calls.map(([cmd]) => kindOf(cmd));
  const policyNames = iamSendMock.mock.calls
    .filter(([cmd]) => kindOf(cmd) === 'CreatePolicyCommand')
    .map(([cmd]) => String((cmd as Cmd).input.PolicyName));
  const metricNames = addMetricMock.mock.calls.map(([name]) => String(name));
  const alertLogs = logInfoMock.mock.calls
    .filter(([msg]) => msg === 'Alert-only budget breached')
    .map(([, ctx]) => ctx as Record<string, unknown>);
  return { stamps, marks, iamCalls, policyNames, metricNames, alertLogs };
};

const count = (names: string[], name: string) => names.filter((n) => n === name).length;

describe('alert budget (action: alert) with rate limits', () => {
  it('does not deny on an rpm breach, counts it, logs it and marks the row for the alert email', async () => {
    const budget = await createBudgetViaApi({ principal: USER, target: TARGET, limitUsd: 10, action: 'alert', rpm: 2 });
    expect(budget).toMatchObject({ action: 'alert', rpm: 2 });

    const r = await enforce({ [TARGET]: budget });
    expect({ stamps: r.stamps, iamCalls: r.iamCalls }).toEqual({ stamps: [], iamCalls: [] });
    expect(count(r.metricNames, 'AlertOnlyBreaches')).toBe(1);
    expect(r.metricNames).not.toContain('RateLimitEnforcementApplied');
    expect(r.metricNames).not.toContain('EnforcementApplied');
    expect(r.alertLogs).toEqual([{ principal: USER, target: TARGET, rowTarget: TARGET, reason: 'rpm' }]);
    expect(r.marks).toEqual([{ ':r': 'rpm', ':m': { value: 5, limit: 2, windowSeconds: 60 } }]);
  });

  it('does not deny on a tpm breach of a rate-only alert budget (limitUsd 0)', async () => {
    const budget = await createBudgetViaApi({ principal: USER, target: TARGET, limitUsd: 0, action: 'alert', tpm: 100 });

    const r = await enforce({ [TARGET]: budget }, { counts: { requestCount: 1, tokenCount: 500 }, spendUsd: 0 });
    expect({ stamps: r.stamps, iamCalls: r.iamCalls }).toEqual({ stamps: [], iamCalls: [] });
    expect(r.marks).toEqual([{ ':r': 'tpm', ':m': { value: 500, limit: 100, windowSeconds: 60 } }]);
  });

  it('does not deny on a rate breach even with an explicit block threshold', async () => {
    const budget = await createBudgetViaApi({
      principal: USER,
      target: TARGET,
      limitUsd: 10,
      action: 'alert',
      thresholds: [
        { at: 80, action: 'warn' },
        { at: 100, action: 'block' },
      ],
      rpm: 2,
    });
    expect(budget.action).toBe('alert');

    const r = await enforce({ [TARGET]: budget });
    expect(r.iamCalls).toEqual([]);
    expect(r.marks).toHaveLength(1);
  });

  it('still denies on dollars, with reason usd, past its block threshold while the rate limit is reached', async () => {
    const budget = await createBudgetViaApi({
      principal: USER,
      target: TARGET,
      limitUsd: 10,
      action: 'alert',
      thresholds: [
        { at: 80, action: 'warn' },
        { at: 100, action: 'block' },
      ],
      rpm: 2,
    });

    const r = await enforce({ [TARGET]: budget }, { spendUsd: 25 });
    expect(r.policyNames).toEqual([denyPolicyName(USER, TARGET, '2026-05')]);
    expect(r.stamps).toHaveLength(1);
    expect(r.stamps[0][':r']).toBe('usd');
    expect(r.metricNames).not.toContain('AlertOnlyBreaches');
    expect(r.marks).toEqual([]);
  });

  it('counts one breach when the rate and dollar limits are both reached', async () => {
    const budget = await createBudgetViaApi({ principal: USER, target: TARGET, limitUsd: 1, action: 'alert', rpm: 2 });

    const r = await enforce({ [TARGET]: budget }, { spendUsd: 5 });
    expect(r.iamCalls).toEqual([]);
    expect(count(r.metricNames, 'AlertOnlyBreaches')).toBe(1);
    expect(r.alertLogs).toEqual([{ principal: USER, target: TARGET, rowTarget: TARGET, reason: 'rpm' }]);
  });

  it('does not report an alert principal#unknown budget as unattachable', async () => {
    const budget = await createBudgetViaApi({ principal: UNKNOWN, target: TARGET, limitUsd: 10, action: 'alert', rpm: 2 });

    const r = await enforce({ [TARGET]: budget }, { principal: UNKNOWN });
    expect(r.iamCalls).toEqual([]);
    expect(r.metricNames).not.toContain('EnforcementUnattachable');
    expect(r.metricNames).toContain('AlertOnlyBreaches');
    const activityTypes = recordActivityMock.mock.calls.map(([a]) => (a as { type: string }).type);
    expect(activityTypes).not.toContain('enforcement.unattachable');
  });

  it('marks the row while ENF-2 pauses enforcement, and reports no paused deny', async () => {
    const budget = await createBudgetViaApi({ principal: USER, target: TARGET, limitUsd: 10, action: 'alert', rpm: 2 });
    process.env.ENFORCEMENT_PAUSED = 'true';

    const r = await enforce({ [TARGET]: budget });
    expect(r.metricNames).not.toContain('EnforcementPaused');
    expect(r.marks).toHaveLength(1);
  });

  it('does not mark a row that already carries the marker', async () => {
    const budget = await createBudgetViaApi({ principal: USER, target: TARGET, limitUsd: 10, action: 'alert', rpm: 2 });

    const r = await enforce({ [TARGET]: budget }, { image: { rateAlertReason: { S: 'rpm' } } });
    expect(r.metricNames).toContain('AlertOnlyBreaches');
    expect(r.marks).toEqual([]);
  });

  it('does not mark a row denied by another budget', async () => {
    const budget = await createBudgetViaApi({ principal: USER, target: TARGET, limitUsd: 10, action: 'alert', rpm: 2 });

    const r = await enforce(
      { [TARGET]: budget },
      { image: { enforcementPolicyArn: { S: 'arn:aws:iam::123456789012:policy/bbg-deny-x-2026-05' } } },
    );
    expect(r.iamCalls).toEqual([]);
    expect(r.marks).toEqual([]);
  });

  it('does not mark a row of a closed period', async () => {
    const budget = await createBudgetViaApi({ principal: USER, target: TARGET, limitUsd: 10, action: 'alert', rpm: 2 });

    const r = await enforce({ [TARGET]: budget }, { period: '2026-04' });
    expect(r.iamCalls).toEqual([]);
    expect(r.marks).toEqual([]);
  });
});

describe('deny budgets and manifest defaults keep their rate deny', () => {
  it('denies a deny budget on an rpm breach', async () => {
    const budget = await createBudgetViaApi({ principal: USER, target: TARGET, limitUsd: 10, rpm: 2 });

    const r = await enforce({ [TARGET]: budget });
    expect(r.policyNames).toEqual([denyPolicyName(USER, TARGET, '2026-05')]);
    expect(r.iamCalls).toContain('AttachUserPolicyCommand');
    expect(r.stamps).toHaveLength(1);
    expect(r.stamps[0][':r']).toBe('rpm');
    expect(r.marks).toEqual([]);
  });

  it('denies an action: deny budget with warn-only thresholds', async () => {
    const budget = await createBudgetViaApi({
      principal: USER,
      target: TARGET,
      limitUsd: 10,
      action: 'deny',
      thresholds: [
        { at: 80, action: 'warn' },
        { at: 100, action: 'warn' },
      ],
      rpm: 2,
    });
    expect(budget.action).toBe('deny');

    const r = await enforce({ [TARGET]: budget });
    expect(r.policyNames).toEqual([denyPolicyName(USER, TARGET, '2026-05')]);
    expect(r.metricNames).not.toContain('AlertOnlyBreaches');
  });

  it('denies a default-materialized budget (action deny) with warn-only default thresholds', async () => {
    const budget = {
      principal: USER,
      target: TARGET,
      limitUsd: 10,
      enabled: true,
      action: 'deny',
      window: 'monthly',
      thresholds: [
        { at: 80, action: 'warn' },
        { at: 100, action: 'warn' },
      ],
      source: 'default',
      rpm: 2,
    };

    const r = await enforce({ [TARGET]: budget });
    expect(r.policyNames).toEqual([denyPolicyName(USER, TARGET, '2026-05')]);
  });

  it('denies a manifest entry with no thresholds (stored as alert by default)', async () => {
    const budget = await applyManifestBudget({
      principal: 'arn:aws:iam::123456789012:user/alice',
      target: 'anthropic.claude-opus-4-7-v1',
      limitUsd: 5,
      rpm: 2,
    });
    expect(budget).toMatchObject({ action: 'alert', source: 'manifest' });
    expect(budget.thresholds).toBeUndefined();

    const r = await enforce({ [TARGET]: budget });
    expect(r.policyNames).toEqual([denyPolicyName(USER, TARGET, '2026-05')]);
    expect(r.marks).toEqual([]);
  });

  it('does not deny a manifest entry whose thresholds have no block step', async () => {
    const budget = await applyManifestBudget({
      principal: 'arn:aws:iam::123456789012:user/alice',
      target: 'anthropic.claude-opus-4-7-v1',
      limitUsd: 5,
      thresholds: [
        { at: 80, action: 'warn' },
        { at: 100, action: 'warn' },
      ],
      rpm: 2,
    });
    expect(budget).toMatchObject({ action: 'alert', source: 'manifest' });

    const r = await enforce({ [TARGET]: budget });
    expect(r.iamCalls).toEqual([]);
    expect(r.marks).toHaveLength(1);
  });
});

describe('exact and wildcard budgets', () => {
  it('still evaluates the wildcard deny budget after an alert exact budget, and leaves no alert mark', async () => {
    const exact = await createBudgetViaApi({ principal: USER, target: TARGET, limitUsd: 10, action: 'alert', rpm: 2 });
    const wild = await createBudgetViaApi({ principal: USER, target: WILDCARD, limitUsd: 10, rpm: 2 });

    const r = await enforce({ [TARGET]: exact, [WILDCARD]: wild });
    expect(r.policyNames).toEqual([denyPolicyName(USER, WILDCARD, '2026-05')]);
    expect(r.iamCalls).toContain('AttachUserPolicyCommand');
    expect(r.stamps).toHaveLength(1);
    expect(r.stamps[0][':r']).toBe('rpm');
    expect(r.marks).toEqual([]);
  });

  it('denies under the exact deny budget when the wildcard is an alert budget', async () => {
    const exact = await createBudgetViaApi({ principal: USER, target: TARGET, limitUsd: 10, rpm: 2 });
    const wild = await createBudgetViaApi({ principal: USER, target: WILDCARD, limitUsd: 10, action: 'alert', rpm: 2 });

    const r = await enforce({ [TARGET]: exact, [WILDCARD]: wild });
    expect(r.policyNames).toEqual([denyPolicyName(USER, TARGET, '2026-05')]);
    expect(r.marks).toEqual([]);
  });

  it('logs the wildcard budget target when the wildcard alert budget breaches', async () => {
    const wild = await createBudgetViaApi({ principal: USER, target: WILDCARD, limitUsd: 10, action: 'alert', rpm: 2 });

    const r = await enforce({ [WILDCARD]: wild });
    expect(r.iamCalls).toEqual([]);
    expect(r.alertLogs).toEqual([{ principal: USER, target: WILDCARD, rowTarget: TARGET, reason: 'rpm' }]);
    expect(r.marks).toHaveLength(1);
  });
});

describe('bookkeeping writes', () => {
  it('skips a record that changes only the rate alert attributes', async () => {
    const base = {
      principal: { S: USER },
      sk: { S: `period#2026-05#target#${TARGET}` },
      spendUsd: { N: '0.02' },
      period: { S: '2026-05' },
      target: { S: TARGET },
    };
    const { handler } = await import('../src/enforcement/index.js');
    await handler({
      Records: [
        {
          eventName: 'MODIFY' as const,
          dynamodb: {
            OldImage: base,
            NewImage: {
              ...base,
              rateAlertReason: { S: 'rpm' },
              rateAlertMetric: { M: { value: { N: '5' }, limit: { N: '2' }, windowSeconds: { N: '60' } } },
              rateAlertNotified: { BOOL: true },
            },
          },
        },
      ],
    } as never);
    expect(ddbSendMock).not.toHaveBeenCalled();
  });
});
