/**
 * notify — a threshold email whose send fails is tried again on the row's
 * next spend update. notify claims the threshold (lastNotifiedThreshold) on
 * the row before it sends, so stale stream images cannot send it twice; a
 * failed send must give that claim back, or the email would never go.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBStreamEvent } from 'aws-lambda';

process.env.BUDGETS_TABLE = 'Budgets';
process.env.RUNNING_SPEND_TABLE = 'RunningSpend';
process.env.USER_POOL_ID = 'test-pool';
process.env.NOTIFY_SENDER_ADDRESS = 'bbg@example.com';

const PRINCIPAL = 'principal#arn:aws:iam::111122223333:user/alice';
const TARGET = 'model#anthropic.claude-3-haiku';
const PERIOD = '2026-05';
vi.useFakeTimers({ toFake: ['Date'] });
vi.setSystemTime(new Date('2026-05-15T12:00:00Z'));
const SK = `${PERIOD}#${TARGET}`;

// In-memory RunningSpend row. Both of notify's conditional writes on
// lastNotifiedThreshold are honoured the way DynamoDB would.
const spendRow: Record<string, unknown> = {};
const conditionFailed = () =>
  Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
const ddbSend = vi.fn(async (cmd: unknown) => {
  if (cmd instanceof GetCommand) {
    if (cmd.input.TableName === 'Budgets' && cmd.input.Key?.target === TARGET) {
      return { Item: { principal: PRINCIPAL, target: TARGET, limitUsd: 10, action: 'deny', enabled: true } };
    }
    return {};
  }
  if (cmd instanceof UpdateCommand) {
    const { UpdateExpression, ConditionExpression, ExpressionAttributeValues } = cmd.input;
    const t = ExpressionAttributeValues?.[':t'] as number;
    const cur = spendRow.lastNotifiedThreshold as number | undefined;
    if (ConditionExpression === 'lastNotifiedThreshold = :t') {
      if (cur !== t) throw conditionFailed();
      if (UpdateExpression?.startsWith('REMOVE')) delete spendRow.lastNotifiedThreshold;
      else spendRow.lastNotifiedThreshold = ExpressionAttributeValues?.[':p'];
      return {};
    }
    if (cur !== undefined && !(cur < t)) throw conditionFailed();
    spendRow.lastNotifiedThreshold = t;
    return cmd.input.ReturnValues === 'UPDATED_OLD' && cur !== undefined
      ? { Attributes: { lastNotifiedThreshold: cur } }
      : {};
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

const sentSubjects: string[] = [];
let failNextSend = false;
vi.mock('@aws-sdk/client-ses', () => ({
  SESClient: class {
    async send(cmd: { input: { Message: { Subject: { Data: string } } } }) {
      if (failNextSend) {
        failNextSend = false;
        throw Object.assign(new Error('Maximum sending rate exceeded'), { name: 'Throttling' });
      }
      sentSubjects.push(cmd.input.Message.Subject.Data);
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
        if (cmd._cmd === 'ListUsersCommand') {
          return {
            Users: [
              {
                Username: 'uuid-alice',
                Attributes: [
                  { Name: 'email', Value: 'alice@example.com' },
                  { Name: 'email_verified', Value: 'true' },
                  { Name: 'custom:iam_principal', Value: 'arn:aws:iam::111122223333:user/alice' },
                ],
              },
            ],
          };
        }
        return {};
      }
    },
    ListUsersCommand: mk('ListUsersCommand'),
    ListUsersInGroupCommand: mk('ListUsersInGroupCommand'),
  };
});

const { handler } = await import('../src/notify/index.js');

const meterRecord = (oldSpend: number, newSpend: number) => ({
  eventName: 'MODIFY' as const,
  dynamodb: {
    OldImage: marshall({ principal: PRINCIPAL, sk: SK, target: TARGET, period: PERIOD, spendUsd: oldSpend }),
    NewImage: marshall({ principal: PRINCIPAL, sk: SK, target: TARGET, period: PERIOD, spendUsd: newSpend }),
  },
});

describe('notify threshold email when the send fails', () => {
  beforeEach(() => {
    for (const k of Object.keys(spendRow)) delete spendRow[k];
    sentSubjects.length = 0;
    failNextSend = false;
  });

  it('sends the 80% email on the next spend update after a failed send', async () => {
    failNextSend = true;
    await handler({ Records: [meterRecord(7.9, 8.2)] } as unknown as DynamoDBStreamEvent);
    expect(failNextSend).toBe(false); // the send was attempted
    expect(sentSubjects).toEqual([]);
    expect(spendRow.lastNotifiedThreshold).toBeUndefined();

    await handler({ Records: [meterRecord(8.2, 8.4)] } as unknown as DynamoDBStreamEvent);
    expect(sentSubjects).toEqual(['[BBG dev] 80% of your anthropic.claude-3-haiku budget used']);
    expect(spendRow.lastNotifiedThreshold).toBe(80);
  });

  it('restores the earlier threshold, not none, when the 80% send fails after the 50% one went', async () => {
    spendRow.lastNotifiedThreshold = 50;
    failNextSend = true;
    const record = meterRecord(7.9, 8.2);
    (record.dynamodb.NewImage as Record<string, unknown>).lastNotifiedThreshold = { N: '50' };
    await handler({ Records: [record] } as unknown as DynamoDBStreamEvent);
    expect(failNextSend).toBe(false); // the send was attempted
    expect(sentSubjects).toEqual([]);
    expect(spendRow.lastNotifiedThreshold).toBe(50);
  });
});
