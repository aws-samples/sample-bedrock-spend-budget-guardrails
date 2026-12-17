import {
  AttachRolePolicyCommand,
  AttachUserPolicyCommand,
  CreatePolicyCommand,
  IAMClient,
} from '@aws-sdk/client-iam';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isClosedPeriod } from '../src/shared/period';

// The Lambda reads its table names at module load; set them before the
// dynamic import below. AWS_ACCOUNT_ID matches the principal's account so
// the cross-account helper uses the in-process (mocked) IAMClient.
process.env.BUDGETS_TABLE = 'test-budgets';
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
process.env.AWS_ACCOUNT_ID = '123456789012';

const iamMock = mockClient(IAMClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

const importEnforcement = async () => (await import('../src/enforcement')).handler;

const PRINCIPAL = 'principal#arn:aws:iam::123456789012:user/alice';
const TARGET = 'model#anthropic.claude-opus-4-7-v1';

const breachRecord = (period: string, lastUpdated: string) => ({
  Records: [
    {
      eventName: 'MODIFY',
      dynamodb: {
        NewImage: {
          principal: { S: PRINCIPAL },
          sk: { S: `period#${period}#target#${TARGET}` },
          spendUsd: { N: '12.5' },
          period: { S: period },
          target: { S: TARGET },
          lastUpdated: { S: lastUpdated },
        },
      },
    },
  ],
});

beforeEach(() => {
  iamMock.reset();
  ddbMock.reset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('attach retries around a period boundary', () => {
  it('does not attach a deny for a period that closed while the attach was being retried', async () => {
    // Import first: the fake clock advances with real time, so a slow cold
    // import after setSystemTime could carry it past the boundary.
    const enforcement = await importEnforcement();
    // The breach is evaluated, the policy created and the row stamped a second
    // before the monthly boundary; every closed-period check passes.
    vi.setSystemTime(new Date('2026-05-31T23:59:59.000Z'));
    const period = '2026-05';

    ddbMock.on(GetCommand).callsFake((input: { Key: { target: string } }) =>
      input.Key.target === TARGET
        ? { Item: { principal: PRINCIPAL, target: TARGET, limitUsd: 10, action: 'deny', enabled: true } }
        : {},
    );
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(UpdateCommand).resolves({});
    iamMock.on(CreatePolicyCommand).resolves({});
    iamMock.on(AttachRolePolicyCommand).resolves({});

    // IAM throttles the first AttachUserPolicy and the throttled call comes
    // back after midnight. The in-process retry then sends AttachUserPolicy
    // again, for a period that is already closed.
    const attachesInClosedPeriod: string[] = [];
    let attempts = 0;
    iamMock.on(AttachUserPolicyCommand).callsFake(async () => {
      attempts++;
      if (isClosedPeriod(period)) attachesInClosedPeriod.push(new Date().toISOString());
      if (attempts === 1) {
        vi.setSystemTime(new Date('2026-06-01T00:00:00.050Z'));
        throw Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
      }
      return {};
    });

    await enforcement(breachRecord(period, '2026-05-31T23:59:58.900Z') as never);

    expect(isClosedPeriod(period)).toBe(true);
    // Only the first (throttled) attempt was sent: the retry checks the period
    // first and stops. (On the unfixed code the retry is sent and attaches.)
    expect(attempts).toBe(1);
    expect(attachesInClosedPeriod).toEqual([]);
  });
});
