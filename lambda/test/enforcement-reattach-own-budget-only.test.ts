import { AttachUserPolicyCommand, IAMClient } from '@aws-sdk/client-iam';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { denyPolicyName } from '../src/shared/policies.js';

// Test for the stamped-deny re-attach: it must fire only for the budget that
// owns the stamp, not whenever ANY budget of the row (exact or wildcard) is
// breached, attaching whatever policy the stamp names. Row A carries the model#* (all models) deny, stamped
// but not attached (the stuck case the re-attach exists for). The operator
// then raised the model#* limit to $1000 (not breached any more); the exact
// model#A budget ($10) is breached. Expected: no all-models deny attached,
// since the only breached budget covers model A alone.

process.env.BUDGETS_TABLE = 'test-budgets';
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
process.env.AWS_ACCOUNT_ID = '123456789012';

const PRINCIPAL = 'principal#arn:aws:iam::123456789012:user/alice';
const TARGET = 'model#anthropic.claude-opus-4-7-v1';
const PERIOD = '2026-05';
const SK = `period#${PERIOD}#target#${TARGET}`;
const WILDCARD_ARN = `arn:aws:iam::123456789012:policy/${denyPolicyName(PRINCIPAL, 'model#*', PERIOD)}`;

const ddbMock = mockClient(DynamoDBDocumentClient);
const iamMock = mockClient(IAMClient);
const attached: string[] = [];

beforeEach(() => {
  ddbMock.reset();
  iamMock.reset();
  attached.length = 0;
  const row = {
    principal: PRINCIPAL, sk: SK, period: PERIOD, target: TARGET, spendUsd: 12,
    lastUpdated: '2026-05-20T11:59:00Z', enforcementPolicyArn: WILDCARD_ARN, enforcementReason: 'usd',
  };
  ddbMock.on(GetCommand).callsFake(async (i: { TableName: string; Key: Record<string, string> }) => {
    if (i.TableName === 'test-running-spend') return { Item: { ...row } };
    if (i.Key.target === TARGET) {
      return { Item: { principal: PRINCIPAL, target: TARGET, limitUsd: 10, action: 'deny', enabled: true } };
    }
    if (i.Key.target === 'model#*') {
      return { Item: { principal: PRINCIPAL, target: 'model#*', limitUsd: 1000, action: 'deny', enabled: true } };
    }
    return {};
  });
  ddbMock.on(QueryCommand).resolves({ Items: [{ spendUsd: 12.5 }] });
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(UpdateCommand).resolves({});
  iamMock.on(AttachUserPolicyCommand).callsFake(async (i: { PolicyArn: string }) => {
    attached.push(i.PolicyArn);
    return {};
  });
  vi.useFakeTimers({ now: new Date('2026-05-20T12:00:00Z'), toFake: ['Date'] });
  (globalThis as { __row?: unknown }).__row = row;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('re-attach on behalf of the other budget', () => {
  it('does not attach the all-models deny when only the exact model budget is breached', async () => {
    const enforcement = (await import('../src/enforcement/index.js')).handler;
    const before = (globalThis as { __row: Record<string, unknown> }).__row;
    const after = { ...before, spendUsd: 12.5, lastUpdated: '2026-05-20T12:00:01Z' };
    await enforcement({
      Records: [{
        eventName: 'MODIFY',
        dynamodb: {
          OldImage: marshall(before) as never,
          NewImage: marshall(after) as never,
        },
      }],
    });
    expect(attached).not.toContain(WILDCARD_ARN);
  });
});
