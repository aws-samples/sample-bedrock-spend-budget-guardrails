/**
 * notify — an SES failure on one copy of the enforcement email.
 *
 * The "Bedrock access blocked" email and its admin-watch copies are sent on
 * the stream record whose OldImage has no `enforcementPolicyArn` and whose
 * NewImage has one. Every later record on the row carries the ARN in its
 * OldImage, so that record is the only chance to send them.
 *
 * Contract under test:
 *   - a failed send to the blocked user doesn't stop the admin-watch copies
 *   - the invocation fails, so the stream event source redelivers the record
 *   - once SES accepts the send again, the redelivered record mails the user
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBStreamEvent } from 'aws-lambda';

// notify does not announce a stamp in a period that has ended, so the
// clock is pinned inside the test period.
vi.useFakeTimers({ toFake: ['Date'] });
vi.setSystemTime(new Date('2026-05-15T12:00:00Z'));

process.env.BUDGETS_TABLE = 'Budgets';
process.env.RUNNING_SPEND_TABLE = 'RunningSpend';
process.env.USER_POOL_ID = 'test-pool';
process.env.NOTIFY_SENDER_ADDRESS = 'bbg@example.com';

const ALICE = 'principal#arn:aws:iam::111122223333:user/alice';
const TARGET = 'model#anthropic.claude-3-haiku';
const SK = `2026-05#${TARGET}`;
const POLICY_ARN = 'arn:aws:iam::111122223333:policy/bbg-deny-alice-haiku';

const ddbSend = vi.fn(async (cmd: unknown) => {
  if (cmd instanceof GetCommand) {
    const principal = (cmd.input.Key as { principal: string }).principal;
    return {
      Item: { principal, target: TARGET, limitUsd: 10, action: 'deny', enabled: true },
    };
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

// SES fake: `failuresFor[address]` is the number of upcoming sends to that
// address that SES rejects before it starts accepting them again.
const sent: { to: string; subject: string }[] = [];
const failuresFor: Record<string, number> = {};
vi.mock('@aws-sdk/client-ses', () => ({
  SESClient: class {
    async send(cmd: {
      input: { Destination: { ToAddresses: string[] }; Message: { Subject: { Data: string } } };
    }) {
      const to = cmd.input.Destination.ToAddresses[0];
      if ((failuresFor[to] ?? 0) > 0) {
        failuresFor[to] -= 1;
        const err = new Error('Maximum sending rate exceeded.');
        err.name = 'Throttling';
        throw err;
      }
      sent.push({ to, subject: cmd.input.Message.Subject.Data });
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

// alice is mapped to the breached principal (default prefs: enforcement
// emails on); bob is an Admin subscribed to admin-watch.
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
        if (cmd._cmd === 'ListUsersInGroupCommand') return { Users: [{ Username: 'uuid-bob' }] };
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
              {
                Username: 'uuid-bob',
                Attributes: [
                  { Name: 'email', Value: 'bob@example.com' },
                  { Name: 'email_verified', Value: 'true' },
                  { Name: 'custom:notify_admin_watch', Value: 'true' },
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

const row = (spendUsd: number, extra: Record<string, unknown> = {}) => ({
  principal: ALICE,
  sk: SK,
  target: TARGET,
  period: '2026-05',
  spendUsd,
  lastNotifiedThreshold: 80,
  ...extra,
});

const one = (oldImage: object, newImage: object): DynamoDBStreamEvent =>
  ({
    Records: [
      {
        eventName: 'MODIFY',
        dynamodb: { OldImage: marshall(oldImage), NewImage: marshall(newImage) },
      },
    ],
  }) as unknown as DynamoDBStreamEvent;

// Enforcement stamps alice's row at 100% of the budget.
const stampBatch = one(row(10), row(10, { enforcementPolicyArn: POLICY_ARN }));
// A later meter write on the same (already-denied) row.
const laterBatch = one(
  row(10, { enforcementPolicyArn: POLICY_ARN }),
  row(10.5, { enforcementPolicyArn: POLICY_ARN }),
);

/** Run one invocation; returns the error it failed with, if any. */
const invoke = async (batch: DynamoDBStreamEvent): Promise<Error | undefined> => {
  try {
    await handler(batch);
    return undefined;
  } catch (err) {
    return err as Error;
  }
};

const userBlockedEmails = () =>
  sent.filter((m) => m.subject.includes('Bedrock access blocked')).map((m) => m.to);
const adminWatchEmails = () =>
  sent.filter((m) => m.subject.includes('[admin] Enforcement')).map((m) => m.to);

describe('notify enforcement email when SES rejects one copy', () => {
  beforeEach(() => {
    sent.length = 0;
    for (const k of Object.keys(failuresFor)) delete failuresFor[k];
  });

  it('emails the admin watcher and fails the invocation when the user-self send is rejected', async () => {
    failuresFor['alice@example.com'] = 1;

    const err = await invoke(stampBatch);

    expect(adminWatchEmails()).toEqual(['bob@example.com']);
    expect(userBlockedEmails()).toEqual([]);
    expect(err?.message).toContain('Maximum sending rate exceeded.');
  });

  it('emails the blocked user when the stream redelivers the record after a rejected send', async () => {
    failuresFor['alice@example.com'] = 1;

    expect(await invoke(stampBatch)).toBeInstanceOf(Error);
    await handler(stampBatch);
    await handler(laterBatch);

    expect(userBlockedEmails()).toEqual(['alice@example.com']);
    expect(adminWatchEmails()).toContain('bob@example.com');
  });

  it('still emails the blocked user when the admin-watch send is rejected', async () => {
    failuresFor['bob@example.com'] = 1;

    const err = await invoke(stampBatch);

    expect(userBlockedEmails()).toEqual(['alice@example.com']);
    expect(err).toBeInstanceOf(Error);
  });
});

