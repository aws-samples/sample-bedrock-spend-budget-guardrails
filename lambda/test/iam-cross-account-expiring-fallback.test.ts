import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';

// Env must be set BEFORE the module is imported — it creates its STS and IAM
// clients at load time.
process.env.AWS_REGION = 'us-east-1';
delete process.env.AWS_ACCOUNT_ID;

const stsMock = mockClient(STSClient);

const { iamForAccount } = await import('../src/shared/iam-cross-account.js');

const T0 = Date.UTC(2025, 0, 1, 12, 0, 0);
const ONE_HOUR_MS = 60 * 60 * 1000;

const credentials = (token: string, expiration: number) => ({
  Credentials: {
    AccessKeyId: `AKIA${token}`,
    SecretAccessKey: `secret-${token}`,
    SessionToken: `session-${token}`,
    Expiration: new Date(expiration),
  },
});

const accessDenied = () =>
  Object.assign(new Error('User is not authorized to perform: sts:AssumeRole'), { name: 'AccessDenied' });

// Caches a client for `accountId` whose credentials expire at T0 + 1h; every
// later AssumeRole fails with AccessDenied.
const cacheClientThenFailRefresh = async (accountId: string) => {
  vi.setSystemTime(T0);
  stsMock.on(AssumeRoleCommand).resolvesOnce(credentials('FIRST', T0 + ONE_HOUR_MS)).rejects(accessDenied());
  const cached = await iamForAccount(accountId);
  return { cached, expiresAt: T0 + ONE_HOUR_MS };
};

describe('iamForAccount refresh fallback', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    stsMock.reset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps serving the cached client when a refresh fails with minutes of credentials left', async () => {
    const { cached, expiresAt } = await cacheClientThenFailRefresh('111111111111');

    // Inside the 5-minute refresh window, 4 minutes before expiry.
    vi.setSystemTime(expiresAt - 4 * 60 * 1000);
    await expect(iamForAccount('111111111111')).resolves.toBe(cached);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
  });

  it('surfaces the refresh error instead of cached credentials that are about to expire', async () => {
    const { cached, expiresAt } = await cacheClientThenFailRefresh('222222222222');

    // 1 ms before the cached session expires: any IAM call made with it would
    // fail with ExpiredToken, so the AssumeRole error is returned instead.
    vi.setSystemTime(expiresAt - 1);
    const outcome = await iamForAccount('222222222222').then(
      (client) => (client === cached ? 'resolved with the cached client' : 'resolved with a new client'),
      (err: Error) => `rejected: ${err.name}`,
    );
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
    expect(outcome).toBe('rejected: AccessDenied');
  });
});
