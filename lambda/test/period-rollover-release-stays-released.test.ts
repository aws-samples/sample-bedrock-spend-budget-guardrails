import {
  AttachUserPolicyCommand,
  CreatePolicyCommand,
  DeletePolicyCommand,
  DetachUserPolicyCommand,
  GetPolicyCommand,
  IAMClient,
  ListEntitiesForPolicyCommand,
  ListPolicyVersionsCommand,
} from '@aws-sdk/client-iam';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBRecord, DynamoDBStreamEvent } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { denyPolicyName } from '../src/shared/policies.js';

// The enforcement Lambda consumes the RunningSpend stream (NEW_AND_OLD_IMAGES,
// no event filter), and period-rollover writes to the same table when it
// clears `enforcementPolicyArn`, so its stamp clear is delivered to
// enforcement as a MODIFY record. These tests keep an in-memory RunningSpend
// table and IAM account, turn every RunningSpend write into the stream record
// DynamoDB emits, and feed those records to the enforcement handler in order.

process.env.BUDGETS_TABLE = 'test-budgets';
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
process.env.AWS_ACCOUNT_ID = '123456789012';

const ACCOUNT = '123456789012';
const PRINCIPAL = `principal#arn:aws:iam::${ACCOUNT}:user/alice`;
const TARGET = 'model#anthropic.claude-opus-4-7-v1';
const CLOSED_PERIOD = '2026-05';
const SK = `period#${CLOSED_PERIOD}#target#${TARGET}`;

const ddbMock = mockClient(DynamoDBDocumentClient);
const iamMock = mockClient(IAMClient);

type Row = Record<string, unknown>;

// ---- In-memory RunningSpend table with a stream --------------------------
const runningSpend = new Map<string, Row>();
const stream: DynamoDBRecord[] = [];
const keyOf = (principal: unknown, sk: unknown) => `${String(principal)}|${String(sk)}`;

const conditionFailed = () =>
  Object.assign(new Error('The conditional request failed'), {
    name: 'ConditionalCheckFailedException',
  });

const writeRow = (before: Row | undefined, after: Row) => {
  runningSpend.set(keyOf(after.principal, after.sk), after);
  stream.push({
    eventName: before ? 'MODIFY' : 'INSERT',
    dynamodb: {
      Keys: marshall({ principal: after.principal, sk: after.sk }) as never,
      NewImage: marshall(after, { removeUndefinedValues: true }) as never,
      ...(before ? { OldImage: marshall(before, { removeUndefinedValues: true }) as never } : {}),
    },
  });
};

// What the meter's `ADD spendUsd :spend` upsert does to the row.
const meterAdd = (spendUsd: number) => {
  const before = runningSpend.get(keyOf(PRINCIPAL, SK));
  const after: Row = {
    ...(before ?? { principal: PRINCIPAL, sk: SK }),
    spendUsd: ((before?.spendUsd as number | undefined) ?? 0) + spendUsd,
    period: CLOSED_PERIOD,
    target: TARGET,
  };
  writeRow(before, after);
};

const applyRunningSpendUpdate = (input: {
  Key: { principal: string; sk: string };
  UpdateExpression: string;
  ConditionExpression?: string;
  ExpressionAttributeValues?: Record<string, unknown>;
}) => {
  const before = runningSpend.get(keyOf(input.Key.principal, input.Key.sk));
  const values = input.ExpressionAttributeValues ?? {};
  if (input.UpdateExpression.startsWith('SET enforcementPolicyArn = :a')) {
    // enforcement stamp: attribute_not_exists(enforcementPolicyArn)
    if (before?.enforcementPolicyArn !== undefined) throw conditionFailed();
    writeRow(before, {
      ...(before ?? input.Key),
      enforcementPolicyArn: values[':a'],
      enforcementReason: values[':r'],
      ...(values[':m'] !== undefined ? { enforcementMetric: values[':m'] } : {}),
    });
    return {};
  }
  if (input.UpdateExpression.startsWith('REMOVE enforcementPolicyArn')) {
    // rollover release latch: enforcementPolicyArn = :arn
    if (!before || before.enforcementPolicyArn !== values[':arn']) throw conditionFailed();
    const after: Row = { ...before };
    delete after.enforcementPolicyArn;
    delete after.enforcementReason;
    delete after.enforcementMetric;
    writeRow(before, after);
    return {};
  }
  throw new Error(`unexpected RunningSpend update: ${input.UpdateExpression}`);
};

// ---- In-memory IAM account ------------------------------------------------
const policies = new Set<string>(); // policy ARNs that exist
const userAttachments = new Map<string, Set<string>>(); // user -> attached policy ARNs

const iamError = (name: string) => Object.assign(new Error(name), { name });
const attachedTo = (user: string) => [...(userAttachments.get(user) ?? [])];

