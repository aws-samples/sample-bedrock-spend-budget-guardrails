import {
  AttachUserPolicyCommand,
  CreatePolicyCommand,
  GetPolicyCommand,
  IAMClient,
} from '@aws-sdk/client-iam';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBRecord } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { denyPolicyName } from '../src/shared/policies.js';

// Measurement of the stamped-deny re-attach: what one batch of 25 metered updates
// on a stamped, still-breached row costs the enforcement Lambda now.
// (a) the stamped deny exists and is attached (in-flight requests after the
//     deny): IAM calls and consistent reads per record.
// (b) the stamp names a policy that no longer exists (a release that deleted
//     it but did not clear the stamp; the lost stamp-response case):
//     wall time of the batch, from the attach retry sleeps alone (mock IAM
//     answers instantly). The function timeout is 30 s, batch size 25.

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

let row: Record<string, unknown>;
const policies = new Set<string>();
let attachCalls = 0;
let consistentGets = 0;

const records = (n: number): DynamoDBRecord[] => {
  const out: DynamoDBRecord[] = [];
  for (let i = 0; i < n; i++) {
    const before = { ...row };
    row = { ...row, spendUsd: (row.spendUsd as number) + 0.1, lastUpdated: `2026-05-20T12:00:${String(i).padStart(2, '0')}Z` };
    out.push({
      eventName: 'MODIFY',
      dynamodb: {
        OldImage: marshall(before, { removeUndefinedValues: true }) as never,
        NewImage: marshall(row, { removeUndefinedValues: true }) as never,
      },
    });
  }
  return out;
};

beforeEach(() => {
  ddbMock.reset();
  iamMock.reset();
  policies.clear();
  attachCalls = 0;
  consistentGets = 0;
  row = {
    principal: PRINCIPAL, sk: SK, period: PERIOD, target: TARGET, spendUsd: 12,
    lastUpdated: '2026-05-20T11:59:00Z', enforcementPolicyArn: POLICY_ARN, enforcementReason: 'usd',
  };
  ddbMock.on(GetCommand).callsFake(async (i: { TableName: string; Key: Record<string, string>; ConsistentRead?: boolean }) => {
    if (i.TableName === 'test-running-spend') {
      if (i.ConsistentRead) consistentGets++;
      return { Item: { ...row } };
    }
    if (i.TableName === 'test-budgets' && i.Key.target === TARGET) {
      return { Item: { principal: PRINCIPAL, target: TARGET, limitUsd: 10, action: 'deny', enabled: true } };
    }
    return {};
  });
  ddbMock.on(QueryCommand).resolves({ Items: [] });
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(UpdateCommand).resolves({});
  iamMock.on(CreatePolicyCommand).rejects(Object.assign(new Error('exists'), { name: 'EntityAlreadyExistsException' }));
  iamMock.on(GetPolicyCommand).resolves({ Policy: { Arn: POLICY_ARN } });
  iamMock.on(AttachUserPolicyCommand).callsFake(async (i: { PolicyArn: string }) => {
    attachCalls++;
    if (!policies.has(i.PolicyArn)) throw Object.assign(new Error('NoSuchEntity'), { name: 'NoSuchEntityException' });
    return {};
  });
  vi.useFakeTimers({ now: new Date('2026-05-20T12:00:00Z'), toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const load = async () => {
  const { metrics } = await import('../src/shared/powertools.js');
  vi.spyOn(metrics, 'publishStoredMetrics').mockImplementation(() => metrics);
  return (await import('../src/enforcement/index.js')).handler;
};

describe('re-attach of a stamped deny: cost per batch of 25 metered updates of one row', () => {
  it('deny attached: one IAM attach and one consistent read per batch, not per record', async () => {
    const enforcement = await load();
    policies.add(POLICY_ARN);
    await enforcement({ Records: records(25) });
    expect({ attachCalls, consistentGets }).toEqual({ attachCalls: 1, consistentGets: 1 });
  });

  it('stamped policy gone: one attach attempt, no retries, well inside the 30 s timeout', async () => {
    const enforcement = await load();
    const t0 = performance.now();
    await enforcement({ Records: records(25) });
    const ms = Math.round(performance.now() - t0);
    expect(attachCalls).toBe(1);
    expect(ms).toBeLessThan(5_000);
  }, 60_000);
});
