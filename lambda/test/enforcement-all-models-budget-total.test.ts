import { AttachUserPolicyCommand, CreatePolicyCommand, IAMClient } from '@aws-sdk/client-iam';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { periodFor } from '../src/shared/period';

// An "all models" (`model#*`) budget sets one dollar limit for the period
// across every model the principal uses. The meter books each model's spend
// on its own RunningSpend row (`period#<p>#target#model#<id>`), so the
// principal's spend against that budget is the sum of those rows.

process.env.BUDGETS_TABLE = 'test-budgets';
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
process.env.AWS_ACCOUNT_ID = '123456789012';

const iamMock = mockClient(IAMClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

const PRINCIPAL = 'principal#arn:aws:iam::123456789012:user/alice';
const MODEL_X = 'model#anthropic.claude-opus-4-7-v1';
const MODEL_Y = 'model#anthropic.claude-haiku-4-5-v1';
const PERIOD = periodFor('monthly', new Date());

/** The principal's RunningSpend rows, keyed by sk, as the meter left them. */
let rows: Map<string, Record<string, unknown>>;

/**
 * A metered write that brings the row of `target` to `spendUsd`: the row is
 * stored, and its stream record is returned.
 */
const meteredWrite = (target: string, spendUsd: number) => {
  const sk = `period#${PERIOD}#target#${target}`;
  const lastUpdated = new Date().toISOString();
  rows.set(sk, { principal: PRINCIPAL, sk, period: PERIOD, target, spendUsd, lastUpdated });
  return {
    Records: [
      {
        eventName: 'MODIFY',
        dynamodb: {
          NewImage: {
            principal: { S: PRINCIPAL },
            sk: { S: sk },
            spendUsd: { N: String(spendUsd) },
            period: { S: PERIOD },
            target: { S: target },
            lastUpdated: { S: lastUpdated },
          },
        },
      },
    ],
  };
};

beforeEach(() => {
  iamMock.reset();
  ddbMock.reset();
  rows = new Map();
  // Only a $10 deny budget on all models exists for the principal.
  ddbMock.on(GetCommand).callsFake((input: { TableName: string; Key: { target?: string } }) =>
    input.TableName === 'test-budgets' && input.Key.target === 'model#*'
      ? {
          Item: {
            principal: PRINCIPAL,
            target: 'model#*',
            limitUsd: 10,
            action: 'deny',
            enabled: true,
          },
        }
      : {},
  );
  ddbMock.on(QueryCommand).resolves({ Items: [] });
  ddbMock.on(QueryCommand, { TableName: 'test-running-spend' }).callsFake(() => ({
    Items: [...rows.values()],
  }));
  ddbMock.on(UpdateCommand).resolves({});
  iamMock.on(CreatePolicyCommand).resolves({});
  iamMock.on(AttachUserPolicyCommand).resolves({});
});

describe('enforcement of an all-models (model#*) deny budget', () => {
  it('denies the principal once spend summed across models exceeds the limit', async () => {
    const enforcement = (await import('../src/enforcement')).handler;

    // $6 on model X: under the $10 limit, no deny.
    await enforcement(meteredWrite(MODEL_X, 6) as never);
    expect(iamMock.commandCalls(AttachUserPolicyCommand)).toHaveLength(0);

    // $6 on model Y takes the principal to $12 across all models, over the
    // $10 limit of the all-models budget.
    await enforcement(meteredWrite(MODEL_Y, 6) as never);

    const attached = iamMock
      .commandCalls(AttachUserPolicyCommand)
      .map((c) => c.args[0].input.UserName);
    expect(attached, 'principal spent $12 against a $10 all-models deny budget').toEqual(['alice']);
  });

  it('does not deny while spend summed across models stays under the limit', async () => {
    const enforcement = (await import('../src/enforcement')).handler;

    await enforcement(meteredWrite(MODEL_X, 4) as never);
    await enforcement(meteredWrite(MODEL_Y, 5) as never);

    expect(iamMock.commandCalls(AttachUserPolicyCommand)).toHaveLength(0);
  });
});