const installFakes = () => {
  ddbMock.on(GetCommand).callsFake(async (input: { TableName: string; Key: Row }) => {
    if (
      input.TableName === 'test-budgets' &&
      input.Key.principal === PRINCIPAL &&
      input.Key.target === TARGET
    ) {
      return {
        Item: {
          principal: PRINCIPAL,
          target: TARGET,
          limitUsd: 10,
          action: 'deny',
          enabled: true,
        },
      };
    }
    return {};
  });
  ddbMock.on(QueryCommand).callsFake(
    async (input: { TableName: string; IndexName?: string; ExpressionAttributeValues: Row }) => {
      if (input.TableName === 'test-running-spend' && input.IndexName === 'byPeriod') {
        const p = input.ExpressionAttributeValues[':p'];
        return { Items: [...runningSpend.values()].filter((r) => r.period === p).map((r) => ({ ...r })) };
      }
      if (input.TableName === 'test-running-spend' && !input.IndexName) {
        // Admin release: `principal = :p`, filter `target = :t AND attribute_exists(enforcementPolicyArn)`.
        const v = input.ExpressionAttributeValues;
        const items = [...runningSpend.values()]
          .filter((r) => r.principal === v[':p'] && r.target === v[':t'] && r.enforcementPolicyArn)
          .sort((a, b) => String(a.sk).localeCompare(String(b.sk)));
        if ((input as { ScanIndexForward?: boolean }).ScanIndexForward === false) items.reverse();
        return { Items: items.map((r) => ({ ...r })) };
      }
      return { Items: [] };
    },
  );
  ddbMock.on(UpdateCommand).callsFake(async (input: Parameters<typeof applyRunningSpendUpdate>[0] & { TableName: string }) => {
    if (input.TableName !== 'test-running-spend') throw new Error(`unexpected table ${input.TableName}`);
    return applyRunningSpendUpdate(input);
  });

  iamMock.on(CreatePolicyCommand).callsFake(async (input: { PolicyName: string }) => {
    const arn = `arn:aws:iam::${ACCOUNT}:policy/${input.PolicyName}`;
    if (policies.has(arn)) throw iamError('EntityAlreadyExistsException');
    policies.add(arn);
    return { Policy: { Arn: arn, PolicyName: input.PolicyName } };
  });
  iamMock.on(GetPolicyCommand).callsFake(async (input: { PolicyArn: string }) => {
    if (!policies.has(input.PolicyArn)) throw iamError('NoSuchEntityException');
    return { Policy: { Arn: input.PolicyArn } };
  });
  iamMock.on(AttachUserPolicyCommand).callsFake(async (input: { UserName: string; PolicyArn: string }) => {
    if (!policies.has(input.PolicyArn)) throw iamError('NoSuchEntityException');
    const set = userAttachments.get(input.UserName) ?? new Set<string>();
    set.add(input.PolicyArn);
    userAttachments.set(input.UserName, set);
    return {};
  });
  iamMock.on(ListEntitiesForPolicyCommand).callsFake(async (input: { PolicyArn: string }) => ({
    PolicyUsers: [...userAttachments.entries()]
      .filter(([, arns]) => arns.has(input.PolicyArn))
      .map(([UserName]) => ({ UserName })),
    PolicyRoles: [],
  }));
  iamMock.on(DetachUserPolicyCommand).callsFake(async (input: { UserName: string; PolicyArn: string }) => {
    userAttachments.get(input.UserName)?.delete(input.PolicyArn);
    return {};
  });
  iamMock.on(ListPolicyVersionsCommand).resolves({ Versions: [] });
  iamMock.on(DeletePolicyCommand).callsFake(async (input: { PolicyArn: string }) => {
    if ([...userAttachments.values()].some((arns) => arns.has(input.PolicyArn))) {
      throw iamError('DeleteConflictException');
    }
    if (!policies.delete(input.PolicyArn)) throw iamError('NoSuchEntityException');
    return {};
  });
};

// Deliver pending RunningSpend stream records to the enforcement Lambda, one
// batch at a time, until the stream is drained (bounded so a feedback loop
// cannot spin forever).
const drainStreamInto = async (
  enforcement: (e: DynamoDBStreamEvent) => Promise<unknown>,
): Promise<void> => {
  for (let round = 0; round < 10 && stream.length > 0; round++) {
    const batch = stream.splice(0, stream.length);
    await enforcement({ Records: batch });
  }
  expect(stream).toHaveLength(0);
};

const loadHandlers = async () => {
  const { metrics } = await import('../src/shared/powertools.js');
  vi.spyOn(metrics, 'publishStoredMetrics').mockImplementation(() => metrics);
  const enforcement = (await import('../src/enforcement/index.js')).handler;
  const rollover = (await import('../src/period-rollover/index.js')).handler;
  return { enforcement, rollover };
};

