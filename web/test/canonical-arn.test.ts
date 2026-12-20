import { describe, expect, it } from 'vitest';
import { accountFromPrincipal } from '../src/components/canonicalArn';

describe('accountFromPrincipal (web) — same anchored match as the backend', () => {
  it('reads the account from a bare IAM/STS ARN or a principal#<arn> key', () => {
    expect(accountFromPrincipal('arn:aws:iam::111122223333:role/Dev')).toBe('111122223333');
    expect(accountFromPrincipal('arn:aws:sts::111122223333:assumed-role/Dev/s')).toBe('111122223333');
    expect(accountFromPrincipal('principal#arn:aws:iam::111122223333:user/u')).toBe('111122223333');
  });

  it('gives no account for ARN-looking text inside any other key', () => {
    expect(accountFromPrincipal('sessionTag/arn:aws:iam::222222222222:x')).toBe('');
    expect(accountFromPrincipal('principal#sessionTag/arn:aws:iam::222222222222:x')).toBe('');
    expect(accountFromPrincipal('principal#sso-user#a@example.com')).toBe('');
    expect(accountFromPrincipal('arn:aws-us-gov:iam::333333333333:role/x/arn:aws:iam::222222222222:y')).toBe('');
  });
});
