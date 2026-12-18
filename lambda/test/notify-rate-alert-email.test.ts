/**
 * notify — the alert email for an alert budget's rpm/tpm breach. Enforcement
 * marks the spend row (rateAlertReason + rateAlertMetric) instead of
 * denying. notify claims rateAlertNotified before it sends, sends one email
 * per row, and gives the claim back when the send fails for a reason a retry
 * can fix, so the row's next metered write tries again.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBStreamEvent } from 'aws-lambda';

process.env.BUDGETS_TABLE = 'Budgets';
process.env.RUNNING_SPEND_TABLE = 'RunningSpend';
process.env.USER_POOL_ID = 'test-pool';
process.env.NOTIFY_SENDER_ADDRESS = 'bbg@example.com';
process.env.NOTIFY_OPS_FALLBACK_ADDRESS = 'ops@example.com';

const ALICE = 'principal#arn:aws:iam::111122223333:user/alice';
const BOB = 'principal#arn:aws:iam::111122223333:user/bob';
const CAROL = 'principal#arn:aws:iam::111122223333:user/carol';
const TARGET = 'model#anthropic.claude-3-haiku';
const PERIOD = '2026-05';
const SK = `${PERIOD}#${TARGET}`;
vi.useFakeTimers({ toFake: ['Date'] });
vi.setSystemTime(new Date('2026-05-15T12:00:00Z'));

// In-memory spend rows, keyed by principal. notify's conditional writes on
// rateAlertNotified are honoured the way DynamoDB would.
const rows = new Map<string, Record<string, unknown>>();
const conditionFailed = () =>
  Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
const updates: string[] = [];
const ddbSend = vi.fn(async (cmd: unknown) => {
  if (cmd instanceof GetCommand) {
    if (cmd.input.TableName === 'Budgets' && cmd.input.Key?.target === TARGET) {
      const principal = String(cmd.input.Key?.principal);
      return { Item: { principal, target: TARGET, limitUsd: 10, action: 'alert', enabled: true, rpm: 2 } };
    }
    return {};
  }
  if (cmd instanceof UpdateCommand) {
    const { UpdateExpression, ConditionExpression } = cmd.input;
    const row = rows.get(String(cmd.input.Key?.principal)) ?? {};
    updates.push(String(UpdateExpression));
    if (UpdateExpression === 'SET rateAlertNotified = :t') {
      // Evaluate the condition the code sends, like DynamoDB would.
      const cond = String(ConditionExpression);
      expect(cond).toContain('attribute_exists(rateAlertReason) AND attribute_not_exists(rateAlertNotified)');
      if (!row.rateAlertReason || row.rateAlertNotified) throw conditionFailed();
      if (cond.includes('attribute_not_exists(enforcementPolicyArn)') && row.enforcementPolicyArn) throw conditionFailed();
      row.rateAlertNotified = true;
      return cmd.input.ReturnValues === 'ALL_NEW' ? { Attributes: { ...row } } : {};
    }
    if (UpdateExpression === 'REMOVE rateAlertNotified') {
      if (row.rateAlertNotified !== true) throw conditionFailed();
      delete row.rateAlertNotified;
      return {};
    }
    return {};
  }
  return {};
});
vi.mock('../src/shared/ddb.js', () => ({ ddb: { send: (c: unknown) => ddbSend(c) } }));
vi.mock('../src/shared/activity.js', () => ({ recordActivity: vi.fn() }));
const { addMetricMock } = vi.hoisted(() => ({ addMetricMock: vi.fn() }));
vi.mock('../src/shared/powertools.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  metrics: { addMetric: addMetricMock, publishStoredMetrics: vi.fn() },
  MetricUnit: { Count: 'Count' },
}));

interface Sent {
  to: string;
  subject: string;
  body: string;
}
const sent: Sent[] = [];
let nextSendError: Error | undefined;
vi.mock('@aws-sdk/client-ses', () => ({
  SESClient: class {
    async send(cmd: {
      input: { Destination: { ToAddresses: string[] }; Message: { Subject: { Data: string }; Body: { Text: { Data: string } } } };
    }) {
      if (nextSendError) {
        const err = nextSendError;
        nextSendError = undefined;
        throw err;
      }
      sent.push({
        to: cmd.input.Destination.ToAddresses[0],
        subject: cmd.input.Message.Subject.Data,
        body: cmd.input.Message.Body.Text.Data,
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

vi.mock('@aws-sdk/client-cognito-identity-provider', () => {
  const mk = (name: string) =>
    class {
      _cmd = name;
      input: unknown;
      constructor(input: unknown) {
        this.input = input;
      }
    };
  const user = (name: string, extra: { Name: string; Value: string }[] = []) => ({
    Username: `uuid-${name}`,
    Attributes: [
      { Name: 'email', Value: `${name}@example.com` },
      { Name: 'email_verified', Value: 'true' },
      { Name: 'custom:iam_principal', Value: `arn:aws:iam::111122223333:user/${name}` },
      ...extra,
    ],
  });
  return {
    CognitoIdentityProviderClient: class {
      async send(cmd: { _cmd: string }) {
        if (cmd._cmd === 'ListUsersInGroupCommand') return { Users: [] };
        if (cmd._cmd === 'ListUsersCommand') {
          // bob opted out of every budget-warning email; carol has no account.
          return { Users: [user('alice'), user('bob', [{ Name: 'custom:notify_pct_floor', Value: '101' }])] };
        }
        return {};
      }
    },
    ListUsersCommand: mk('ListUsersCommand'),
    ListUsersInGroupCommand: mk('ListUsersInGroupCommand'),
  };
});

const { handler } = await import('../src/notify/index.js');

const MARK = { rateAlertReason: 'rpm', rateAlertMetric: { value: 5, limit: 2, windowSeconds: 60 } };

/** The stream record of enforcement's marker write on `principal`'s row. */
const markRecord = (principal: string, mark: Record<string, unknown> = MARK) => {
  const base = { principal, sk: SK, target: TARGET, period: PERIOD, spendUsd: 0.02 };
  rows.set(principal, { ...base, ...mark });
  return {
    eventName: 'MODIFY' as const,
    dynamodb: {
      OldImage: marshall(base),
      NewImage: marshall({ ...base, ...mark }, { removeUndefinedValues: true }),
    },
  };
};

