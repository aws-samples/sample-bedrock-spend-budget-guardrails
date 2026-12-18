/**
 * notify and its own writes. Every write notify makes to a RunningSpend row
 * (the threshold claim, its release, the per-recipient record) is itself a
 * stream record. This harness feeds each such write back to the handler as
 * the stream would, and caps the run so a feedback loop shows up as a count
 * instead of a hang: a failed threshold email must not retry itself through
 * its own release record.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBStreamEvent } from 'aws-lambda';

process.env.BUDGETS_TABLE = 'Budgets';
process.env.RUNNING_SPEND_TABLE = 'RunningSpend';
process.env.USER_POOL_ID = 'test-pool';
process.env.NOTIFY_SENDER_ADDRESS = 'bbg@example.com';

vi.useFakeTimers({ toFake: ['Date'] });
vi.setSystemTime(new Date('2031-05-15T12:00:00Z'));

const ALICE = 'principal#arn:aws:iam::111122223333:user/alice';
const TARGET = 'model#anthropic.claude-3-haiku';
const PERIOD = '2031-05';
const SK = `${PERIOD}#${TARGET}`;

let row: Record<string, unknown> = {};
/** Stream records the table emitted for notify's own writes, oldest first. */
const emitted: Array<{ oldImage: Record<string, unknown>; newImage: Record<string, unknown> }> = [];
const conditionFailed = () =>
  Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });

const ddbSend = vi.fn(async (cmd: unknown) => {
  if (cmd instanceof GetCommand) {
    if (cmd.input.TableName === 'RunningSpend') return { Item: { ...row } };
    const k = cmd.input.Key as { principal: string; target: string };
    return k.target === TARGET
      ? { Item: { principal: ALICE, target: TARGET, limitUsd: 10, action: 'deny', enabled: true } }
      : {};
  }
  if (cmd instanceof UpdateCommand && cmd.input.TableName === 'RunningSpend') {
    const { UpdateExpression = '', ConditionExpression, ExpressionAttributeValues: v = {} } = cmd.input;
    const before = { ...row };
    const cur = row.lastNotifiedThreshold as number | undefined;
    if (ConditionExpression === 'attribute_not_exists(lastNotifiedThreshold) OR lastNotifiedThreshold < :t') {
      if (cur !== undefined && !(cur < (v[':t'] as number))) throw conditionFailed();
      row.lastNotifiedThreshold = v[':t'];
    } else if (ConditionExpression === 'lastNotifiedThreshold = :t') {
      if (cur !== v[':t']) throw conditionFailed();
      if (UpdateExpression.startsWith('REMOVE')) delete row.lastNotifiedThreshold;
      else row.lastNotifiedThreshold = v[':p'];
    } else {
      return {};
    }
    emitted.push({ oldImage: before, newImage: { ...row } });
    return { Attributes: cur === undefined ? {} : { lastNotifiedThreshold: cur } };
  }
  return {};
});
vi.mock('../src/shared/ddb.js', () => ({ ddb: { send: (c: unknown) => ddbSend(c) } }));
vi.mock('../src/shared/activity.js', () => ({ recordActivity: vi.fn() }));
vi.mock('../src/shared/powertools.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  metrics: { addMetric: vi.fn(), publishStoredMetrics: vi.fn() },
  MetricUnit: { Count: 'Count' },
}));

let sesAttempts = 0;
let sesError: { name: string; message: string } | undefined;
vi.mock('@aws-sdk/client-ses', () => ({
  SESClient: class {
    async send() {
      sesAttempts += 1;
      if (sesError) throw Object.assign(new Error(sesError.message), { name: sesError.name });
      return {};
    }
  },
  SendEmailCommand: class {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  },
}));

vi.mock('@aws-sdk/client-cognito-identity-provider', () => {
  const mk = (name: string) =>
    class {
      _cmd = name;
      input: unknown;
      constructor(input: unknown) {
        this.input = input;
      }
    };
  return {
    CognitoIdentityProviderClient: class {
      async send(cmd: { _cmd: string }) {
        if (cmd._cmd === 'ListUsersInGroupCommand') return { Users: [] };
        return {
          Users: [{
            Username: 'uuid-alice',
            Attributes: [
              { Name: 'email', Value: 'alice@example.com' },
              { Name: 'email_verified', Value: 'true' },
              { Name: 'custom:iam_principal', Value: 'arn:aws:iam::111122223333:user/alice' },
            ],
          }],
        };
      }
    },
    ListUsersCommand: mk('ListUsersCommand'),
    ListUsersInGroupCommand: mk('ListUsersInGroupCommand'),
  };
});

const { handler } = await import('../src/notify/index.js');

let seq = 1;
const deliver = async (oldImage: Record<string, unknown>, newImage: Record<string, unknown>) => {
  const event = {
    Records: [{
      eventName: 'MODIFY',
      dynamodb: {
        SequenceNumber: String(seq++),
        ApproximateCreationDateTime: Math.floor(Date.now() / 1000),
        OldImage: marshall(oldImage, { removeUndefinedValues: true }),
        NewImage: marshall(newImage, { removeUndefinedValues: true }),
      },
    }],
  } as unknown as DynamoDBStreamEvent;
  await handler(event).catch(() => undefined);
};

/** One meter write crosses 80%; then the stream feeds back notify's own writes. */
const runCrossing = async (maxRecords = 30): Promise<number> => {
  const meterOld = { principal: ALICE, sk: SK, target: TARGET, period: PERIOD, spendUsd: 7.9 };
  row = { ...meterOld, spendUsd: 8.2 };
  await deliver(meterOld, { ...row });
  let handled = 1;
  while (emitted.length > 0 && handled < maxRecords) {
    const next = emitted.shift()!;
    await deliver(next.oldImage, next.newImage);
    handled += 1;
  }
  return handled;
};

describe('notify feedback from its own writes, send succeeds', () => {
  beforeEach(() => {
    emitted.length = 0;
    sesAttempts = 0;
    sesError = undefined;
  });

  it('makes one SES attempt when the 80% send succeeds', async () => {
    await runCrossing();
    expect(sesAttempts).toBe(1);
  });
});

describe('notify feedback from its own writes, send fails', () => {
  beforeEach(() => {
    emitted.length = 0;
    sesAttempts = 0;
    sesError = undefined;
  });

  it('does not loop on a threshold email SES rejects for good', async () => {
    sesError = { name: 'MessageRejected', message: 'Email address is not verified.' };
    const handled = await runCrossing();
    expect({ sesAttempts, handled }).toEqual({ sesAttempts: 1, handled: expect.any(Number) });
  });

  it('does not retry a throttled threshold email at stream speed from its own release record', async () => {
    sesError = { name: 'Throttling', message: 'Maximum sending rate exceeded.' };
    await runCrossing();
    // With no new spend, the row's next update never comes; one attempt is
    // the r1/main behaviour, a handful would be a bounded retry.
    expect(sesAttempts).toBeLessThanOrEqual(4);
  });
});
