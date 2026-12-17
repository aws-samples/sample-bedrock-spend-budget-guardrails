/**
 * Each rollover window has a second pass after its boundary: the first pass
 * reads the eventually consistent byPeriod index, and the recheck catches a
 * row it could not see. The recheck must start after the first pass's
 * 5-minute timeout and still resolve the same prior period.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { DataStack } from '../lib/data-stack.js';
import { EnforcementStack } from '../lib/enforcement-stack.js';
import { NetworkAndAuthStack } from '../lib/network-and-auth-stack.js';

describe('period rollover recheck schedules', () => {
  const app = new cdk.App();
  const env = { account: '111122223333', region: 'us-west-2' };
  const data = new DataStack(app, 'Data', { env, stagePrefix: 'prod' });
  const auth = new NetworkAndAuthStack(app, 'Auth', { env, stagePrefix: 'prod' });
  const stack = new EnforcementStack(app, 'Enforcement', { env, stagePrefix: 'prod', data, auth });
  const template = Template.fromStack(stack);

  it.each([
    ['monthly', 'cron(10 0 1 * ? *)'],
    ['weekly', 'cron(10 0 ? * MON *)'],
    ['daily', 'cron(10 0 * * ? *)'],
    ['5h', 'cron(10 0/5 * * ? *)'],
  ])('rechecks the %s window 10 minutes after its boundary', (window, cron) => {
    const schedules = template.findResources('AWS::Scheduler::Schedule', {
      Properties: { Name: `prod-bbg-period-rollover-${window}-recheck` },
    });
    const [schedule] = Object.values(schedules);
    expect(schedule.Properties.ScheduleExpression).toBe(cron);
    expect(schedule.Properties.ScheduleExpressionTimezone).toBe('UTC');
    expect(JSON.parse(schedule.Properties.Target.Input)).toEqual({ window });
  });
});
