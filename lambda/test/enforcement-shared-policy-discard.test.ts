/**
 * Enforcement deletes only a deny policy it created itself.
 *
 * denyPolicyName(principal, budget.target, period) is shared by every spend
 * row of one principal that a wildcard (`model#*`) budget covers. Row B
 * stamps the policy and its first attach is throttled. While B sleeps before
 * the retry, row A's stamp write fails. A must not delete the policy as
 * "unstamped": it did not create it, and B's retry still needs it.
 */
import {
  AttachRolePolicyCommand,
  AttachUserPolicyCommand,
  CreatePolicyCommand,
  DeletePolicyCommand,
  GetPolicyCommand,
  IAMClient,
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
const PERIOD = '2026-05';
const TARGET_A = 'model#anthropic.claude-opus-4-7-v1';
const TARGET_B = 'model#anthropic.claude-sonnet-4-6';
const skOf = (t: string) => `period#${PERIOD}#target#${t}`;

const record = (target: string) => ({
  Records: [{
    eventName: 'MODIFY',
    dynamodb: {
      NewImage: {
        principal: { S: PRINCIPAL },
        sk: { S: skOf(target) },
        spendUsd: { N: '12.5' },
        period: { S: PERIOD },
        target: { S: target },
        lastUpdated: { S: '2026-05-20T10:00:00Z' },
      },
    },
  }],
});

const rows = new Map<string, Record<string, unknown>>();
const policies = new Map<string, string[]>();

beforeEach(() => {
  iamMock.reset();
  ddbMock.reset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date('2026-05-20T10:00:01Z'));
  rows.clear();
  policies.clear();
  rows.set(skOf(TARGET_A), {});
  rows.set(skOf(TARGET_B), {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('shared wildcard deny policy', () => {
  it('keeps the deny that row B stamped when row A fails to stamp the same policy', async () => {
    const enforcement = (await import('../src/enforcement')).handler;

    ddbMock.on(GetCommand).callsFake(async (i: { TableName: string; Key: Record<string, string> }) => {
      if (i.TableName === process.env.BUDGETS_TABLE) {
        return i.Key.target === 'model#*'
          ? { Item: { principal: PRINCIPAL, target: 'model#*', limitUsd: 10, action: 'deny', enabled: true } }
          : {};
      }
      const row = rows.get(i.Key.sk);
      return row?.enforcementPolicyArn ? { Item: { enforcementPolicyArn: row.enforcementPolicyArn } } : { Item: {} };
    });
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(UpdateCommand).callsFake(async (i: {
      Key: { sk: string }; UpdateExpression: string; ExpressionAttributeValues: Record<string, unknown>;
    }) => {
      if (i.UpdateExpression.startsWith('SET enforcementPolicyArn')) {
        if (i.Key.sk === skOf(TARGET_A)) {
          throw Object.assign(new Error('Throughput exceeded'), { name: 'ProvisionedThroughputExceededException' });
        }
        const row = rows.get(i.Key.sk)!;
        if (row.enforcementPolicyArn) throw Object.assign(new Error('ccf'), { name: 'ConditionalCheckFailedException' });
        row.enforcementPolicyArn = i.ExpressionAttributeValues[':a'];
      }
      return {};
    });

    iamMock.on(CreatePolicyCommand).callsFake(async (i: { PolicyName: string }) => {
      const arn = `arn:aws:iam::123456789012:policy/${i.PolicyName}`;
      if (policies.has(arn)) throw Object.assign(new Error('exists'), { name: 'EntityAlreadyExistsException' });
      policies.set(arn, []);
      return { Policy: { Arn: arn } };
    });
    iamMock.on(GetPolicyCommand).callsFake(async (i: { PolicyArn: string }) => {
      if (!policies.has(i.PolicyArn)) throw Object.assign(new Error('missing'), { name: 'NoSuchEntityException' });
      return { Policy: { Arn: i.PolicyArn } };
    });
    iamMock.on(DeletePolicyCommand).callsFake(async (i: { PolicyArn: string }) => {
      const p = policies.get(i.PolicyArn);
      if (!p) throw Object.assign(new Error('missing'), { name: 'NoSuchEntityException' });
      if (p.length > 0) throw Object.assign(new Error('attached'), { name: 'DeleteConflictException' });
      policies.delete(i.PolicyArn);
      return {};
    });
    iamMock.on(AttachRolePolicyCommand).resolves({});
    let attempts = 0;
    iamMock.on(AttachUserPolicyCommand).callsFake(async (i: { UserName: string; PolicyArn: string }) => {
      attempts++;
      if (attempts === 1) {
        // While B backs off, row A is evaluated and fails to stamp.
        await enforcement(record(TARGET_A) as never);
        throw Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
      }
      const p = policies.get(i.PolicyArn);
      if (!p) throw Object.assign(new Error('missing'), { name: 'NoSuchEntityException' });
      p.push(i.UserName);
      return {};
    });

    await enforcement(record(TARGET_B) as never);

    const stampB = rows.get(skOf(TARGET_B))!.enforcementPolicyArn as string;
    expect(stampB).toBeDefined();
    // Row B is stamped as enforced; its deny must exist and be attached.
    expect({ exists: policies.has(stampB), attachedTo: policies.get(stampB) ?? [] })
      .toEqual({ exists: true, attachedTo: ['alice'] });
  }, 15_000);
});
