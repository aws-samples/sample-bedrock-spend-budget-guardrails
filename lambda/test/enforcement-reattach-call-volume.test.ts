/**
 * Test for the stamped-deny re-attach (reattachStampedDeny): IAM call volume
 * on a stamped row whose deny is attached but does not stop the row's
 * traffic.
 *
 * docs/identity-coverage.md documents a role-keyed budget with a `condition`
 * ({ tagKey, tagValue }): the deny is attached to the role with an
 * aws:PrincipalTag condition, so the role's other (untagged) sessions keep
 * invoking Bedrock, and the meter keeps booking their spend on the role's
 * row. Every such metered update of the stamped row now re-attaches the deny.
 */
import {
  AttachRolePolicyCommand,
  AttachUserPolicyCommand,
  CreatePolicyCommand,
  GetPolicyCommand,
  IAMClient,
} from '@aws-sdk/client-iam';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.BUDGETS_TABLE = 'test-budgets';
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
process.env.AWS_ACCOUNT_ID = '123456789012';

const iamMock = mockClient(IAMClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

const PRINCIPAL = 'principal#arn:aws:iam::123456789012:role/SAMLProd';
const PERIOD = '2026-05';
const TARGET = 'model#anthropic.claude-sonnet-4-6';
const SK = `period#${PERIOD}#target#${TARGET}`;

let row: Record<string, unknown>;
const policies = new Set<string>();

const meter = (addUsd: number, at: string) => {
  const old = row;
  row = { ...old, spendUsd: (old.spendUsd as number) + addUsd, lastUpdated: at };
  return {
    eventName: 'MODIFY',
    dynamodb: {
      OldImage: marshall(old, { removeUndefinedValues: true }),
      NewImage: marshall(row, { removeUndefinedValues: true }),
    },
  };
};

beforeEach(() => {
  iamMock.reset();
  ddbMock.reset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date('2026-05-20T10:00:00Z'));
  policies.clear();
  row = { principal: PRINCIPAL, sk: SK, period: PERIOD, target: TARGET, spendUsd: 0, lastUpdated: '2026-05-20T09:00:00Z' };

  ddbMock.on(GetCommand).callsFake(async (i: { TableName: string; Key: Record<string, string> }) => {
    if (i.TableName === process.env.BUDGETS_TABLE) {
      return i.Key.target === TARGET
        ? {
            Item: {
              principal: PRINCIPAL,
              target: TARGET,
              limitUsd: 10,
              action: 'deny',
              enabled: true,
              condition: { tagKey: 'team', tagValue: 'ml-research' },
            },
          }
        : {};
    }
    return { Item: { ...row } };
  });
  ddbMock.on(QueryCommand).resolves({ Items: [] });
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(UpdateCommand).callsFake(async (i: { UpdateExpression: string; ExpressionAttributeValues: Record<string, unknown> }) => {
    if (i.UpdateExpression.startsWith('SET enforcementPolicyArn')) {
      if (row.enforcementPolicyArn) {
        throw Object.assign(new Error('ccf'), { name: 'ConditionalCheckFailedException' });
      }
      row = { ...row, enforcementPolicyArn: i.ExpressionAttributeValues[':a'], enforcementReason: 'usd' };
    }
    if (i.UpdateExpression.startsWith('SET enforcementAttachedArn')) {
      if (row.enforcementPolicyArn !== i.ExpressionAttributeValues[':a']) {
        throw Object.assign(new Error('ccf'), { name: 'ConditionalCheckFailedException' });
      }
      row = { ...row, enforcementAttachedArn: i.ExpressionAttributeValues[':a'] };
    }
    return {};
  });
  iamMock.on(CreatePolicyCommand).callsFake(async (i: { PolicyName: string }) => {
    const arn = `arn:aws:iam::123456789012:policy/${i.PolicyName}`;
    if (policies.has(arn)) throw Object.assign(new Error('exists'), { name: 'EntityAlreadyExistsException' });
    policies.add(arn);
    return { Policy: { Arn: arn } };
  });
  iamMock.on(GetPolicyCommand).callsFake(async (i: { PolicyArn: string }) => ({ Policy: { Arn: i.PolicyArn } }));
  iamMock.on(AttachRolePolicyCommand).resolves({});
  iamMock.on(AttachUserPolicyCommand).resolves({});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('re-attach call volume across invocations', () => {
  it('a condition-scoped deny on a busy shared role attaches once, not once per metered request', async () => {
    const enforcement = (await import('../src/enforcement/index.js')).handler;

    // The breach: the deny is created, stamped and attached to the role.
    await enforcement({ Records: [meter(12, '2026-05-20T10:00:01Z')] } as never);
    expect(iamMock.commandCalls(AttachRolePolicyCommand)).toHaveLength(1);

    // The role's untagged sessions keep calling Bedrock (the PrincipalTag
    // deny does not match them): 100 metered requests, 4 stream batches.
    for (let b = 0; b < 4; b++) {
      const records = Array.from({ length: 25 }, (_, i) =>
        meter(0.01, `2026-05-20T10:${String(1 + b).padStart(2, '0')}:${String(i).padStart(2, '0')}Z`),
      );
      await enforcement({ Records: records } as never);
    }

    const attaches = iamMock.commandCalls(AttachRolePolicyCommand).length;
    const consistentRowReads = ddbMock
      .commandCalls(GetCommand)
      .filter((c) => c.args[0].input.TableName === process.env.RUNNING_SPEND_TABLE).length;
    expect({ attaches, consistentRowReads }).toEqual({ attaches: 1, consistentRowReads: 0 });
  }, 30_000);
});
