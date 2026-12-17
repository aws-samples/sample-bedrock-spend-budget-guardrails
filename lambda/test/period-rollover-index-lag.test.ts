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

// period-rollover finds the rows to release through the `byPeriod` GSI on
// RunningSpend. DynamoDB GSIs are eventually consistent (a Query on a GSI
// cannot be strongly consistent), so a write to the base table shows up in
// the index some time after it lands. These tests keep an in-memory
// RunningSpend table, a `byPeriod` index that is only refreshed when the test
// says the index has caught up, and an in-memory IAM account, then run the
// enforcement Lambda (fed from the table's stream) and the scheduled rollover
// against them.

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

// ---- In-memory RunningSpend table, stream and lagging byPeriod index ------
const runningSpend = new Map<string, Row>();
const byPeriodIndex = new Map<string, Row>();
const stream: DynamoDBRecord[] = [];
const keyOf = (principal: unknown, sk: unknown) => `${String(principal)}|${String(sk)}`;

// The GSI has replicated every base-table write made so far.
const indexCatchesUp = () => {
  byPeriodIndex.clear();
  for (const [k, row] of runningSpend) byPeriodIndex.set(k, { ...row });
};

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
    // rollover / unstamp latch: enforcementPolicyArn = :arn (or :a)
    const arn = values[':arn'] ?? values[':a'];
    if (!before || before.enforcementPolicyArn !== arn) throw conditionFailed();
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
  ddbMock.on(GetCommand).callsFake(async (input: { TableName: string; Key: Row; ConsistentRead?: boolean }) => {
    if (input.TableName === 'test-running-spend') {
      // Only a strongly consistent read is guaranteed to see the latest write;
      // an eventually consistent one may return the same stale copy as the index.
      const k = keyOf(input.Key.principal, input.Key.sk);
      const row = input.ConsistentRead ? runningSpend.get(k) : byPeriodIndex.get(k);
      return row ? { Item: { ...row } } : {};
    }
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
        // Served from the index, which may not have the latest base-table writes yet.
        const p = input.ExpressionAttributeValues[':p'];
        return {
          Items: [...byPeriodIndex.values()].filter((r) => r.period === p).map((r) => ({ ...r })),
        };
      }
      return { Items: [] };
    },
  );
  ddbMock.on(UpdateCommand).callsFake(
    async (input: Parameters<typeof applyRunningSpendUpdate>[0] & { TableName: string }) => {
      if (input.TableName !== 'test-running-spend') throw new Error(`unexpected table ${input.TableName}`);
      return applyRunningSpendUpdate(input);
    },
  );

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

const emittedMetrics: string[] = [];

const loadHandlers = async () => {
  const { metrics } = await import('../src/shared/powertools.js');
  vi.spyOn(metrics, 'publishStoredMetrics').mockImplementation(() => metrics);
  const addMetric = metrics.addMetric.bind(metrics);
  vi.spyOn(metrics, 'addMetric').mockImplementation((name, unit, value) => {
    emittedMetrics.push(name);
    return addMetric(name, unit, value);
  });
  const enforcement = (await import('../src/enforcement/index.js')).handler;
  const rollover = (await import('../src/period-rollover/index.js')).handler;
  return { enforcement, rollover };
};

beforeEach(() => {
  ddbMock.reset();
  iamMock.reset();
  runningSpend.clear();
  byPeriodIndex.clear();
  stream.length = 0;
  policies.clear();
  userAttachments.clear();
  emittedMetrics.length = 0;
  installFakes();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('scheduled period rollover when the byPeriod index lags the stamp', () => {
  it('releases a deny stamped and attached just before the boundary that the index has not replicated yet', async () => {
    const { enforcement, rollover } = await loadHandlers();
    const mayPolicyArn = `arn:aws:iam::${ACCOUNT}:policy/${denyPolicyName(PRINCIPAL, TARGET, CLOSED_PERIOD)}`;

    // Earlier in May alice spent a little; the index has long since caught up.
    vi.setSystemTime(new Date('2026-05-31T23:00:00Z'));
    meterAdd(4);
    await drainStreamInto(enforcement);
    indexCatchesUp();
    expect(attachedTo('alice')).toEqual([]);

    // A fraction of a second before midnight her spend crosses the $10 block
    // threshold. Enforcement ensures the May policy, stamps the row and
    // attaches the deny, all while May is still the current period.
    vi.setSystemTime(new Date('2026-05-31T23:59:59.700Z'));
    meterAdd(8.5);
    await drainStreamInto(enforcement);
    expect(attachedTo('alice')).toEqual([mayPolicyArn]);
    expect(runningSpend.get(keyOf(PRINCIPAL, SK))?.enforcementPolicyArn).toBe(mayPolicyArn);

    // June 1st 00:00 UTC: the monthly schedule (flexibleTimeWindow OFF) runs
    // rollover for 2026-05. The byPeriod index has not yet replicated the
    // stamp written a few hundred milliseconds earlier.
    vi.setSystemTime(new Date('2026-06-01T00:00:00.300Z'));
    const metricsBeforeRollover = emittedMetrics.length;
    const result = await rollover({});
    const rolloverMetrics = emittedMetrics.slice(metricsBeforeRollover);

    // The index catches up a moment later, and the rest of June passes.
    indexCatchesUp();
    vi.setSystemTime(new Date('2026-06-15T12:00:00Z'));
    await drainStreamInto(enforcement);

    // May's deny must not keep blocking alice in June: the policy is
    // detached and deleted and the May row no longer reports as enforced.
    expect(
      {
        attachedToAlice: attachedTo('alice'),
        mayPolicyExists: policies.has(mayPolicyArn),
        mayRowStamp: runningSpend.get(keyOf(PRINCIPAL, SK))?.enforcementPolicyArn,
      },
      `rollover returned ${JSON.stringify(result)} and emitted metrics ${JSON.stringify(rolloverMetrics)}`,
    ).toEqual({
      attachedToAlice: [],
      mayPolicyExists: false,
      mayRowStamp: undefined,
    });
  });
});
