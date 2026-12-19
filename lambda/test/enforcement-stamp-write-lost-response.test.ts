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
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBRecord } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { denyPolicyName } from '../src/shared/policies.js';

// The enforcement handler catches every per-record error, so the stream
// mapping does not redeliver a record whose stamp write or stamp read failed,
// and a later record whose image carries the stamp returns before the attach.
// A conditional stamp write can land while the caller sees it refused (the SDK
// retries a write whose response was lost, and the retry hits the condition
// the first attempt just satisfied). If the strongly consistent read that
// follows is throttled too, the row may be stamped with no deny attached, and
// the EnforcementAttachStuck alarm must report it.
//
// These tests keep an in-memory RunningSpend table (with its stream) and IAM
// account, and drive the real enforcement handler.

process.env.BUDGETS_TABLE = 'test-budgets';
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
process.env.AWS_ACCOUNT_ID = '123456789012';

const ACCOUNT = '123456789012';
const PRINCIPAL = `principal#arn:aws:iam::${ACCOUNT}:user/alice`;
const TARGET = 'model#anthropic.claude-opus-4-7-v1';
const PERIOD = '2026-05';
const SK = `period#${PERIOD}#target#${TARGET}`;
const POLICY_ARN = `arn:aws:iam::${ACCOUNT}:policy/${denyPolicyName(PRINCIPAL, TARGET, PERIOD)}`;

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

const spendRow = () => runningSpend.get(keyOf(PRINCIPAL, SK));

// What the meter's `ADD spendUsd :spend` upsert does to the row.
const meterAdd = (spendUsd: number) => {
  const before = spendRow();
  const after: Row = {
    ...(before ?? { principal: PRINCIPAL, sk: SK }),
    spendUsd: ((before?.spendUsd as number | undefined) ?? 0) + spendUsd,
    period: PERIOD,
    target: TARGET,
  };
  writeRow(before, after);
};

// One-shot faults: the next stamp write lands but its caller sees it refused;
// the next strongly consistent RunningSpend read is throttled.
let stampResponseLost = false;
let stampReadThrottled = false;

const throttled = () =>
  Object.assign(new Error('Throughput exceeds the current capacity'), {
    name: 'ProvisionedThroughputExceededException',
  });

const applyRunningSpendUpdate = (input: {
  Key: { principal: string; sk: string };
  UpdateExpression: string;
  ExpressionAttributeValues?: Record<string, unknown>;
}) => {
  const values = input.ExpressionAttributeValues ?? {};
  if (input.UpdateExpression.startsWith('SET enforcementPolicyArn = :a')) {
    const before = runningSpend.get(keyOf(input.Key.principal, input.Key.sk));
    // enforcement stamp: attribute_not_exists(enforcementPolicyArn)
    if (before?.enforcementPolicyArn !== undefined) throw conditionFailed();
    writeRow(before, {
      ...(before ?? input.Key),
      enforcementPolicyArn: values[':a'],
      enforcementReason: values[':r'],
      ...(values[':m'] !== undefined ? { enforcementMetric: values[':m'] } : {}),
    });
    if (stampResponseLost) {
      stampResponseLost = false;
      throw conditionFailed();
    }
    return {};
  }
  if (input.UpdateExpression.startsWith('REMOVE enforcementPolicyArn')) {
    const before = runningSpend.get(keyOf(input.Key.principal, input.Key.sk));
    // release / rollover latch: enforcementPolicyArn = :arn (enforcement's own
    // unstamp uses :a)
    const expected = values[':arn'] ?? values[':a'];
    if (!before || before.enforcementPolicyArn !== expected) throw conditionFailed();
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
    if (input.TableName === 'test-running-spend') {
      if (stampReadThrottled && (input as { ConsistentRead?: boolean }).ConsistentRead) {
        stampReadThrottled = false;
        throw throttled();
      }
      const row = runningSpend.get(keyOf(input.Key.principal, input.Key.sk));
      return row ? { Item: { ...row } } : {};
    }
    if (
      input.TableName === 'test-budgets' &&
      input.Key.principal === PRINCIPAL &&
      input.Key.target === TARGET
    ) {
      return {
        Item: { principal: PRINCIPAL, target: TARGET, limitUsd: 10, action: 'deny', enabled: true },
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
        const items = [...runningSpend.values()].filter(
          (r) => r.principal === v[':p'] && r.target === v[':t'] && r.enforcementPolicyArn,
        );
        return { Items: items.map((r) => ({ ...r })) };
      }
      return { Items: [] };
    },
  );
  ddbMock.on(UpdateCommand).callsFake(async (input: Parameters<typeof applyRunningSpendUpdate>[0] & { TableName: string }) => {
    if (input.TableName !== 'test-running-spend') throw new Error(`unexpected table ${input.TableName}`);
    return applyRunningSpendUpdate(input);
  });
  ddbMock.on(PutCommand).resolves({});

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
  iamMock.on(AttachUserPolicyCommand).callsFake((input: { UserName: string; PolicyArn: string }) => {
    if (!policies.has(input.PolicyArn)) return Promise.reject(iamError('NoSuchEntityException'));
    const set = userAttachments.get(input.UserName) ?? new Set<string>();
    set.add(input.PolicyArn);
    userAttachments.set(input.UserName, set);
    return Promise.resolve({});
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

const captured: string[] = [];

const loadEnforcement = async () => {
  const { metrics } = await import('../src/shared/powertools.js');
  vi.spyOn(metrics, 'publishStoredMetrics').mockImplementation(() => metrics);
  const addMetric = metrics.addMetric.bind(metrics);
  vi.spyOn(metrics, 'addMetric').mockImplementation((name, unit, value) => {
    captured.push(name);
    return addMetric(name, unit, value);
  });
  return (await import('../src/enforcement/index.js')).handler;
};

beforeEach(() => {
  ddbMock.reset();
  iamMock.reset();
  runningSpend.clear();
  stream.length = 0;
  policies.clear();
  userAttachments.clear();
  stampResponseLost = false;
  stampReadThrottled = false;
  captured.length = 0;
  installFakes();
  vi.useFakeTimers({ now: new Date('2026-05-20T12:00:00Z'), toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('enforcement when the stamp write lands but is reported refused and the stamp read fails', () => {
  it('emits EnforcementAttachStuck and EnforcementErrors for the stamped, unattached row', async () => {
    const enforcement = await loadEnforcement();

    // Alice's spend crosses the $10 limit. The deny policy is created and the
    // stamp write lands, but the handler sees it refused and its confirming
    // read of the row is throttled.
    meterAdd(12.5);
    stampResponseLost = true;
    stampReadThrottled = true;
    await enforcement({ Records: stream.splice(0, stream.length) });

    expect(spendRow()?.enforcementPolicyArn).toBe(POLICY_ARN);
    expect(policies.has(POLICY_ARN)).toBe(true);
    expect(attachedTo('alice')).toEqual([]);
    expect(captured).toContain('EnforcementAttachStuck');
    expect(captured).toContain('EnforcementErrors');
  });
});
