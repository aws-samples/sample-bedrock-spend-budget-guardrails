import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { mockClient } from 'aws-sdk-client-mock';

import { iamForAccount } from '../src/shared/iam-cross-account.js';

const stsMock = mockClient(STSClient);

const MINUTE = 60 * 1000;

const credentialsExpiringAt = (expiration: Date) => ({
  Credentials: {
    AccessKeyId: 'AKIAEXAMPLE',
    SecretAccessKey: 'secret',
    SessionToken: 'token',
    Expiration: expiration,
  },
});

const throttled = () => Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });

describe('iamForAccount', () => {
  afterEach(() => {
    stsMock.reset();
    vi.useRealTimers();
  });

  it('keeps serving the cached client when an early refresh fails before the credentials expire', async () => {
    const t0 = new Date('2030-01-01T00:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);

    stsMock
      .on(AssumeRoleCommand)
      .resolvesOnce(credentialsExpiringAt(new Date(t0.getTime() + 60 * MINUTE)))
      .rejectsOnce(throttled());

    const first = await iamForAccount('111111111111');
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(1);

    // 4 minutes left: inside the 5-minute refresh window, still valid.
    vi.setSystemTime(t0.getTime() + 56 * MINUTE);

    await expect(iamForAccount('111111111111')).resolves.toBe(first);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
  });

  it('gives every concurrent caller the cached client when their shared early refresh fails', async () => {
    const t0 = new Date('2030-01-01T00:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);

    stsMock
      .on(AssumeRoleCommand)
      .resolvesOnce(credentialsExpiringAt(new Date(t0.getTime() + 60 * MINUTE)))
      .rejectsOnce(throttled());

    const first = await iamForAccount('222222222222');

    vi.setSystemTime(t0.getTime() + 56 * MINUTE);

    const results = await Promise.all([iamForAccount('222222222222'), iamForAccount('222222222222')]);
    expect(results).toEqual([first, first]);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
  });

  it('rejects when the refresh fails after the cached credentials have expired', async () => {
    const t0 = new Date('2030-01-01T00:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);

    stsMock
      .on(AssumeRoleCommand)
      .resolvesOnce(credentialsExpiringAt(new Date(t0.getTime() + 60 * MINUTE)))
      .rejectsOnce(throttled());

    await iamForAccount('333333333333');

    vi.setSystemTime(t0.getTime() + 61 * MINUTE);

    await expect(iamForAccount('333333333333')).rejects.toThrow('Rate exceeded');
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
  });
});
