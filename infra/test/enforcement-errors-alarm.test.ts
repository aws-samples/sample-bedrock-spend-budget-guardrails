/**
 * The enforcement handler catches per-record errors and emits
 * EnforcementErrors, so its stream batch only fails when the invocation itself
 * dies, for example at the 30 s function timeout while an IAM attach is still
 * in flight. The handler's catch never runs then and its buffered metrics are
 * never flushed; after its retries the event source mapping skips the batch,
 * which can leave a spend row stamped with no deny attached. The
 * enforcement-errors alarm must count those failed invocations too.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { DataStack } from '../lib/data-stack.js';
import { EnforcementStack } from '../lib/enforcement-stack.js';
import { NetworkAndAuthStack } from '../lib/network-and-auth-stack.js';
import { ObservabilityStack } from '../lib/observability-stack.js';

interface MetricDataQuery {
  MetricStat?: { Metric: { Namespace: string; MetricName: string; Dimensions?: unknown[] } };
}

describe('enforcement errors alarm', () => {
  const app = new cdk.App();
  const env = { account: '111122223333', region: 'us-west-2' };
  const data = new DataStack(app, 'Data', { env, stagePrefix: 'prod' });
  const auth = new NetworkAndAuthStack(app, 'Auth', { env, stagePrefix: 'prod' });
  const enforcement = new EnforcementStack(app, 'Enforcement', { env, stagePrefix: 'prod', data, auth });
  const observability = new ObservabilityStack(app, 'Observability', { env, stagePrefix: 'prod', data });
  const enforcementTemplate = Template.fromStack(enforcement);
  const observabilityTemplate = Template.fromStack(observability);

  it('pages on a failed enforcement invocation as well as on EnforcementErrors', () => {
    const enforcementFn = enforcementTemplate.findResources('AWS::Lambda::Function')[
      enforcement.getLogicalId(enforcement.enforcement.node.defaultChild as cdk.CfnElement)
    ];
    const functionName = enforcementFn.Properties.FunctionName as string;
    expect(functionName).toBe('prod-bbg-enforcement');

    const alarms = Object.values(
      observabilityTemplate.findResources('AWS::CloudWatch::Alarm', {
        Properties: { AlarmName: 'prod-bbg-enforcement-errors' },
      }),
    );
    expect(alarms).toHaveLength(1);
    const alarm = alarms[0].Properties;
    expect(alarm).toMatchObject({
      Threshold: 0,
      ComparisonOperator: 'GreaterThanThreshold',
      EvaluationPeriods: 1,
      TreatMissingData: 'notBreaching',
    });
    expect(alarm.AlarmActions).toHaveLength(1);

    const watched = ((alarm.Metrics ?? []) as MetricDataQuery[]).flatMap((q) =>
      q.MetricStat ? [q.MetricStat.Metric] : [],
    );
    expect(watched).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ Namespace: 'bbg', MetricName: 'EnforcementErrors' }),
        {
          Namespace: 'AWS/Lambda',
          MetricName: 'Errors',
          Dimensions: [{ Name: 'FunctionName', Value: functionName }],
        },
      ]),
    );
  });
});