/** A later metered write on a row that already carries the marker. */
const meterRecord = (principal: string) => {
  const row = rows.get(principal)!;
  return {
    eventName: 'MODIFY' as const,
    dynamodb: {
      OldImage: marshall(row, { removeUndefinedValues: true }),
      NewImage: marshall({ ...row, spendUsd: Number(row.spendUsd) + 0.01 }, { removeUndefinedValues: true }),
    },
  };
};

const run = (records: unknown[]) => handler({ Records: records } as unknown as DynamoDBStreamEvent);
const metricNames = () => addMetricMock.mock.calls.map(([name]) => String(name));

describe('notify rate alert email (alert budget, rpm/tpm reached, no deny)', () => {
  beforeEach(() => {
    rows.clear();
    sent.length = 0;
    updates.length = 0;
    nextSendError = undefined;
    addMetricMock.mockReset();
  });

  it('emails the mapped user once, saying no deny was attached', async () => {
    await run([markRecord(ALICE)]);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('alice@example.com');
    expect(sent[0].subject).toBe('[BBG dev] Bedrock rate limit reached (alert only): anthropic.claude-3-haiku');
    expect(sent[0].body).toContain('Requests: 5 in the last 60s');
    expect(sent[0].body).toContain('Limit:    2 in the same window');
    expect(sent[0].body).toContain('attaches no deny policy');
    expect(rows.get(ALICE)!.rateAlertNotified).toBe(true);

    // The row's later metered writes carry the claim and send nothing more.
    await run([meterRecord(ALICE), meterRecord(ALICE)]);
    expect(sent).toHaveLength(1);
  });

  it('uses the token wording for a tpm breach', async () => {
    await run([markRecord(ALICE, { rateAlertReason: 'tpm', rateAlertMetric: { value: 900, limit: 500, windowSeconds: 300 } })]);
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain('Bedrock token rate reached (alert only)');
    expect(sent[0].body).toContain('Tokens:   900 in the last 300s (input + output combined)');
  });

  it('sends once when two records of the same row race for the claim', async () => {
    const first = markRecord(ALICE);
    await run([first, first]);
    expect(sent).toHaveLength(1);
  });

  it('gives the claim back after a send a retry can fix, and sends on the next write', async () => {
    nextSendError = Object.assign(new Error('Maximum sending rate exceeded'), { name: 'Throttling' });
    await expect(run([markRecord(ALICE)])).resolves.toBeUndefined();
    expect(sent).toEqual([]);
    expect(rows.get(ALICE)!.rateAlertNotified).toBeUndefined();
    expect(metricNames()).toContain('NotifyError');

    await run([meterRecord(ALICE)]);
    expect(sent).toHaveLength(1);
    expect(rows.get(ALICE)!.rateAlertNotified).toBe(true);
  });

  it('keeps the claim when SES rejects the address for good', async () => {
    nextSendError = Object.assign(new Error('Email address is not verified'), { name: 'MessageRejected' });
    await run([markRecord(ALICE)]);
    expect(rows.get(ALICE)!.rateAlertNotified).toBe(true);
    await run([meterRecord(ALICE)]);
    expect(sent).toEqual([]);
  });

  it('skips a user who opted out of budget-warning emails', async () => {
    await run([markRecord(BOB)]);
    expect(sent).toEqual([]);
    expect(metricNames()).toContain('NotifyOptedOut');
  });

  it('routes an unmapped principal to the ops fallback mailbox', async () => {
    await run([markRecord(CAROL)]);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('ops@example.com');
    expect(sent[0].subject).toContain('[ops] Bedrock rate limit reached (alert only)');
    expect(sent[0].body).toContain(CAROL);
  });

  it("skips the stream record of notify's own claim write", async () => {
    const before = { principal: ALICE, sk: SK, target: TARGET, period: PERIOD, spendUsd: 0.02, ...MARK };
    rows.set(ALICE, { ...before, rateAlertNotified: true });
    ddbSend.mockClear();
    await run([
      {
        eventName: 'MODIFY',
        dynamodb: { OldImage: marshall(before), NewImage: marshall({ ...before, rateAlertNotified: true }) },
      },
    ]);
    expect(ddbSend).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it('sends no alert for a record whose row another budget has denied', async () => {
    const deny = 'arn:aws:iam::111122223333:policy/bbg-deny-abc-2026-05';
    const base = { principal: ALICE, sk: SK, target: TARGET, period: PERIOD, spendUsd: 0.02, ...MARK };
    rows.set(ALICE, { ...base, enforcementPolicyArn: deny });
    await run([
      {
        eventName: 'MODIFY',
        dynamodb: {
          OldImage: marshall({ ...base, enforcementPolicyArn: deny }),
          NewImage: marshall({ ...base, enforcementPolicyArn: deny, spendUsd: 0.03 }),
        },
      },
    ]);
    expect(sent.filter((m) => m.subject.includes('alert only'))).toEqual([]);
    // The claim is taken, so the alert is dropped, not sent later.
    expect(rows.get(ALICE)!.rateAlertNotified).toBe(true);
  });

  it('sends no alert when the deny lands on the live row after the record was written', async () => {
    const record = markRecord(ALICE);
    // The record's image predates the deny; the live row has it.
    rows.get(ALICE)!.enforcementPolicyArn = 'arn:aws:iam::111122223333:policy/bbg-deny-abc-2026-05';
    await run([record]);
    expect(sent.filter((m) => m.subject.includes('alert only'))).toEqual([]);
    expect(rows.get(ALICE)!.rateAlertNotified).toBe(true);
  });

  it('does not send the dropped alert when the deny is released later', async () => {
    const deny = 'arn:aws:iam::111122223333:policy/bbg-deny-abc-2026-05';
    const record = markRecord(ALICE);
    rows.get(ALICE)!.enforcementPolicyArn = deny;
    await run([record]);
    // The release clears the stamp: a MODIFY record whose new image has the
    // marker, the claim, and no stamp.
    const denied = { ...rows.get(ALICE)! };
    delete rows.get(ALICE)!.enforcementPolicyArn;
    const released = { ...rows.get(ALICE)! };
    await run([
      {
        eventName: 'MODIFY',
        dynamodb: {
          OldImage: marshall(denied, { removeUndefinedValues: true }),
          NewImage: marshall(released, { removeUndefinedValues: true }),
        },
      },
      meterRecord(ALICE),
    ]);
    expect(sent.filter((m) => m.subject.includes('alert only'))).toEqual([]);
  });

  it('sends nothing for a row with no marker', async () => {
    const base = { principal: ALICE, sk: SK, target: TARGET, period: PERIOD, spendUsd: 0.02 };
    rows.set(ALICE, base);
    await run([meterRecord(ALICE)]);
    expect(updates.filter((u) => u.includes('rateAlertNotified'))).toEqual([]);
    expect(sent).toEqual([]);
  });
});
