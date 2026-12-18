/**
 * notify across failed and retried stream batches: enforcement emails go to
 * each recipient once however often the stamp record is redelivered, a send
 * SES rejects for good is not retried, a failure after a threshold claim
 * gives the claim back to the value it replaced, a Cognito failure on a
 * stamp record fails the invocation, and an rpm deny on a rate-only budget
 * is announced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBStreamEvent } from 'aws-lambda';

process.env.BUDGETS_TABLE = 'Budgets';
process.env.RUNNING_SPEND_TABLE = 'RunningSpend';
process.env.USER_POOL_ID = 'test-pool';
process.env.NOTIFY_SENDER_ADDRESS = 'bbg@example.com';

const ARN = (u: string) => `arn:aws:iam::111122223333:user/${u}`;
const P = (u: string) => `principal#${ARN(u)}`;
const TARGET = 'model#anthropic.claude-3-haiku';
const POLICY_ARN = 'arn:aws:iam::111122223333:policy/bbg-deny-x';
const PERIOD = '2026-05';
const SK = `period#${PERIOD}#target#${TARGET}`;

// ---- in-memory tables ---------------------------------------------------
const spendRows = new Map<string, Record<string, unknown>>();
const budgets = new Map<string, Record<string, unknown>>();
const k = (principal: unknown, second: unknown) => `${String(principal)}|${String(second)}`;
const conditionFailed = () =>
  Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });

// Applies the update and condition forms notify writes to RunningSpend.
const ddbSend = vi.fn(async (cmd: unknown) => {
  if (cmd instanceof GetCommand) {
    const key = cmd.input.Key as { principal: string; sk?: string; target?: string };
    if (cmd.input.TableName === 'RunningSpend') {
      const row = spendRows.get(k(key.principal, key.sk));
      return { Item: row ? { ...row } : undefined };
    }
    const b = budgets.get(k(key.principal, key.target));
    return { Item: b ? { ...b } : undefined };
  }
  if (cmd instanceof UpdateCommand && cmd.input.TableName === 'RunningSpend') {
    const key = cmd.input.Key as { principal: string; sk: string };
    const row = spendRows.get(k(key.principal, key.sk)) ?? {};
    spendRows.set(k(key.principal, key.sk), row);
    const v = cmd.input.ExpressionAttributeValues ?? {};
    const cond = cmd.input.ConditionExpression;
    const expr = cmd.input.UpdateExpression ?? '';
    const latch = row.lastNotifiedThreshold as number | undefined;
    if (cond === 'attribute_not_exists(lastNotifiedThreshold) OR lastNotifiedThreshold < :t') {
      if (latch !== undefined && !(latch < (v[':t'] as number))) throw conditionFailed();
    } else if (cond === 'lastNotifiedThreshold = :t') {
      if (latch !== v[':t']) throw conditionFailed();
    } else if (cond === 'enforcementPolicyArn = :a') {
      if (row.enforcementPolicyArn !== v[':a']) throw conditionFailed();
    }
    const old = { ...row };
    const add = /^ADD (\w+) (:\w+)$/.exec(expr);
    if (add) {
      const set = new Set<string>((row[add[1]] as Set<string> | undefined) ?? []);
      for (const e of v[add[2]] as Set<string>) set.add(e);
      row[add[1]] = set;
    } else if (expr.startsWith('REMOVE ')) {
      for (const attr of expr.slice('REMOVE '.length).split(',')) delete row[attr.trim()];
    } else if (expr.startsWith('SET ')) {
      const [setPart, deletePart] = expr.slice('SET '.length).split(' DELETE ');
      for (const clause of setPart.split(',')) {
        const [attr, ph] = clause.split('=').map((s) => s.trim());
        row[attr] = v[ph];
      }
      if (deletePart) {
        const [attr, ph] = deletePart.trim().split(/\s+/);
        const set = new Set<string>((row[attr] as Set<string> | undefined) ?? []);
        for (const e of v[ph] as Set<string>) set.delete(e);
        if (set.size > 0) row[attr] = set;
        else delete row[attr];
      }
    }
    if (cmd.input.ReturnValues === 'UPDATED_OLD' && old.lastNotifiedThreshold !== undefined) {
      return { Attributes: { lastNotifiedThreshold: old.lastNotifiedThreshold } };
    }
    return {};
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

// ---- SES ----------------------------------------------------------------
const sent: { to: string; subject: string; body: string }[] = [];
/** Failures per `${to}|${subjectFragment}`: error name and remaining count (-1: always). */
const sesFailures = new Map<string, { name: string; left: number }>();
vi.mock('@aws-sdk/client-ses', () => ({
  SESClient: class {
    async send(cmd: {
      input: {
        Destination: { ToAddresses: string[] };
        Message: { Subject: { Data: string }; Body: { Text: { Data: string } } };
      };
    }) {
      const to = cmd.input.Destination.ToAddresses[0];
      const subject = cmd.input.Message.Subject.Data;
      for (const [rule, failure] of sesFailures) {
        const [ruleTo, fragment] = rule.split('|');
        if (ruleTo === to && subject.includes(fragment) && failure.left !== 0) {
          if (failure.left > 0) failure.left -= 1;
          throw Object.assign(new Error(`${failure.name} for ${to}`), { name: failure.name });
        }
      }
      sent.push({ to, subject, body: cmd.input.Message.Body.Text.Data });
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

// ---- Cognito ------------------------------------------------------------
let failListUsers = 0;
const user = (name: string, extra: { Name: string; Value: string }[] = []) => ({
  Username: `uuid-${name}`,
  Attributes: [
    { Name: 'email', Value: `${name}@example.com` },
    { Name: 'email_verified', Value: 'true' },
    ...extra,
  ],
});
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
        if (cmd._cmd === 'ListUsersInGroupCommand') {
          return { Users: [{ Username: 'uuid-bob' }, { Username: 'uuid-dave' }] };
        }
        if (cmd._cmd === 'ListUsersCommand') {
          if (failListUsers > 0) {
            failListUsers -= 1;
            throw Object.assign(new Error('Rate exceeded'), { name: 'TooManyRequestsException' });
          }
          return {
            Users: ['alice', 'carol', 'erin', 'frank']
              .map((n) => user(n, [{ Name: 'custom:iam_principal', Value: ARN(n) }]))
              .concat([
                user('bob', [{ Name: 'custom:notify_admin_watch', Value: 'true' }]),
                user('dave', [{ Name: 'custom:notify_admin_watch', Value: 'true' }]),
              ]),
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
const { recordActivity } = await import('../src/shared/activity.js');

const image = (who: string, spendUsd: number, extra: Record<string, unknown> = {}) => ({
  principal: P(who), sk: SK, target: TARGET, period: PERIOD, spendUsd, ...extra,
});
const rec = (seq: string, oldImage: object, newImage: object) => ({
  eventName: 'MODIFY' as const,
  dynamodb: { SequenceNumber: seq, OldImage: marshall(oldImage), NewImage: marshall(newImage) },
});
const batch = (...records: ReturnType<typeof rec>[]) =>
  ({ Records: records }) as unknown as DynamoDBStreamEvent;
const run = (e: DynamoDBStreamEvent) => handler(e).then(() => 'ok' as const, () => 'threw' as const);
const budget = (who: string, target: string, fields: Record<string, unknown>) =>
  budgets.set(k(P(who), target), { principal: P(who), target, action: 'deny', enabled: true, ...fields });
const seedRow = (who: string, row: Record<string, unknown>) => spendRows.set(k(P(who), SK), { ...row });
const to = (email: string, fragment: string) =>
  sent.filter((m) => m.to === email && m.subject.includes(fragment)).length;

// Each test runs 10 minutes after the previous one, inside the period, so
// notify's 5-minute Cognito cache is rebuilt per test.
let clock = Date.parse('2026-05-10T00:00:00Z');
beforeEach(() => {
  clock += 10 * 60 * 1000;
  vi.spyOn(Date, 'now').mockReturnValue(clock);
  spendRows.clear();
  budgets.clear();
  sent.length = 0;
  sesFailures.clear();
  failListUsers = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
});

const stampBatch = (seq: string) => {
  const stampNew = image('alice', 10, { lastNotifiedThreshold: 80, enforcementPolicyArn: POLICY_ARN });
  seedRow('alice', stampNew);
  return batch(rec(seq, image('alice', 10, { lastNotifiedThreshold: 80 }), stampNew));
};

describe('notify enforcement emails across redeliveries', () => {
  it('reaches each recipient once while one watcher send keeps being throttled', async () => {
    budget('alice', TARGET, { limitUsd: 10 });
    const b = stampBatch('100');
    sesFailures.set('dave@example.com|[admin] Enforcement', { name: 'Throttling', left: -1 });

    // The event source delivers the failing batch 1 + retryAttempts (3) times.
    const outcomes = [];
    for (let i = 0; i < 4; i++) outcomes.push(await run(b));

    expect(outcomes).toEqual(['threw', 'threw', 'threw', 'threw']);
    expect({
      alice: to('alice@example.com', 'Bedrock access blocked'),
      bob: to('bob@example.com', '[admin] Enforcement'),
      dave: to('dave@example.com', '[admin] Enforcement'),
    }).toEqual({ alice: 1, bob: 1, dave: 0 });
  });

  it('sends the throttled copy on a redelivery and then stops', async () => {
    budget('alice', TARGET, { limitUsd: 10 });
    const b = stampBatch('110');
    sesFailures.set('dave@example.com|[admin] Enforcement', { name: 'Throttling', left: 1 });

    expect([await run(b), await run(b), await run(b)]).toEqual(['threw', 'ok', 'ok']);
    expect({
      alice: to('alice@example.com', 'Bedrock access blocked'),
      bob: to('bob@example.com', '[admin] Enforcement'),
      dave: to('dave@example.com', '[admin] Enforcement'),
    }).toEqual({ alice: 1, bob: 1, dave: 1 });
  });

  it('sends nothing on a redelivery once the deny has been released', async () => {
    budget('alice', TARGET, { limitUsd: 10 });
    const b = stampBatch('115');
    sesFailures.set('dave@example.com|[admin] Enforcement', { name: 'Throttling', left: 1 });

    expect(await run(b)).toBe('threw');
    // An admin releases the deny before the stream redelivers the batch.
    delete spendRows.get(k(P('alice'), SK))!.enforcementPolicyArn;
    expect(await run(b)).toBe('ok');

    expect({
      alice: to('alice@example.com', 'Bedrock access blocked'),
      bob: to('bob@example.com', '[admin] Enforcement'),
      dave: to('dave@example.com', '[admin] Enforcement'),
    }).toEqual({ alice: 1, bob: 1, dave: 0 });
  });

  it('records sent copies by a hash, not the address', async () => {
    budget('alice', TARGET, { limitUsd: 10 });
    const b = stampBatch('117');
    sesFailures.set('dave@example.com|[admin] Enforcement', { name: 'Throttling', left: 1 });

    expect(await run(b)).toBe('threw');
    const entries = [...((spendRows.get(k(P('alice'), SK))!.enforcementNotifiedTo as Set<string>) ?? [])];
    expect(entries).toHaveLength(2);
    expect(entries.every((e) => /^117\|[0-9a-f]{16}$/.test(e))).toBe(true);
  });

  it('ignores a set entry that is not a recipient hash, so that recipient gets one send', async () => {
    budget('alice', TARGET, { limitUsd: 10 });
    const b = stampBatch('118');
    spendRows.get(k(P('alice'), SK))!.enforcementNotifiedTo = new Set(['118|bob@example.com']);

    expect(await run(b)).toBe('ok');
    expect({
      alice: to('alice@example.com', 'Bedrock access blocked'),
      bob: to('bob@example.com', '[admin] Enforcement'),
    }).toEqual({ alice: 1, bob: 1 });
  });

  it('drops the per-recipient entries once every copy has gone', async () => {
    budget('alice', TARGET, { limitUsd: 10 });
    const b = stampBatch('119');
    sesFailures.set('dave@example.com|[admin] Enforcement', { name: 'Throttling', left: 1 });

    expect([await run(b), await run(b)]).toEqual(['threw', 'ok']);
    const row = spendRows.get(k(P('alice'), SK))!;
    expect({ seq: row.enforcementNotifiedSeq, to: row.enforcementNotifiedTo }).toEqual({ seq: '119', to: undefined });
  });

  it('does not read the Budgets table for a metered write on a denied row', async () => {
    budget('alice', TARGET, { limitUsd: 10 });
    const denied = image('alice', 10, { enforcementPolicyArn: POLICY_ARN });
    seedRow('alice', denied);
    ddbSend.mockClear();

    expect(await run(batch(rec('160', denied, { ...denied, spendUsd: 10.2 })))).toBe('ok');
    const budgetReads = ddbSend.mock.calls.filter(
      ([c]) => c instanceof GetCommand && c.input.TableName === 'Budgets',
    );
    expect(budgetReads).toHaveLength(0);
  });

  it('announces an rpm deny on a row with no priced spend (an unpriced model)', async () => {
    budget('alice', TARGET, { limitUsd: 0, rpm: 5 });
    const stampNew = image('alice', 0, {
      enforcementPolicyArn: POLICY_ARN,
      enforcementReason: 'rpm',
      enforcementMetric: { value: 6, limit: 5, windowSeconds: 60 },
    });
    seedRow('alice', stampNew);

    expect(await run(batch(rec('170', image('alice', 0), stampNew)))).toBe('ok');
    expect(to('alice@example.com', 'Bedrock access blocked (rate limit)')).toBe(1);
  });

  it('records no threshold warning for a stamp record, on any delivery', async () => {
    budget('alice', TARGET, { limitUsd: 10 });
    const stampNew = image('alice', 6, {
      enforcementPolicyArn: POLICY_ARN,
      enforcementReason: 'rpm',
      enforcementMetric: { value: 6, limit: 5, windowSeconds: 60 },
    });
    seedRow('alice', stampNew);
    sesFailures.set('alice@example.com|Bedrock access blocked', { name: 'Throttling', left: 1 });
    sesFailures.set('bob@example.com|[admin] Enforcement', { name: 'Throttling', left: 1 });
    sesFailures.set('dave@example.com|[admin] Enforcement', { name: 'Throttling', left: 1 });
    const b = batch(rec('180', image('alice', 5.9), stampNew));
    vi.mocked(recordActivity).mockClear();

    expect([await run(b), await run(b)]).toEqual(['threw', 'ok']);
    const warnings = vi.mocked(recordActivity).mock.calls.filter(([a]) => a.type === 'threshold.warning');
    expect(warnings).toHaveLength(0);
    expect(to('alice@example.com', 'Bedrock access blocked (rate limit)')).toBe(1);
  });

  it('does not re-send either stamp when a release and re-stamp of the row share a retried batch', async () => {
    budget('alice', TARGET, { limitUsd: 10 });
    const stamped = image('alice', 10, { lastNotifiedThreshold: 80, enforcementPolicyArn: POLICY_ARN });
    const released = image('alice', 10, { lastNotifiedThreshold: 80 });
    // The row as stored after the batch: stamped again.
    seedRow('alice', stamped);
    sesFailures.set('dave@example.com|[admin] Enforcement', { name: 'Throttling', left: 1 });
    const b = batch(
      rec('200', released, stamped), // stamp S1; dave's copy is throttled
      rec('201', stamped, released), // admin release
      rec('202', released, stamped), // re-stamp S2, same deterministic policy ARN
    );

    expect([await run(b), await run(b)]).toEqual(['threw', 'ok']);
    expect({
      alice: to('alice@example.com', 'Bedrock access blocked'),
      bob: to('bob@example.com', '[admin] Enforcement'),
      dave: to('dave@example.com', '[admin] Enforcement'),
    }).toEqual({ alice: 2, bob: 2, dave: 1 });
    expect(spendRows.get(k(P('alice'), SK))?.enforcementNotifiedSeq).toBe('202');
  });

  it('keeps the second stamp\'s entries when both stamps of a release and re-stamp miss a recipient', async () => {
    budget('alice', TARGET, { limitUsd: 10 });
    const stamped = image('alice', 10, { lastNotifiedThreshold: 80, enforcementPolicyArn: POLICY_ARN });
    const released = image('alice', 10, { lastNotifiedThreshold: 80 });
    seedRow('alice', stamped);
    sesFailures.set('dave@example.com|[admin] Enforcement', { name: 'Throttling', left: 2 });
    const b = batch(rec('300', released, stamped), rec('301', stamped, released), rec('302', released, stamped));

    expect([await run(b), await run(b)]).toEqual(['threw', 'ok']);
    expect({
      alice: to('alice@example.com', 'Bedrock access blocked'),
      bob: to('bob@example.com', '[admin] Enforcement'),
      dave: to('dave@example.com', '[admin] Enforcement'),
    }).toEqual({ alice: 2, bob: 2, dave: 2 });
  });

  it('does not retry a watcher send SES rejects for good', async () => {
    budget('alice', TARGET, { limitUsd: 10 });
    const b = stampBatch('120');
    sesFailures.set('dave@example.com|[admin] Enforcement', { name: 'MessageRejected', left: -1 });

    expect([await run(b), await run(b)]).toEqual(['ok', 'ok']);
    expect({
      alice: to('alice@example.com', 'Bedrock access blocked'),
      bob: to('bob@example.com', '[admin] Enforcement'),
    }).toEqual({ alice: 1, bob: 1 });
  });

  it('fails the invocation when Cognito fails on the stamp record, and the retry sends the email', async () => {
    budget('alice', TARGET, { limitUsd: 10 });
    const b = stampBatch('130');
    failListUsers = 1;

    expect([await run(b), await run(b)]).toEqual(['threw', 'ok']);
    expect(to('alice@example.com', 'Bedrock access blocked')).toBe(1);
  });

  it('still handles the records after a failing stamp record in the same batch', async () => {
    budget('alice', TARGET, { limitUsd: 10 });
    budget('carol', TARGET, { limitUsd: 10 });
    const stamp = stampBatch('140').Records[0] as ReturnType<typeof rec>;
    seedRow('carol', image('carol', 8.2));
    sesFailures.set('alice@example.com|Bedrock access blocked', { name: 'Throttling', left: 1 });

    expect(await run(batch(stamp, rec('141', image('carol', 7.9), image('carol', 8.2))))).toBe('threw');
    expect(to('carol@example.com', '80% of your')).toBe(1);
  });

  it('announces an rpm deny on a rate-only budget (limitUsd 0)', async () => {
    budget('alice', TARGET, { limitUsd: 0, rpm: 5 });
    const stampNew = image('alice', 0.02, {
      enforcementPolicyArn: POLICY_ARN,
      enforcementReason: 'rpm',
      enforcementMetric: { value: 6, limit: 5, windowSeconds: 60 },
    });
    seedRow('alice', stampNew);

    expect(await run(batch(rec('150', image('alice', 0.01), stampNew)))).toBe('ok');
    expect(to('alice@example.com', 'Bedrock access blocked (rate limit)')).toBe(1);
    expect(to('bob@example.com', '[admin] Enforcement (rpm)')).toBe(1);
  });
});

describe('notify threshold claim after a failure', () => {
  it('sends the 80% email on the next update when Cognito fails on the crossing record', async () => {
    budget('carol', TARGET, { limitUsd: 10 });
    seedRow('carol', image('carol', 8.2));
    failListUsers = 1;

    await run(batch(rec('200', image('carol', 7.9), image('carol', 8.2))));
    expect(spendRows.get(k(P('carol'), SK))?.lastNotifiedThreshold).toBeUndefined();
    await run(batch(rec('201', image('carol', 8.2), image('carol', 8.4))));

    expect(to('carol@example.com', '80% of your')).toBe(1);
  });

  it('records one threshold.warning when the first 80% send fails and the next update sends it', async () => {
    budget('carol', TARGET, { limitUsd: 10 });
    seedRow('carol', image('carol', 8.2));
    sesFailures.set('carol@example.com|80% of your', { name: 'Throttling', left: 1 });
    vi.mocked(recordActivity).mockClear();

    await run(batch(rec('210', image('carol', 7.9), image('carol', 8.2))));
    await run(batch(rec('211', image('carol', 8.2), image('carol', 8.4))));

    const warnings = vi.mocked(recordActivity).mock.calls.filter(([a]) => a.type === 'threshold.warning');
    expect({ email: to('carol@example.com', '80% of your'), warnings: warnings.length }).toEqual({
      email: 1,
      warnings: 1,
    });
  });

  it('records the crossing once and keeps the claim when SES rejects the 80% email for good', async () => {
    budget('carol', TARGET, { limitUsd: 10 });
    seedRow('carol', image('carol', 8.2));
    sesFailures.set('carol@example.com|80% of your', { name: 'MessageRejected', left: -1 });
    vi.mocked(recordActivity).mockClear();

    await run(batch(rec('220', image('carol', 7.9), image('carol', 8.2))));
    await run(batch(rec('221', image('carol', 8.2), image('carol', 8.4))));

    const warnings = vi.mocked(recordActivity).mock.calls.filter(([a]) => a.type === 'threshold.warning');
    expect({
      email: to('carol@example.com', '80% of your'),
      warnings: warnings.length,
      latch: spendRows.get(k(P('carol'), SK))?.lastNotifiedThreshold,
    }).toEqual({ email: 0, warnings: 1, latch: 80 });
  });

  it('gives a failed 80% claim back to the 50% it replaced, not to the image the record carried', async () => {
    // Two meter writes land before notify runs, so neither image carries a
    // latch; alice's enforcement email fails in the same batch, so the batch
    // is retried.
    budget('erin', TARGET, { limitUsd: 10 });
    budget('alice', TARGET, { limitUsd: 10 });
    seedRow('erin', image('erin', 8.5));
    const stamp = stampBatch('300').Records[0] as ReturnType<typeof rec>;
    sesFailures.set('erin@example.com|80% of your', { name: 'Throttling', left: 1 });
    sesFailures.set('alice@example.com|Bedrock access blocked', { name: 'Throttling', left: 1 });
    const b = batch(
      rec('301', image('erin', 4.0), image('erin', 6.0)),
      rec('302', image('erin', 6.0), image('erin', 8.5)),
      stamp,
    );

    expect(await run(b)).toBe('threw');
    expect(spendRows.get(k(P('erin'), SK))?.lastNotifiedThreshold).toBe(50);
    expect(await run(b)).toBe('ok');

    expect({
      fifty: to('erin@example.com', '50% of your'),
      eighty: to('erin@example.com', '80% of your'),
    }).toEqual({ fifty: 1, eighty: 1 });
  });
});
