import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { mockClient } from 'aws-sdk-client-mock';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

process.env.AWS_ACCOUNT_ID = '111122223333';

const stsMock = mockClient(STSClient);

const { iamForAccount } = await import('../src/shared/iam-cross-account.js');

const MEMBER_ACCOUNT = '444455556666';
const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

// Resolves with the promise's value, or with TIMED_OUT if it is still pending
// after `ms` of real (unfaked) time.
const TIMED_OUT = Symbol('timed out');
const settleWithin = <T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> =>
  Promise.race([p, new Promise<typeof TIMED_OUT>((resolve) => setTimeout(() => resolve(TIMED_OUT), ms))]);

describe('iamForAccount early refresh', () => {
  beforeAll(() => {
    // Only Date is faked so the real setTimeout above still bounds the wait.
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterAll(() => {
    vi.useRealTimers();
    stsMock.restore();
  });

  it('serves the still-valid cached client while the early refresh AssumeRole is outstanding', async () => {
    const t0 = Date.UTC(2025, 0, 1, 12, 0, 0);
    vi.setSystemTime(t0);
    stsMock.on(AssumeRoleCommand).resolvesOnce({
      Credentials: {
        AccessKeyId: 'AKIA_FIRST',
        SecretAccessKey: 'secret',
        SessionToken: 'token',
        Expiration: new Date(t0 + HOUR_MS),
      },
    });

    const first = await iamForAccount(MEMBER_ACCOUNT);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(1);

    // Four minutes before expiry: inside the 5-minute refresh window, with the
    // cached credentials still valid, and the refresh AssumeRole never answers.
    vi.setSystemTime(t0 + HOUR_MS - 4 * MINUTE_MS);
    stsMock.on(AssumeRoleCommand).callsFake(() => new Promise<never>(() => {}));

    const during = await settleWithin(iamForAccount(MEMBER_ACCOUNT), 500);
    const again = await settleWithin(iamForAccount(MEMBER_ACCOUNT), 500);

    // One refresh is started and shared; both callers get the cached client.
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
    expect(during, 'iamForAccount still pending on the refresh AssumeRole after 500 ms').not.toBe(TIMED_OUT);
    expect(again, 'iamForAccount still pending on the refresh AssumeRole after 500 ms').not.toBe(TIMED_OUT);
    expect(during === first, 'returned the cached client').toBe(true);
    expect(again === first, 'returned the cached client').toBe(true);
  });

  it('retries on the next call after a background refresh fails past the cached expiry', async () => {
    const account = '777788889999';
    const t0 = Date.UTC(2025, 0, 2, 12, 0, 0);
    vi.setSystemTime(t0);
    const credentials = (accessKeyId: string, expiresAt: number) => ({
      Credentials: {
        AccessKeyId: accessKeyId,
        SecretAccessKey: 'secret',
        SessionToken: 'token',
        Expiration: new Date(expiresAt),
      },
    });
    let rejectRefresh: ((err: Error) => void) | undefined;
    let calls = 0;
    stsMock.reset();
    stsMock.on(AssumeRoleCommand).callsFake(() => {
      calls += 1;
      if (calls === 1) return Promise.resolve(credentials('AKIA_FIRST', t0 + HOUR_MS));
      if (calls === 2) {
        return new Promise<never>((_resolve, reject) => {
          rejectRefresh = reject;
        });
      }
      return Promise.resolve(credentials('AKIA_SECOND', t0 + 2 * HOUR_MS));
    });

    const first = await iamForAccount(account);

    vi.setSystemTime(t0 + HOUR_MS - 4 * MINUTE_MS);
    const during = await settleWithin(iamForAccount(account), 500);
    expect(during === first, 'returned the cached client').toBe(true);
    await vi.waitFor(() => expect(rejectRefresh).toBeDefined());

    // The refresh fails only after the cached credentials have expired.
    vi.setSystemTime(t0 + HOUR_MS + MINUTE_MS);
    rejectRefresh?.(new Error('Throttling'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const after = await settleWithin(iamForAccount(account), 500);
    expect(after).not.toBe(TIMED_OUT);
    expect(after === first, 'returned a refreshed client').toBe(false);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(3);
  });
});
