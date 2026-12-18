/**
 * The notify handler catches per-record errors and emits NotifyError, so its
 * stream batch only fails when the invocation itself dies (for example the
 * 30 s function timeout while SES or Cognito calls are slow). The handler's
 * catch never runs then and the buffered NotifyError is never flushed; after
 * its retries the event source mapping skips the batch. A skipped notify batch
 * must land on the notify DLQ, and a non-empty notify DLQ must page.
 */
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { DataStack } from '../lib/data-stack.js';
import { EnforcementStack } from '../lib/enforcement-stack.js';
import { NetworkAndAuthStack } from '../lib/network-and-auth-stack.js';
import { ObservabilityStack } from '../lib/observability-stack.js';

describe('notify stream batch failures', () => {
  const app = new cdk.App();
  const env = { account: '111122223333', region: 'us-west-2' };
  const data = new DataStack(app, 'Data', { env, stagePrefix: 'prod' });
  const auth = new NetworkAndAuthStack(app, 'Auth', { env, stagePrefix: 'prod' });
  const enforcement = new EnforcementStack(app, 'Enforcement', { env, stagePrefix: 'prod', data, auth });
  const observability = new ObservabilityStack(app, 'Observability', { env, stagePrefix: 'prod', data });
  const enforcementTemplate = Template.fromStack(enforcement);
  const observabilityTemplate = Template.fromStack(observability);

  it('sends a notify batch skipped after its stream retries to the notify DLQ', () => {
    const notifyLogicalId = enforcement.getLogicalId(
      enforcement.notify.node.defaultChild as cdk.CfnElement,
    );
    const mappings = Object.values(
      enforcementTemplate.findResources('AWS::Lambda::EventSourceMapping'),
    ).filter((m) => m.Properties.FunctionName?.Ref === notifyLogicalId);
    expect(mappings).toHaveLength(1);
    const mapping = mappings[0].Properties;
    expect(mapping.MaximumRetryAttempts).toBe(3);

    const queues = Object.keys(
      enforcementTemplate.findResources('AWS::SQS::Queue', {
        Properties: { QueueName: 'prod-bbg-notify-dlq' },
      }),
    );
    expect(queues).toHaveLength(1);
    expect(mapping.DestinationConfig?.OnFailure?.Destination).toEqual({
      'Fn::GetAtt': [queues[0], 'Arn'],
    });
  });

  it('alarms when the notify DLQ holds a skipped batch', () => {
    observabilityTemplate.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Namespace: 'AWS/SQS',
      MetricName: 'ApproximateNumberOfMessagesVisible',
      Dimensions: [{ Name: 'QueueName', Value: 'prod-bbg-notify-dlq' }],
      Threshold: 0,
      ComparisonOperator: 'GreaterThanThreshold',
      AlarmActions: Match.anyValue(),
    });
  });
});
