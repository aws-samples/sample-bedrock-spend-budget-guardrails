/**
 * IAM is eventually consistent right after CreatePolicy, so a DeletePolicy
 * issued milliseconds after the create can report NoSuchEntity while the
 * policy exists. Enforcement must not take that as "deleted": the policy
 * would stay in IAM with no stamp, and on the post-stamp path the stamp
 * (the rollover's only pointer to the policy) would be cleared too.
 *
 * Asserted: no bbg-deny-* policy is left behind, and a stamp is cleared only
 * once its policy is gone.
 */
import {
  AttachRolePolicyCommand,
  AttachUserPolicyCommand,
  CreatePolicyCommand,
  DeletePolicyCommand,
  IAMClient,
  ListEntitiesForPolicyCommand,
  ListPolicyVersionsCommand,
} from '@aws-sdk/client-iam';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.BUDGETS_TABLE = 'test-budgets';
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
process.env.AWS_ACCOUNT_ID = '123456789012';

const iamMock = mockClient(IAMClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

const PRINCIPAL = 'principal#arn:aws:iam::123456789012:user/alice';
const TARGET = 'model#anthropic.claude-opus-4-7-v1';
const PERIOD = '2026-05';
const SK = `period#${PERIOD}#target#${TARGET}`;

const breachRecord = () => ({
  Records: [{
    eventName: 'MODIFY',
    dynamodb: {
      NewImage: {
        principal: { S: PRINCIPAL }, sk: { S: SK }, spendUsd: { N: '12.5' },
        period: { S: PERIOD }, target: { S: TARGET }, lastUpdated: { S: '2026-05-31T23:59:59.800Z' },
      },
    },
  }],
});

let stored: Record<string, unknown>;
let policies: Map<string, { attachedUsers: string[]; createdAt: number }>;
const arnFor = (n: string) => `arn:aws:iam::123456789012:policy/${n}`;

beforeEach(() => {
  iamMock.reset();
  ddbMock.reset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  stored = { principal: PRINCIPAL, sk: SK, period: PERIOD, target: TARGET, spendUsd: 12.5 };
  policies = new Map();
  ddbMock.on(GetCommand).callsFake((i: { Key: { target?: string } }) =>
    i.Key.target === TARGET
      ? { Item: { principal: PRINCIPAL, target: TARGET, limitUsd: 10, action: 'deny', enabled: true } }
      : { Item: { ...stored } },
  );
  ddbMock.on(QueryCommand).callsFake(async (i: { IndexName?: string }) =>
    i.IndexName === 'byPeriod' ? { Items: [{ ...stored }] } : { Items: [] });
  ddbMock.on(UpdateCommand).callsFake(
    async (i: { UpdateExpression: string; ExpressionAttributeValues: Record<string, unknown> }) => {
      if (i.UpdateExpression.startsWith('SET enforcementPolicyArn')) {
        if (stored.enforcementPolicyArn !== undefined) {
          throw Object.assign(new Error('ccf'), { name: 'ConditionalCheckFailedException' });
        }
        stored.enforcementPolicyArn = i.ExpressionAttributeValues[':a'];
      } else if (i.UpdateExpression.startsWith('REMOVE enforcementPolicyArn')) {
        const expected = i.ExpressionAttributeValues[':a'] ?? i.ExpressionAttributeValues[':arn'];
        if (stored.enforcementPolicyArn !== expected) {
          throw Object.assign(new Error('ccf'), { name: 'ConditionalCheckFailedException' });
        }
        delete stored.enforcementPolicyArn;
      }
      return {};
    },
  );
  iamMock.on(CreatePolicyCommand).callsFake(async (i: { PolicyName: string }) => {
    policies.set(arnFor(i.PolicyName), { attachedUsers: [], createdAt: Date.now() });
    return {};
  });
  iamMock.on(AttachUserPolicyCommand).resolves({});
  iamMock.on(AttachRolePolicyCommand).resolves({});
  // IAM read-after-create lag: for the first second after CreatePolicy, the
  // policy reads as missing to other calls.
  const lagging = (arn: string) => {
    const p = policies.get(arn);
    return !p || Date.now() - p.createdAt < 1000;
  };
  iamMock.on(DeletePolicyCommand).callsFake(async (i: { PolicyArn: string }) => {
    if (lagging(i.PolicyArn)) throw Object.assign(new Error('missing'), { name: 'NoSuchEntityException' });
    policies.delete(i.PolicyArn);
    return {};
  });
  iamMock.on(ListEntitiesForPolicyCommand).callsFake(async (i: { PolicyArn: string }) => {
    if (lagging(i.PolicyArn)) throw Object.assign(new Error('missing'), { name: 'NoSuchEntityException' });
    return { PolicyUsers: [], PolicyRoles: [] };
  });
  iamMock.on(ListPolicyVersionsCommand).resolves({ Versions: [] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('closed-period policy discard under IAM read-after-create lag', () => {
  it('does not leave the policy behind when the period closes during CreatePolicy', async () => {
    const enforcement = (await import('../src/enforcement')).handler;
    vi.setSystemTime(new Date('2026-05-31T23:59:59.900Z'));
    iamMock.on(CreatePolicyCommand).callsFake(async (i: { PolicyName: string }) => {
      policies.set(arnFor(i.PolicyName), { attachedUsers: [], createdAt: Date.now() });
      vi.setSystemTime(new Date('2026-06-01T00:00:00.200Z'));
      return {};
    });
    await enforcement(breachRecord() as never);
    expect({ policies: [...policies.keys()], stamp: stored.enforcementPolicyArn })
      .toEqual({ policies: [], stamp: undefined });
  });

  it('does not clear the stamp while the policy still exists (post-stamp withdraw)', async () => {
    const enforcement = (await import('../src/enforcement')).handler;
    vi.setSystemTime(new Date('2026-05-31T23:59:59.900Z'));
    ddbMock.on(UpdateCommand).callsFake(
      async (i: { UpdateExpression: string; ExpressionAttributeValues: Record<string, unknown> }) => {
        if (i.UpdateExpression.startsWith('SET enforcementPolicyArn')) {
          stored.enforcementPolicyArn = i.ExpressionAttributeValues[':a'];
          vi.setSystemTime(new Date('2026-06-01T00:00:00.300Z'));
        } else if (i.UpdateExpression.startsWith('REMOVE enforcementPolicyArn')) {
          if (stored.enforcementPolicyArn === i.ExpressionAttributeValues[':a']) delete stored.enforcementPolicyArn;
        }
        return {};
      },
    );
    await enforcement(breachRecord() as never);
    const left = [...policies.keys()];
    // Either the policy is gone, or the stamp still points at it for the rollover.
    expect(left.length === 0 || stored.enforcementPolicyArn === left[0]).toBe(true);
  });
});
