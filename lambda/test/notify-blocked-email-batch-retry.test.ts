/**
 * notify — the "Bedrock access blocked" email goes out once per enforcement,
 * even when the stream batch that carried the enforcement stamp is retried.
 *
 * The notify event source (enforcement-stack.ts) batches up to 25 records,
 * runs with a 30 s timeout and retries a failed batch up to 3 times
 * (bisectBatchOnError). A batch that times out after notify has already
 * handled the enforcement-stamp record (OldImage without
 * `enforcementPolicyArn`, NewImage with it) is delivered again with the same
 * images. Enforcement fires once, so the user and every admin watcher must
 * receive the blocked email once, not once per delivery of the batch.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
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
const CAROL = 'principal#arn:aws:iam::111122223333:user/carol';
const TARGET = 'model#anthropic.claude-3-haiku';
const SK = `2026-05#${TARGET}`;
const POLICY_ARN = 'arn:aws:iam::111122223333:policy/bbg-deny-alice-haiku';

// While `stallCarolBudget` is set, the Budgets read for carol's row never
// settles: this stands in for a slow downstream call that keeps the
// invocation running until Lambda's timeout cuts it off.
let stallCarolBudget = false;

// RunningSpend rows as stored in the table, keyed by `principal|sk`. Reads
// return the stored row; `SET a = :x, ...` updates are applied to it.
const spendRows = new Map<string, Record<string, unknown>>();
const rowKey = (key: unknown): string => {
  const k = key as { principal: string; sk: string };
  return `${k.principal}|${k.sk}`;
};

const ddbSend = vi.fn(async (cmd: unknown) => {
  if (cmd instanceof GetCommand) {
    if (cmd.input.TableName === 'RunningSpend') {
      const item = spendRows.get(rowKey(cmd.input.Key));
      return { Item: item ? { ...item } : undefined };
    }
    const principal = (cmd.input.Key as { principal: string }).principal;
    if (principal === CAROL && stallCarolBudget) return new Promise<never>(() => {});
    return {
      Item: { principal, target: TARGET, limitUsd: 10, action: 'deny', enabled: true },
    };
  }
  if (cmd instanceof UpdateCommand && cmd.input.TableName === 'RunningSpend') {
    const item = spendRows.get(rowKey(cmd.input.Key));
    const values = cmd.input.ExpressionAttributeValues ?? {};
    const expr = cmd.input.UpdateExpression ?? '';
    if (item && expr.startsWith('SET ')) {
      for (const clause of expr.slice('SET '.length).split(/ (?:REMOVE|DELETE) /)[0].split(',')) {
        const [attr, placeholder] = clause.split('=').map((part) => part.trim());
        item[attr] = values[placeholder];
      }
    }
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

const sent: { to: string; subject: string }[] = [];
vi.mock('@aws-sdk/client-ses', () => ({
  SESClient: class {
    async send(cmd: {
      input: { Destination: { ToAddresses: string[] }; Message: { Subject: { Data: string } } };
    }) {
      sent.push({
        to: cmd.input.Destination.ToAddresses[0],
        subject: cmd.input.Message.Subject.Data,
      });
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

const row = (principal: string, spendUsd: number, extra: Record<string, unknown> = {}) => ({
  principal,
  sk: SK,
  target: TARGET,
  period: '2026-05',
  spendUsd,
  ...extra,
});

// The batch: enforcement stamps alice's row at 100%, then a meter write on
// carol's row lands in the same batch.
const batch = {
  Records: [
    {
      eventName: 'MODIFY' as const,
      dynamodb: {
        SequenceNumber: '100000000000000000001',
        OldImage: marshall(row(ALICE, 10, { lastNotifiedThreshold: 80 })),
        NewImage: marshall(
          row(ALICE, 10, { lastNotifiedThreshold: 80, enforcementPolicyArn: POLICY_ARN }),
        ),
      },
    },
    {
      eventName: 'MODIFY' as const,
      dynamodb: {
        SequenceNumber: '100000000000000000002',
        OldImage: marshall(row(CAROL, 1)),
        NewImage: marshall(row(CAROL, 2)),
      },
    },
  ],
} as unknown as DynamoDBStreamEvent;

/** Run one invocation; give up after `timeoutMs` the way Lambda's timeout does. */
const invoke = async (timeoutMs: number): Promise<'returned' | 'timed out'> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timed out'>((resolve) => {
    timer = setTimeout(() => resolve('timed out'), timeoutMs);
  });
  try {
    return await Promise.race([handler(batch).then(() => 'returned' as const), timeout]);
  } finally {
    clearTimeout(timer);
  }
};

describe('notify blocked email across a retried stream batch', () => {
  beforeEach(() => {
    sent.length = 0;
    stallCarolBudget = false;
    spendRows.clear();
    for (const record of batch.Records) {
      const item = unmarshall(record.dynamodb!.NewImage as never) as Record<string, unknown>;
      spendRows.set(rowKey(item), item);
    }
  });

  it('sends the blocked email once when the batch that carried the stamp is retried', async () => {
    // First delivery: alice's stamp is handled, then carol's record stalls
    // and the invocation times out, so the event source retries the batch.
    stallCarolBudget = true;
    expect(await invoke(200)).toBe('timed out');

    // Retry delivery of the same batch, which now completes.
    stallCarolBudget = false;
    expect(await invoke(2000)).toBe('returned');

    const blocked = sent.filter((m) => m.subject.includes('Bedrock access blocked'));
    const adminWatch = sent.filter((m) => m.subject.includes('[admin] Enforcement'));
    expect({
      userBlockedEmails: blocked.map((m) => m.to),
      adminWatchEmails: adminWatch.map((m) => m.to),
    }).toEqual({
      userBlockedEmails: ['alice@example.com'],
      adminWatchEmails: ['bob@example.com'],
    });
  });
});

