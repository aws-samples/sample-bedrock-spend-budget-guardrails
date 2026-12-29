/**
 * Gateway requests the historical repair books or moves, replayed later.
 *
 * 1. A request booked under a gateway alias before the meter resolved aliases
 *    is moved by the repair runner to the model that served it. Its original
 *    MeterDedup markers name the alias row, so a redrive of the request
 *    through today's meter (which resolves the alias) would find none and
 *    count the request a second time. The runner now writes the markers the
 *    meter would have written for the new row (`replayMarkerIds`).
 * 2. A token-authorized gateway (CUSTOM_JWT) logs no caller and no CloudTrail
 *    event follows, so the meter booked nothing and parked the payload for a
 *    join that never comes. It now books such a request at once under an
 *    "unknown caller" key for the account and the gateway.
 *
 * DynamoDB is an in-memory store that applies each marker's
 * `attribute_not_exists(id)` condition the way a transaction does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { GetRoleCommand, IAMClient } from '@aws-sdk/client-iam';
import { PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { handler, type BedrockInvocationLog } from '../src/meter/index.js';
import { ddb } from '../src/shared/ddb.js';
import { clearGatewayAliasCache } from '../src/shared/gateway-aliases.js';
import { correctionIdFor, replayMarkerIds, type SpendCorrection } from '../src/shared/spend-corrections.js';

vi.mock('../src/shared/ddb.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/shared/ddb.js')>(),
  ddb: { send: vi.fn() },
}));

delete process.env.AWS_PROFILE;
process.env.AWS_ACCESS_KEY_ID = 'AKIDEXAMPLE';
process.env.AWS_SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';

const ACCOUNT = '111122223333';
const ROLE = `arn:aws:iam::${ACCOUNT}:role/app-caller`;
const HAIKU = 'anthropic.claude-haiku-5-5';
const OPUS = 'anthropic.claude-opus-5-5';

/** Two gateways, as in the demo account: an IAM one and a token (JWT) one. */
const POLICIES: Record<string, unknown> = {
  gw_iam: {
    gateway: { authorizers: [{ type: 'AWS_IAM' }] },
    models: { user_models: { model_groups: [
      { type: 'alias', name: 'chatbot-claude', model: HAIKU },
      { type: 'alias', name: 'chatbot', model: OPUS },
    ] } },
  },
  gw_jwt: {
    gateway: { authorizers: [{ type: 'CUSTOM_JWT' }] },
    models: { user_models: { model_groups: [
      { type: 'alias', name: 'chatbot-claude', model: HAIKU },
      { type: 'alias', name: 'chatbot', model: OPUS },
    ] } },
  },
};
const gatewayApi = vi.fn(async (url: string | URL) => {
  const path = new URL(String(url)).pathname;
  if (path === '/gateways') {
    return Response.json({ gatewaySummaries: Object.keys(POLICIES).map((gatewayId) => ({ gatewayId, activePolicyVersion: '1' })) });
  }
  const id = path.match(/^\/gateways\/([^/]+)\/policy-versions\/1$/)?.[1];
  return id ? Response.json({ policyDocument: JSON.stringify(POLICIES[id]) }) : new Response('{}', { status: 404 });
});

// --- in-memory DynamoDB
let markers: Set<string>;
let committed: Array<{ principal: string; sk: string }>;
let parked: string[];
const store = vi.mocked(ddb.send) as unknown as ReturnType<typeof vi.fn>;
const fakeDdb = async (command: unknown) => {
  if (command instanceof TransactWriteCommand) {
    const items = command.input.TransactItems ?? [];
    const reasons = items.map((t) => (t.Put?.ConditionExpression === 'attribute_not_exists(id)' && markers.has(String(t.Put.Item?.id))
      ? { Code: 'ConditionalCheckFailed' } : { Code: 'None' }));
    if (reasons.some((r) => r.Code !== 'None')) {
      throw Object.assign(new Error('Transaction cancelled'), { name: 'TransactionCanceledException', CancellationReasons: reasons });
    }
    for (const t of items) {
      if (t.Put?.ConditionExpression === 'attribute_not_exists(id)') markers.add(String(t.Put.Item?.id));
      // Spend rows are the updates keyed (principal, period#…#target#…).
      if (t.Update && String((t.Update.Key as { sk?: unknown })?.sk).includes('#target#')) {
        committed.push(t.Update.Key as { principal: string; sk: string });
      }
    }
    return {};
  }
  // A PendingMeter park is the Put of a payload (it carries `usage`).
  if (command instanceof PutCommand && command.input.Item?.usage) {
    parked.push(String(command.input.Item?.requestId));
  }
  return {};
};

