/**
 * notify — one threshold email per crossing, even when several meter writes
 * for the same RunningSpend row carry images taken before the latch landed.
 *
 * The notify event source batches up to 25 records with a 2 s window
 * (enforcement-stack.ts). Two Bedrock calls metered back to back on the same
 * principal × model row produce two MODIFY records whose NewImages both carry
 * spend past 80% and neither carries `lastNotifiedThreshold` (notify has not
 * written it yet when meter's ADDs land). The `lastNotifiedThreshold` latch
 * exists so the user is emailed once per threshold, so the batch must produce
 * a single "80% … budget used" email and a single threshold.warning entry,
 * whether the records share a batch or land in consecutive ones.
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
const SK = `2026-05#${TARGET}`;

// In-memory RunningSpend row + Budgets row behind the shared DocumentClient.
// The UpdateCommand honours notify's ConditionExpression the way DynamoDB
// does, so the second writer gets ConditionalCheckFailedException.
const spendRow: Record<string, unknown> = {};
const ddbSend = vi.fn(async (cmd: unknown) => {
  if (cmd instanceof GetCommand) {
    return {
      Item: { principal: PRINCIPAL, target: TARGET, limitUsd: 10, action: 'deny', enabled: true },
    };
  }
  if (cmd instanceof UpdateCommand) {
    const t = cmd.input.ExpressionAttributeValues?.[':t'] as number;
    const cur = spendRow.lastNotifiedThreshold as number | undefined;
    if (cur !== undefined && !(cur < t)) {
      throw Object.assign(new Error('The conditional request failed'), {
        name: 'ConditionalCheckFailedException',
      });
    }
    spendRow.lastNotifiedThreshold = t;
    return {};
  }
  return {};
});
vi.mock('../src/shared/ddb.js', () => ({ ddb: { send: (c: unknown) => ddbSend(c) } }));

const activityMock = vi.fn();
vi.mock('../src/shared/activity.js', () => ({
  recordActivity: (e: unknown) => activityMock(e),
}));
vi.mock('../src/shared/powertools.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  metrics: { addMetric: vi.fn(), publishStoredMetrics: vi.fn() },
  MetricUnit: { Count: 'Count' },
}));

const sentSubjects: string[] = [];
vi.mock('@aws-sdk/client-ses', () => ({
  SESClient: class {
    async send(cmd: { input: { Message: { Subject: { Data: string } } } }) {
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

// One verified Cognito user mapped to the principal, default prefs (floor 50).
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
    OldImage: marshall({ principal: PRINCIPAL, sk: SK, target: TARGET, period: '2026-05', spendUsd: oldSpend }),
    NewImage: marshall({ principal: PRINCIPAL, sk: SK, target: TARGET, period: '2026-05', spendUsd: newSpend }),
  },
});

describe('notify threshold emails for stale stream images', () => {
  beforeEach(() => {
    for (const k of Object.keys(spendRow)) delete spendRow[k];
    sentSubjects.length = 0;
    activityMock.mockClear();
  });

  it('sends the 80% email once when two meter writes past 80% share a batch', async () => {
    // Two back-to-back meter ADDs: $7.90 → $8.20 → $8.40 on a $10 deny budget.
    const event = {
      Records: [meterRecord(7.9, 8.2), meterRecord(8.2, 8.4)],
    } as unknown as DynamoDBStreamEvent;

    await handler(event);

    const eightyEmails = sentSubjects.filter((s) => s.includes('80% of your'));
    const warnings = activityMock.mock.calls.filter(
      ([e]) => (e as { type: string }).type === 'threshold.warning',
    );
    expect(spendRow.lastNotifiedThreshold).toBe(80);
    expect({ eightyPctEmails: eightyEmails, thresholdWarnings: warnings.length }).toEqual({
      eightyPctEmails: ['[BBG dev] 80% of your anthropic.claude-3-haiku budget used'],
      thresholdWarnings: 1,
    });
  });

  it('sends the 80% email once when a stale image past 80% arrives in a later batch', async () => {
    // The second meter write was imaged before notify latched 80%, but its
    // record is delivered in the next invocation.
    await handler({ Records: [meterRecord(7.9, 8.2)] } as unknown as DynamoDBStreamEvent);
    await handler({ Records: [meterRecord(8.2, 8.4)] } as unknown as DynamoDBStreamEvent);

    const eightyEmails = sentSubjects.filter((s) => s.includes('80% of your'));
    const warnings = activityMock.mock.calls.filter(
      ([e]) => (e as { type: string }).type === 'threshold.warning',
    );
    expect(spendRow.lastNotifiedThreshold).toBe(80);
    expect({ eightyPctEmails: eightyEmails, thresholdWarnings: warnings.length }).toEqual({
      eightyPctEmails: ['[BBG dev] 80% of your anthropic.claude-3-haiku budget used'],
      thresholdWarnings: 1,
    });
  });
});
