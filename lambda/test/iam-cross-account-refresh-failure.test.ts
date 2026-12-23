import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.AWS_ACCOUNT_ID = '111111111111';

const stsMock = mockClient(STSClient);

const { iamForAccount } = await import('../src/shared/iam-cross-account.js');

const MEMBER = '222222222222';
const T0 = Date.UTC(2025, 0, 1, 12, 0, 0);
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

const credentials = (accessKeyId: string, expiration: number) => ({
  Credentials: {
    AccessKeyId: accessKeyId,
    SecretAccessKey: 'secret',
    SessionToken: 'token',
    Expiration: new Date(expiration),
  },
});

const accessDenied = (): Error =>
  Object.assign(new Error('User is not authorized to perform: sts:AssumeRole'), {
    name: 'AccessDenied',
    $fault: 'client',
    $metadata: { httpStatusCode: 403 },
  });

describe('iamForAccount after a failed early refresh', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    stsMock.reset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('serves the cached client until expiry without retrying AssumeRole on every call', async () => {
    let respond = () => Promise.resolve(credentials('AKIA_FIRST', T0 + HOUR));
    stsMock.on(AssumeRoleCommand).callsFake(() => respond());
    const first = await iamForAccount(MEMBER);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(1);

    // Inside the 5-minute refresh window, with 4 minutes of validity left,
    // STS starts rejecting the role.
    respond = () => Promise.reject(accessDenied());
    for (let i = 0; i < 10; i++) {
      vi.setSystemTime(T0 + HOUR - 4 * MINUTE + i * 1000);
      const client = await iamForAccount(MEMBER);
      expect(client).toBe(first);
    }
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);

    // Once the cached credentials expire, the next call assumes the role again.
    respond = () => Promise.resolve(credentials('AKIA_SECOND', T0 + 2 * HOUR + MINUTE));
    vi.setSystemTime(T0 + HOUR + MINUTE);
    const refreshed = await iamForAccount(MEMBER);
    expect(refreshed).not.toBe(first);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(3);
  });
});