const log = (over: Partial<BedrockInvocationLog>): BedrockInvocationLog => ({
  schemaType: 'ModelInvocationLog',
  timestamp: '2026-12-22T21:19:10Z',
  accountId: ACCOUNT,
  region: 'us-west-2',
  requestId: 'req_moved_1',
  operation: 'Messages',
  modelId: 'chatbot-claude',
  input: { inputTokenCount: 12 },
  output: { outputTokenCount: 5 },
  ...over,
});
const redrive = (l: BedrockInvocationLog) => handler({
  'detail-type': 'bbg.bedrock-invocation',
  detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(l) },
});

/** The correction the repair runner applies for one request, alias row -> model row. */
const correctionFor = (principal: string, alias: string, model: string, requestId: string): SpendCorrection => {
  const body: Omit<SpendCorrection, 'id'> = {
    effectiveAt: '2026-12-22T21:19:10Z',
    changes: [{
      principal, sk: `period#2026-12#target#model#${model}`, target: `model#${model}`, period: '2026-12',
      region: 'us-west-2', spendUsd: 0.000004, costs: { inputTokens: 0.000001, outputTokens: 0.000003 },
      usage: { inputTokens: 12, outputTokens: 5 }, requestIds: [requestId], alreadyProcessed: false,
      gatewayAliases: [alias],
    }],
    ledger: [{ principal, target: `model#${model}`, spendUsd: 0.000004, effectiveAt: '2026-12-22T21:19:10Z' }],
  };
  return { ...body, id: correctionIdFor(body) };
};

beforeEach(() => {
  markers = new Set(); committed = []; parked = [];
  clearGatewayAliasCache();
  store.mockImplementation(fakeDdb);
  vi.stubGlobal('fetch', gatewayApi);
  mockClient(IAMClient).on(GetRoleCommand).resolves({ Role: { Arn: ROLE } as never });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('replay guard for requests the repair moved', () => {
  const moved = log({ identity: { arn: `arn:aws:sts::${ACCOUNT}:assumed-role/app-caller/s1` } });

  it('without the repair markers, a redrive of a moved request would count it again', async () => {
    await redrive(moved);
    expect(committed).toEqual([{ principal: `principal#${ROLE}`, sk: `period#2026-12#target#model#${HAIKU}` }]);
  });

  it('with the repair markers, a redrive of a moved request counts it once (no new spend)', async () => {
    const c = correctionFor(`principal#${ROLE}`, 'chatbot-claude', HAIKU, 'req_moved_1');
    for (const id of replayMarkerIds(c)) markers.add(id);
    const before = new Set(markers);
    await redrive(moved);
    await redrive(moved);
    expect(committed).toEqual([]);
    // The meter's own marker keys are exactly the ones the runner wrote.
    expect([...markers].filter((id) => id.includes('req_moved_1'))).toEqual([...before]);
  });
});

describe('gateway request with no caller', () => {
  const callerless = log({ requestId: 'req_jwt_1', modelId: 'chatbot' });

  it('is booked at once under an unknown-caller key for the token gateway, at its real model', async () => {
    await redrive(callerless);
    expect(committed).toEqual([{
      principal: `principal#unattributed#${ACCOUNT}#gateway/gw_jwt`,
      sk: `period#2026-12#target#model#${OPUS}`,
    }]);
    expect(parked).toEqual([]);
  });

  it('is counted once when redriven after the repair booked it from PendingMeter', async () => {
    const c = correctionFor(`principal#unattributed#${ACCOUNT}#gateway/gw_jwt`, 'chatbot', OPUS, 'req_jwt_1');
    for (const id of replayMarkerIds(c)) markers.add(id);
    await redrive(callerless);
    expect(committed).toEqual([]);
  });

  it('keeps an alias no gateway defines, under an unknown gateway, instead of parking it', async () => {
    await redrive(log({ requestId: 'req_jwt_2', modelId: 'old-alias' }));
    expect(committed).toEqual([{
      principal: `principal#unattributed#${ACCOUNT}#gateway/unknown`,
      sk: 'period#2026-12#target#model#old-alias',
    }]);
    expect(parked).toEqual([]);
  });

  it('still parks a request that names a model and no caller, for the CloudTrail join', async () => {
    await redrive(log({ requestId: 'req_direct_1', modelId: HAIKU }));
    expect(committed).toEqual([]);
    expect(parked).toEqual(['req_direct_1']);
  });
});
