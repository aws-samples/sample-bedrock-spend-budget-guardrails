import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';

// The Budgets page sends only the fields the admin changed, so an unchanged
// save is `PUT /admin/budget` with an empty body (web/test/budget-edit-round-trip.test.tsx
// checks that for the same shapes). This half runs that body through the API
// for every stored budget shape: the item it writes back is the stored item,
// byte for byte, apart from `updatedAt`, which every PUT stamps.

// Read at module load, so set before the import below.
process.env.BUDGETS_TABLE = 'test-budgets';
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';

const ddbSendMock = vi.fn();
vi.mock('../src/shared/ddb.js', () => ({
  ddb: { send: (cmd: unknown) => ddbSendMock(cmd) },
  periodFor: () => '2026-05',
}));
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

const TARGET = 'model#amazon.nova-micro-v1:0';
const warnOnly = [{ at: 80, action: 'warn' }, { at: 100, action: 'warn' }];
const withBlock = [{ at: 80, action: 'warn' }, { at: 100, action: 'block' }];
const stamps = { createdAt: '2026-05-01T00:00:00.000Z', updatedAt: '2026-05-02T00:00:00.000Z' };

/** The same shapes as the web round-trip test, plus a legacy row with no `action`. */
const SHAPES: Record<string, Record<string, unknown>> = {
  'alert-no-thresholds': { limitUsd: 10, action: 'alert', enabled: true, rpm: 2 },
  'alert-warn-only': { limitUsd: 10, action: 'alert', enabled: true, rpm: 2, thresholds: warnOnly },
  'alert-with-block': { limitUsd: 10, action: 'alert', enabled: true, rpm: 2, thresholds: withBlock },
  'alert-rate-only': { limitUsd: 0, action: 'alert', enabled: true, tpm: 100 },
  'deny-warn-only': { limitUsd: 10, action: 'deny', enabled: true, rpm: 2, thresholds: warnOnly },
  'deny-no-thresholds': { limitUsd: 10, action: 'deny', enabled: true, rpm: 2 },
  'deny-with-block': { limitUsd: 10, action: 'deny', enabled: true, rpm: 2, thresholds: withBlock },
  'deny-rate-only': { limitUsd: 0, action: 'deny', enabled: true, rpm: 2 },
  'default-warn-only': { limitUsd: 5, action: 'deny', enabled: true, rpm: 2, thresholds: warnOnly, source: 'default', window: 'monthly' },
  'manifest-no-thresholds': { limitUsd: 5, action: 'alert', enabled: true, rpm: 2, source: 'manifest' },
  'manifest-warn-only': { limitUsd: 5, action: 'alert', enabled: true, rpm: 2, thresholds: warnOnly, source: 'manifest' },
  'manifest-with-block': { limitUsd: 5, action: 'deny', enabled: true, rpm: 2, thresholds: withBlock, source: 'manifest' },
  unlimited: { limitUsd: 0, action: 'alert', enabled: true, unlimited: true },
  'unlimited-deny': { limitUsd: 0, action: 'deny', enabled: true, unlimited: true },
  'unlimited-no-action': { limitUsd: 0, enabled: true, unlimited: true },
  'full-rate-and-condition': {
    limitUsd: 10, action: 'deny', enabled: true, thresholds: withBlock, window: 'weekly',
    rpm: 20, tpm: 5000, rateWindowSeconds: 300, condition: { tagKey: 'team', tagValue: 'ml' },
  },
  'three-decimal-limit': { limitUsd: 0.125, action: 'deny', enabled: true },
  'window-without-rate': { limitUsd: 10, action: 'deny', enabled: true, rateWindowSeconds: 900 },
  disabled: { limitUsd: 10, action: 'deny', enabled: false, rpm: 2 },
  'legacy-no-action': { limitUsd: 10, enabled: true, rpm: 2 },
};

const putEvent = (principal: string, body: unknown): APIGatewayProxyEventV2WithJWTAuthorizer =>
  ({
    routeKey: 'PUT /admin/budget',
    requestContext: {
      authorizer: { jwt: { claims: { 'bbg:scope': '["*"]', 'cognito:groups': ['BBG-Admin-Wildcard'] } } },
    },
    queryStringParameters: { principal, target: TARGET },
    body: JSON.stringify(body),
    isBase64Encoded: false,
  }) as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;

describe('PUT /admin/budget with the empty body of an unchanged save', () => {
  beforeEach(() => {
    ddbSendMock.mockReset();
  });

  for (const [name, shape] of Object.entries(SHAPES)) {
    it(`writes ${name} back unchanged apart from updatedAt`, async () => {
      const principal = `principal#sourceIdentity#${name}`;
      const stored = { principal, target: TARGET, ...shape, ...stamps };
      let written: Record<string, unknown> | undefined;
      ddbSendMock.mockImplementation(async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
        if (cmd.constructor.name === 'GetCommand' && cmd.input.TableName === 'test-budgets') {
          return { Item: structuredClone(stored) };
        }
        if (cmd.constructor.name === 'PutCommand') written = cmd.input.Item as Record<string, unknown>;
        return {};
      });

      const r = (await handler(putEvent(principal, {}))) as { statusCode: number; body: string };
      expect(r.statusCode, r.body).toBe(200);
      expect(written).toBeDefined();
      const { updatedAt, ...rest } = written!;
      const { updatedAt: _old, ...storedRest } = stored;
      expect(JSON.stringify(Object.fromEntries(Object.entries(rest).sort()))).toBe(
        JSON.stringify(Object.fromEntries(Object.entries(storedRest).sort())),
      );
      expect(typeof updatedAt).toBe('string');
    });
  }
});
