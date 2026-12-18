/**
 * The meter materializes a default-deny budget only for a principal × target
 * that has no budget at all. A principal covered by an operator's wildcard
 * `model#*` budget (here an unlimited one) already has a budget, so a
 * transient failure reading that wildcard row must not be taken as "no
 * budget": a materialized exact `model#<id>` default row is permanent and
 * enforcement evaluates it alongside the wildcard, overriding the operator's
 * choice.
 */
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { CloudWatchLogsEvent } from 'aws-lambda';
import type { BedrockInvocationLog } from '../src/meter/index.js';
import { ddb } from '../src/shared/ddb.js';
import { DEFAULTS_PRINCIPAL, DEFAULTS_TARGET } from '../src/shared/defaults.js';

vi.mock('../src/shared/ddb.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/shared/ddb.js')>(),
  ddb: { send: vi.fn() },
}));

process.env.RUNNING_SPEND_TABLE = 'test-bbg-running-spend';
process.env.METER_DEDUP_TABLE = 'test-bbg-meter-dedup';
process.env.IDENTITY_CACHE_TABLE = 'test-bbg-identity-cache';
process.env.PENDING_METER_TABLE = 'test-bbg-pending-meter';
process.env.PRICING_TABLE = 'test-bbg-pricing';
process.env.BUDGETS_TABLE = 'test-bbg-budgets';
const { handler } = await import('../src/meter/index.js');

// The meter caches budget lookups per principal × target for the life of
// the module, so each case meters a different principal.
const ROLE_READ = 'principal#arn:aws:iam::111122223333:role/WildcardReadRole';
const ROLE_THROTTLED = 'principal#arn:aws:iam::111122223333:role/WildcardThrottledRole';
const MODEL = 'anthropic.claude-sonnet-4-5-20250929-v1:0';
const MODEL_TARGET = `model#${MODEL}`;
const WILDCARD_TARGET = 'model#*';

const invocationLog = (requestId: string): BedrockInvocationLog => ({
  schemaType: 'ModelInvocationLog',
  timestamp: '2026-11-17T06:46:34Z',
  region: 'us-west-2',
  requestId,
  operation: 'Converse',
  modelId: MODEL,
  input: { inputTokenCount: 1_200 },
  output: { outputTokenCount: 300 },
});

/** The payload CloudWatch Logs delivers to a subscription-filter Lambda. */
const cwlEvent = (...logs: BedrockInvocationLog[]): CloudWatchLogsEvent => ({
  awslogs: {
    data: gzipSync(Buffer.from(JSON.stringify({
      messageType: 'DATA_MESSAGE',
      owner: '111122223333',
      logGroup: '/aws/bedrock/test-invocations-us-west-2',
      logStream: 'aws/bedrock/modelinvocations',
      subscriptionFilters: ['MeterSubscription'],
      logEvents: logs.map((log, i) => ({
        id: String(i),
        timestamp: Date.parse(log.timestamp!),
        message: JSON.stringify(log),
      })),
    }))).toString('base64'),
  },
});

/** What the SDK surfaces once its own retries on a throttled call are exhausted. */
const throttled = () => Object.assign(new Error('Throughput exceeds the current capacity of your table or index.'), {
  name: 'ProvisionedThroughputExceededException',
  $retryable: { throttling: true },
});

const conditionFailed = () => Object.assign(new Error('The conditional request failed'), {
  name: 'ConditionalCheckFailedException',
});

/** In-memory Budgets table keyed by `principal\u0001target`. */
let budgets: Map<string, Record<string, unknown>>;
let wildcardReadThrottled: boolean;
let principal: string;

const budgetKey = (principal: unknown, target: unknown) => `${String(principal)}\u0001${String(target)}`;

/** Operator budget: the principal is unlimited on every model. */
const unlimitedWildcardBudget = (forPrincipal: string) => {
  budgets.set(budgetKey(forPrincipal, WILDCARD_TARGET), {
    principal: forPrincipal,
    target: WILDCARD_TARGET,
    enabled: true,
    unlimited: true,
    limitUsd: 0,
    window: 'monthly',
  });
};

beforeEach(() => {
  wildcardReadThrottled = false;
  budgets = new Map();
  // Operator config: default budgets are on for principals without a budget.
  budgets.set(budgetKey(DEFAULTS_PRINCIPAL, DEFAULTS_TARGET), {
    principal: DEFAULTS_PRINCIPAL,
    target: DEFAULTS_TARGET,
    enabled: true,
    limitUsd: 5,
    window: 'daily',
    thresholds: [100],
  });

  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof TransactWriteCommand) return {};
    if (command instanceof GetCommand && command.input.TableName === process.env.IDENTITY_CACHE_TABLE) {
      return { Item: { requestId: command.input.Key?.requestId, principal } };
    }
    if (command instanceof GetCommand && command.input.TableName === process.env.BUDGETS_TABLE) {
      const key = command.input.Key ?? {};
      if (key.target === WILDCARD_TARGET && wildcardReadThrottled) throw throttled();
      return { Item: budgets.get(budgetKey(key.principal, key.target)) };
    }
    if (command instanceof PutCommand && command.input.TableName === process.env.BUDGETS_TABLE) {
      const item = command.input.Item ?? {};
      const key = budgetKey(item.principal, item.target);
      if (command.input.ConditionExpression === 'attribute_not_exists(principal)' && budgets.has(key)) {
        throw conditionFailed();
      }
      budgets.set(key, item);
      return {};
    }
    return {};
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('meter default budgets for a principal with a wildcard budget', () => {
  it('does not materialize a default deny budget when the wildcard budget is read', async () => {
    principal = ROLE_READ;
    unlimitedWildcardBudget(principal);

    await handler(cwlEvent(invocationLog('req-wildcard-read')));

    expect(budgets.get(budgetKey(principal, MODEL_TARGET))).toBeUndefined();
  });

  it('fails the invocation without materializing a default deny budget when the wildcard budget read is throttled', async () => {
    principal = ROLE_THROTTLED;
    unlimitedWildcardBudget(principal);
    wildcardReadThrottled = true;

    const outcome = await handler(cwlEvent(invocationLog('req-wildcard-throttled')))
      .then(() => 'succeeded', () => 'failed');

    // The principal's wildcard budget still exists, so no default row may be
    // written; the invocation fails so Lambda retries it.
    expect(budgets.get(budgetKey(principal, MODEL_TARGET))).toBeUndefined();
    expect(outcome).toBe('failed');
  });
});
