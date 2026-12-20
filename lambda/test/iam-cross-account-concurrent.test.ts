import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mockClient } from 'aws-sdk-client-mock';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';

// Env must be set BEFORE the module is imported — the home account decides
// which calls go through sts:AssumeRole.
process.env.AWS_ACCOUNT_ID = '111111111111';

const stsMock = mockClient(STSClient);

const { iamForAccount } = await import('../src/shared/iam-cross-account.js');

const MEMBER = '222222222222';

describe('iamForAccount', () => {
  beforeEach(() => {
    stsMock.reset();
    stsMock.on(AssumeRoleCommand).callsFake(async () => {
      // Keep the AssumeRole in flight while the other caller runs.
      await new Promise((resolve) => setTimeout(resolve, 20));
      return {
        Credentials: {
          AccessKeyId: 'AKIA',
          SecretAccessKey: 'secret',
          SessionToken: 'token',
          Expiration: new Date(Date.now() + 3600 * 1000),
        },
      };
    });
  });

  afterEach(() => {
    stsMock.reset();
  });

  it('concurrent calls for the same member account share one AssumeRole', async () => {
    const [a, b] = await Promise.all([iamForAccount(MEMBER), iamForAccount(MEMBER)]);

    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(1);
    expect(a).toBe(b);
  });
});
