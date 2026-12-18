/**
 * period-rollover releases each deny through iamForAccount, which uses the
 * Lambda's own role only when the policy's account equals AWS_ACCOUNT_ID.
 * Lambda sets no account-id variable itself, so without it every
 * home-account deny went to an AssumeRole of `bbg-enforcement` in the home
 * account, a role only member accounts have, and no deny was released at
 * rollover (found in review of v2.0.0).
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { DataStack } from '../lib/data-stack.js';
import { EnforcementStack } from '../lib/enforcement-stack.js';
import { NetworkAndAuthStack } from '../lib/network-and-auth-stack.js';

describe('period-rollover home account', () => {
  const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const env = { account: '111122223333', region: 'us-west-2' };
  const data = new DataStack(app, 'Data', { env, stagePrefix: 'prod' });
  const auth = new NetworkAndAuthStack(app, 'Auth', { env, stagePrefix: 'prod' });
  const enforcement = new EnforcementStack(app, 'Enforcement', { env, stagePrefix: 'prod', data, auth });

  it('gives the period-rollover function AWS_ACCOUNT_ID, the stack account', () => {
    const fns = Object.values(
      Template.fromStack(enforcement).findResources('AWS::Lambda::Function', {
        Properties: { FunctionName: 'prod-bbg-period-rollover' },
      }),
    );
    expect(fns).toHaveLength(1);
    expect(fns[0].Properties.Environment.Variables.AWS_ACCOUNT_ID).toBe('111122223333');
  });
});