beforeEach(() => {
  ddbMock.reset();
  iamMock.reset();
  runningSpend.clear();
  stream.length = 0;
  policies.clear();
  userAttachments.clear();
  installFakes();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('scheduled period rollover releases a deny for good', () => {
  it('keeps the principal unblocked after the rollover stamp-clear is delivered on the RunningSpend stream', async () => {
    const { enforcement, rollover } = await loadHandlers();
    const closedPolicyArn = `arn:aws:iam::${ACCOUNT}:policy/${denyPolicyName(PRINCIPAL, TARGET, CLOSED_PERIOD)}`;

    // Mid-May: alice's spend crosses the $10 block threshold; the meter's
    // write reaches enforcement on the stream and the deny is attached.
    vi.setSystemTime(new Date('2026-05-20T12:00:00Z'));
    meterAdd(12.5);
    await drainStreamInto(enforcement);
    expect(attachedTo('alice')).toEqual([closedPolicyArn]);
    expect(runningSpend.get(keyOf(PRINCIPAL, SK))?.enforcementPolicyArn).toBe(closedPolicyArn);

    // June 1st 00:00 UTC: the monthly schedule invokes rollover with no
    // payload, so it targets the previous period (2026-05) and releases.
    vi.setSystemTime(new Date('2026-06-01T00:00:05Z'));
    expect(await rollover({})).toEqual({ rolledOver: 1 });
    expect(attachedTo('alice')).toEqual([]);
    expect(policies.has(closedPolicyArn)).toBe(false);

    // The stamp clear is a MODIFY on RunningSpend; the stream delivers it to
    // enforcement a few seconds later.
    vi.setSystemTime(new Date('2026-06-01T00:00:10Z'));
    await drainStreamInto(enforcement);

    // The closed period's deny must stay released: alice is not blocked in
    // June, the May policy is gone and the May row is no longer stamped.
    expect(attachedTo('alice')).toEqual([]);
    expect(policies.has(closedPolicyArn)).toBe(false);
    expect(runningSpend.get(keyOf(PRINCIPAL, SK))?.enforcementPolicyArn).toBeUndefined();
  });
});

describe('admin release (POST /admin/budget/release) in the current period', () => {
  // The fixture row is for 2026-05, so May is the current period here.
  const policyArn = `arn:aws:iam::${ACCOUNT}:policy/${denyPolicyName(PRINCIPAL, TARGET, CLOSED_PERIOD)}`;

  const release = async () => {
    const { handler } = await import('../src/api/budgets/index.js');
    const res = (await handler({
      routeKey: 'POST /admin/budget/release',
      requestContext: {
        authorizer: { jwt: { claims: { 'bbg:scope': '["*"]', 'cognito:groups': ['BBG-Admin-Wildcard'] } } },
      },
      queryStringParameters: { principal: PRINCIPAL, target: TARGET },
      isBase64Encoded: false,
    } as never)) as { statusCode: number; body: string };
    return { statusCode: res.statusCode, body: JSON.parse(res.body) };
  };

  const denyThenRelease = async () => {
    const { enforcement } = await loadHandlers();
    vi.setSystemTime(new Date('2026-05-20T12:00:00Z'));
    meterAdd(12.5);
    await drainStreamInto(enforcement);
    expect(attachedTo('alice')).toEqual([policyArn]);

    expect(await release()).toMatchObject({ statusCode: 200, body: { released: true, policyArn } });
    expect(attachedTo('alice')).toEqual([]);

    // The release's stamp clear reaches enforcement on the stream.
    vi.setSystemTime(new Date('2026-05-20T12:00:05Z'));
    await drainStreamInto(enforcement);
    return enforcement;
  };

  it('keeps the principal unblocked after the release stamp-clear is delivered on the stream', async () => {
    await denyThenRelease();

    expect(attachedTo('alice')).toEqual([]);
    expect(policies.has(policyArn)).toBe(false);
    expect(runningSpend.get(keyOf(PRINCIPAL, SK))?.enforcementPolicyArn).toBeUndefined();
  });

  it('stays released when notify saves a warn threshold after the release (no new spend)', async () => {
    const enforcement = await denyThenRelease();

    // notify's `SET lastNotifiedThreshold` lands late (e.g. it was throttled
    // on the crossing record and saves on the release record instead).
    const before = runningSpend.get(keyOf(PRINCIPAL, SK))!;
    writeRow(before, { ...before, lastNotifiedThreshold: 80 });
    await drainStreamInto(enforcement);

    expect(attachedTo('alice')).toEqual([]);
    expect(runningSpend.get(keyOf(PRINCIPAL, SK))?.enforcementPolicyArn).toBeUndefined();
  });

  it('re-applies the deny when spend climbs again after the release', async () => {
    const enforcement = await denyThenRelease();

    meterAdd(0.25);
    await drainStreamInto(enforcement);

    expect(attachedTo('alice')).toEqual([policyArn]);
    expect(runningSpend.get(keyOf(PRINCIPAL, SK))?.enforcementPolicyArn).toBe(policyArn);
  });
});
