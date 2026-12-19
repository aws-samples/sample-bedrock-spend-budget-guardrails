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
import { periodFor, previousPeriodFor } from '../src/shared/period';

// Both Lambdas read their table names at module load; set them before the
// dynamic imports below. AWS_ACCOUNT_ID matches the principal's account so
// the cross-account helper uses the in-process (mocked) IAMClient.
process.env.BUDGETS_TABLE = 'test-budgets';
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
process.env.AWS_ACCOUNT_ID = '123456789012';

const iamMock = mockClient(IAMClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

const importRollover = async () => (await import('../src/period-rollover')).handler;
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

// Exact-target $10 deny budget; no wildcard budget.
const mockBreachPath = () => {
  ddbMock.on(GetCommand).callsFake((input: { Key: { target: string } }) =>
    input.Key.target === TARGET
      ? { Item: { principal: PRINCIPAL, target: TARGET, limitUsd: 10, action: 'deny', enabled: true } }
      : {},
  );
  ddbMock.on(QueryCommand).resolves({ Items: [] });
  ddbMock.on(UpdateCommand).resolves({});
  iamMock.on(CreatePolicyCommand).resolves({});
  iamMock.on(AttachUserPolicyCommand).resolves({});
  iamMock.on(AttachRolePolicyCommand).resolves({});
};

const spendStamps = () =>
  ddbMock
    .commandCalls(UpdateCommand)
    .filter((c) => c.args[0].input.TableName === 'test-running-spend')
    // Stamp writes only, not the attached-marker write that follows an attach.
    .filter((c) => !String(c.args[0].input.UpdateExpression ?? '').startsWith('SET enforcementAttachedArn'))
    .map((c) => c.args[0].input.Key);

beforeEach(() => {
  iamMock.reset();
  ddbMock.reset();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('enforcement for a period that has already been rolled over', () => {
  it('does not stamp or attach a deny when late usage pushes a closed period over its limit', async () => {
    // Just after the monthly boundary: the scheduled rollover has fired for
    // the month that ended.
    vi.setSystemTime(new Date('2026-06-01T00:00:05Z'));

    // Usage from just before midnight is delivered after the boundary. The
    // meter keys the row by the event's own timestamp, so the spend lands on
    // the month that was just rolled over.
    const lateEventTime = '2026-05-31T23:59:58Z';
    const closedPeriod = periodFor('monthly', new Date(lateEventTime));
    expect(closedPeriod).toBe(previousPeriodFor('monthly'));

    // Scheduled rollover for the closed month: under budget, nothing to release.
    ddbMock.on(QueryCommand, { TableName: 'test-running-spend' }).resolves({
      Items: [
        {
          principal: PRINCIPAL,
          sk: `period#${closedPeriod}#target#${TARGET}`,
          period: closedPeriod,
          target: TARGET,
          spendUsd: 9,
        },
      ],
    });
    const rollover = await importRollover();
    expect(await rollover({})).toEqual({ rolledOver: 1 });
    expect(ddbMock.commandCalls(QueryCommand)[0].args[0].input.ExpressionAttributeValues)
      .toEqual({ ':p': closedPeriod });
    expect(iamMock.calls()).toHaveLength(0);

    // The late usage takes the closed month's row over its $10 limit. No
    // later scheduled rollover revisits that month, so a deny attached now
    // would never be released automatically.
    ddbMock.reset();
    mockBreachPath();
    const enforcement = await importEnforcement();
    expect(await enforcement(breachRecord(closedPeriod, lateEventTime) as never)).toEqual({ processed: 1 });

    expect(iamMock.commandCalls(AttachUserPolicyCommand).map((c) => c.args[0].input)).toEqual([]);
    expect(iamMock.commandCalls(CreatePolicyCommand).map((c) => c.args[0].input.PolicyName)).toEqual([]);
    expect(spendStamps()).toEqual([]);
  });

  it('still stamps and attaches a deny when the current period goes over its limit', async () => {
    vi.setSystemTime(new Date('2026-06-01T00:00:05Z'));
    const currentPeriod = periodFor('monthly');

    mockBreachPath();
    const enforcement = await importEnforcement();
    expect(
      await enforcement(breachRecord(currentPeriod, '2026-06-01T00:00:04Z') as never),
    ).toEqual({ processed: 1 });

    const policyArn = `arn:aws:iam::123456789012:policy/${
      iamMock.commandCalls(CreatePolicyCommand)[0].args[0].input.PolicyName
    }`;
    expect(policyArn).toContain(currentPeriod);
    expect(iamMock.commandCalls(AttachUserPolicyCommand).map((c) => c.args[0].input)).toEqual([
      { UserName: 'alice', PolicyArn: policyArn },
    ]);
    expect(spendStamps()).toEqual([
      { principal: PRINCIPAL, sk: `period#${currentPeriod}#target#${TARGET}` },
    ]);
  });

  it('still enforces a row keyed to the next period when the event clock runs ahead of the boundary', async () => {
    // The Lambda clock is a moment before midnight, but the invocation log's
    // timestamp is already in June, so the meter keyed the row to 2026-06.
    vi.setSystemTime(new Date('2026-05-31T23:59:59.900Z'));
    const nextPeriod = '2026-06';

    mockBreachPath();
    const enforcement = await importEnforcement();
    await enforcement(breachRecord(nextPeriod, '2026-06-01T00:00:00.050Z') as never);

    expect(iamMock.commandCalls(AttachUserPolicyCommand)).toHaveLength(1);
    expect(spendStamps()).toEqual([{ principal: PRINCIPAL, sk: `period#${nextPeriod}#target#${TARGET}` }]);
  });

  it('does not stamp or attach when the period closes while the deny policy is being created', async () => {
    // The breach is checked 100 ms before the boundary; the scheduled
    // rollover for that month runs while CreatePolicy is in flight.
    vi.setSystemTime(new Date('2026-05-31T23:59:59.900Z'));
    const period = '2026-05';
    const sk = `period#${period}#target#${TARGET}`;
    const stored: Record<string, unknown> = { principal: PRINCIPAL, sk, period, target: TARGET, spendUsd: 12.5 };
    mockBreachPath();
    ddbMock.on(QueryCommand).callsFake(async (i: { IndexName?: string }) =>
      i.IndexName === 'byPeriod' ? { Items: [{ ...stored }] } : { Items: [] },
    );
    ddbMock.on(UpdateCommand).callsFake(
      async (i: { UpdateExpression: string; ExpressionAttributeValues: Record<string, unknown> }) => {
        if (i.UpdateExpression.startsWith('SET enforcementPolicyArn')) {
          stored.enforcementPolicyArn = i.ExpressionAttributeValues[':a'];
        }
        return {};
      },
    );
    const rollover = await importRollover();
    let rolloverResult: unknown;
    iamMock.on(CreatePolicyCommand).callsFake(async () => {
      vi.setSystemTime(new Date('2026-06-01T00:00:00.200Z'));
      rolloverResult = await rollover({});
      return {};
    });
    const enforcement = await importEnforcement();
    await enforcement(breachRecord(period, '2026-05-31T23:59:59.800Z') as never);

    expect(rolloverResult).toEqual({ rolledOver: 1 });
    expect({
      attaches: iamMock.commandCalls(AttachUserPolicyCommand).length,
      stamp: stored.enforcementPolicyArn,
    }).toEqual({ attaches: 0, stamp: undefined });
  });

  it('takes its stamp back when the period closes while the stamp is being written', async () => {
    // The checks pass at 23:59:59.900; the rollover queries at 00:00:00.400,
    // before the stamp commits, so it sees nothing to release.
    vi.setSystemTime(new Date('2026-05-31T23:59:59.900Z'));
    const period = '2026-05';
    const sk = `period#${period}#target#${TARGET}`;
    const stored: Record<string, unknown> = { principal: PRINCIPAL, sk, period, target: TARGET, spendUsd: 12.5 };
    mockBreachPath();
    ddbMock.on(QueryCommand).callsFake(async (i: { IndexName?: string }) =>
      i.IndexName === 'byPeriod' ? { Items: [{ ...stored }] } : { Items: [] },
    );
    const rollover = await importRollover();
    let rolloverResult: unknown;
    ddbMock.on(UpdateCommand).callsFake(
      async (i: { UpdateExpression: string; ExpressionAttributeValues: Record<string, unknown> }) => {
        if (i.UpdateExpression.startsWith('SET enforcementPolicyArn')) {
          vi.setSystemTime(new Date('2026-06-01T00:00:00.400Z'));
          rolloverResult = await rollover({});
          stored.enforcementPolicyArn = i.ExpressionAttributeValues[':a'];
        } else if (i.UpdateExpression.startsWith('REMOVE enforcementPolicyArn')) {
          if (stored.enforcementPolicyArn !== i.ExpressionAttributeValues[':a']) {
            throw Object.assign(new Error('ccf'), { name: 'ConditionalCheckFailedException' });
          }
          delete stored.enforcementPolicyArn;
        }
        return {};
      },
    );
    const enforcement = await importEnforcement();
    await enforcement(breachRecord(period, '2026-05-31T23:59:59.800Z') as never);

    expect(rolloverResult).toEqual({ rolledOver: 1 });
    expect({
      attaches: iamMock.commandCalls(AttachUserPolicyCommand).length,
      stamp: stored.enforcementPolicyArn,
    }).toEqual({ attaches: 0, stamp: undefined });
  });

  it('does not retry the attach once the period has closed, and takes its stamp back', async () => {
    // Every check passes at 23:59:59.900 and the stamp commits; IAM throttles
    // the first AttachUserPolicy and the throttle comes back after midnight.
    const enforcement = await importEnforcement();
    vi.setSystemTime(new Date('2026-05-31T23:59:59.900Z'));
    const period = '2026-05';
    const sk = `period#${period}#target#${TARGET}`;
    const stored: Record<string, unknown> = { principal: PRINCIPAL, sk, period, target: TARGET, spendUsd: 12.5 };
    mockBreachPath();
    ddbMock.on(UpdateCommand).callsFake(
      async (i: { UpdateExpression: string; ExpressionAttributeValues: Record<string, unknown> }) => {
        if (i.UpdateExpression.startsWith('SET enforcementPolicyArn')) {
          stored.enforcementPolicyArn = i.ExpressionAttributeValues[':a'];
        } else if (i.UpdateExpression.startsWith('REMOVE enforcementPolicyArn')) {
          if (stored.enforcementPolicyArn !== i.ExpressionAttributeValues[':a']) {
            throw Object.assign(new Error('ccf'), { name: 'ConditionalCheckFailedException' });
          }
          delete stored.enforcementPolicyArn;
        }
        return {};
      },
    );
    const attachedAt: string[] = [];
    iamMock.on(AttachUserPolicyCommand).callsFake(async () => {
      attachedAt.push(new Date().toISOString());
      if (attachedAt.length === 1) {
        vi.setSystemTime(new Date('2026-06-01T00:00:00.050Z'));
        throw Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
      }
      return {};
    });

    await enforcement(breachRecord(period, '2026-05-31T23:59:59.800Z') as never);

    expect(attachedAt).toHaveLength(1);
    expect(stored.enforcementPolicyArn).toBeUndefined();
  });

  it('skips a bookkeeping-only stream record (stamp, release or notify write)', async () => {
    vi.setSystemTime(new Date('2026-06-01T00:00:05Z'));
    mockBreachPath();
    const enforcement = await importEnforcement();
    const rec = breachRecord(periodFor('monthly'), '2026-06-01T00:00:04Z');
    const image = rec.Records[0].dynamodb.NewImage;
    // Same row before and after, except notify's threshold save.
    const withOld = {
      Records: [
        {
          eventName: 'MODIFY',
          dynamodb: { OldImage: { ...image }, NewImage: { ...image, lastNotifiedThreshold: { N: '80' } } },
        },
      ],
    };
    expect(await enforcement(withOld as never)).toEqual({ processed: 0 });
    expect(iamMock.commandCalls(AttachUserPolicyCommand)).toHaveLength(0);

    // A real usage write (lastUpdated and spend change) is still enforced.
    const usage = {
      Records: [
        {
          eventName: 'MODIFY',
          dynamodb: {
            OldImage: { ...image, spendUsd: { N: '9' }, lastUpdated: { S: '2026-06-01T00:00:01Z' } },
            NewImage: image,
          },
        },
      ],
    };
    expect(await enforcement(usage as never)).toEqual({ processed: 1 });
    expect(iamMock.commandCalls(AttachUserPolicyCommand)).toHaveLength(1);
  });

  it.each([
    ['daily', 'daily:2026-06-01', 'daily:2026-06-02', '2026-06-02T00:00:03Z'],
    ['5h', '5h:2026-06-01T15', '5h:2026-06-01T20', '2026-06-01T20:00:03Z'],
  ])('%s window: skips the closed period and enforces the open one', async (_w, closed, open, now) => {
    vi.setSystemTime(new Date(now));
    mockBreachPath();
    const enforcement = await importEnforcement();

    await enforcement(breachRecord(closed, now) as never);
    expect(iamMock.commandCalls(AttachUserPolicyCommand)).toHaveLength(0);

    await enforcement(breachRecord(open, now) as never);
    expect(iamMock.commandCalls(AttachUserPolicyCommand)).toHaveLength(1);
    expect(spendStamps()).toEqual([{ principal: PRINCIPAL, sk: `period#${open}#target#${TARGET}` }]);
  });
});
