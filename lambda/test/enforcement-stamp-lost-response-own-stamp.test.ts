import {
  AttachUserPolicyCommand,
  CreatePolicyCommand,
  DeletePolicyCommand,
  GetPolicyCommand,
  IAMClient,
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

// Test for the stale-stamp discard vs a lost stamp response.
//
// Same premise as enforcement-stamp-write-lost-response.test.ts: the stamp
// write lands, but the SDK's retry of it hits the condition the first attempt
// satisfied, so the caller sees ConditionalCheckFailed. Here the confirming
// read SUCCEEDS. The row then names this invocation's own policy, which
// this invocation also created (policy.created). A discard that assumes a
// refused stamp predates CreatePolicy and deletes the policy. Expected: the
// deny is attached (the stamp is ours).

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
const runningSpend = new Map<string, Row>();
const stream: DynamoDBRecord[] = [];
const keyOf = (p: unknown, s: unknown) => `${String(p)}|${String(s)}`;
const conditionFailed = () =>
  Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });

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
let tick = 0;
const meterAdd = (usd: number) => {
  const before = spendRow();
  writeRow(before, {
    ...(before ?? { principal: PRINCIPAL, sk: SK }),
    spendUsd: ((before?.spendUsd as number | undefined) ?? 0) + usd,
    period: PERIOD,
    target: TARGET,
    lastUpdated: `2026-05-20T12:00:${String(tick++).padStart(2, '0')}Z`,
  });
};

let stampResponseLost = false;
const policies = new Set<string>();
const userAttachments = new Map<string, Set<string>>();
const iamError = (name: string) => Object.assign(new Error(name), { name });
const attachedTo = (user: string) => [...(userAttachments.get(user) ?? [])];
const captured: string[] = [];

const installFakes = () => {
  ddbMock.on(GetCommand).callsFake(async (input: { TableName: string; Key: Row }) => {
    if (input.TableName === 'test-running-spend') {
      const row = runningSpend.get(keyOf(input.Key.principal, input.Key.sk));
      return row ? { Item: { ...row } } : {};
    }
    if (input.TableName === 'test-budgets' && input.Key.target === TARGET) {
      return { Item: { principal: PRINCIPAL, target: TARGET, limitUsd: 10, action: 'deny', enabled: true } };
    }
    return {};
  });
  ddbMock.on(QueryCommand).resolves({ Items: [] });
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(UpdateCommand).callsFake(async (input: {
    Key: { principal: string; sk: string };
    UpdateExpression: string;
    ExpressionAttributeValues?: Record<string, unknown>;
  }) => {
    const values = input.ExpressionAttributeValues ?? {};
    const before = runningSpend.get(keyOf(input.Key.principal, input.Key.sk));
    if (input.UpdateExpression.startsWith('SET enforcementPolicyArn = :a')) {
      if (before?.enforcementPolicyArn !== undefined) throw conditionFailed();
      writeRow(before, {
        ...(before ?? input.Key),
        enforcementPolicyArn: values[':a'],
        enforcementReason: values[':r'],
        ...(values[':sid'] !== undefined ? { enforcementStampId: values[':sid'] } : {}),
      });
      if (stampResponseLost) {
        stampResponseLost = false;
        throw conditionFailed();
      }
      return {};
    }
    if (input.UpdateExpression.startsWith('REMOVE enforcementPolicyArn')) {
      const expected = values[':arn'] ?? values[':a'];
      if (!before || before.enforcementPolicyArn !== expected) throw conditionFailed();
      const after: Row = { ...before };
      delete after.enforcementPolicyArn;
      delete after.enforcementReason;
      delete after.enforcementMetric;
      writeRow(before, after);
      return {};
    }
    throw new Error(`unexpected update ${input.UpdateExpression}`);
  });
  iamMock.on(CreatePolicyCommand).callsFake(async (input: { PolicyName: string }) => {
    const arn = `arn:aws:iam::${ACCOUNT}:policy/${input.PolicyName}`;
    if (policies.has(arn)) throw iamError('EntityAlreadyExistsException');
    policies.add(arn);
    return { Policy: { Arn: arn } };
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
  iamMock.on(DeletePolicyCommand).callsFake(async (input: { PolicyArn: string }) => {
    if ([...userAttachments.values()].some((a) => a.has(input.PolicyArn))) throw iamError('DeleteConflictException');
    if (!policies.delete(input.PolicyArn)) throw iamError('NoSuchEntityException');
    return {};
  });
};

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
  captured.length = 0;
  tick = 0;
  installFakes();
  vi.useFakeTimers({ now: new Date('2026-05-20T12:00:00Z'), toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('stamp write lands, response lost, read-back succeeds', () => {
  it('attaches the deny this invocation created and stamped', async () => {
    const enforcement = await loadEnforcement();
    meterAdd(12.5);
    stampResponseLost = true;
    await enforcement({ Records: stream.splice(0, stream.length) });

    const after1 = {
      stamp: spendRow()?.enforcementPolicyArn,
      policyExists: policies.has(POLICY_ARN),
      attached: attachedTo('alice'),
    };

    // Alice keeps spending: the row's next metered update.
    meterAdd(1);
    await enforcement({ Records: stream.splice(0, stream.length) });

    expect({
      after1,
      after2: { policyExists: policies.has(POLICY_ARN), attached: attachedTo('alice') },
      stuck: captured.filter((m) => m === 'EnforcementAttachStuck').length,
    }).toEqual({
      after1: { stamp: POLICY_ARN, policyExists: true, attached: [POLICY_ARN] },
      after2: { policyExists: true, attached: [POLICY_ARN] },
      stuck: 0,
    });
  }, 20_000);
});
