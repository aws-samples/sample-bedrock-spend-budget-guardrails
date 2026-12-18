/**
 * budgets-action-sync fails its invocation when a Budgets-table stream record
 * fails, so the event source retries the batch. After those retries the
 * record must reach the sync DLQ: the function's `deadLetterQueue` covers
 * only asynchronous invocations, which a stream mapping never makes.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { BudgetsActionStack } from '../lib/budgets-action-stack.js';
import { DataStack } from '../lib/data-stack.js';

describe('budgets-action-sync stream batch failures', () => {
  const app = new cdk.App();
  const env = { account: '111122223333', region: 'us-west-2' };
  const data = new DataStack(app, 'Data', { env, stagePrefix: 'prod' });
  const stack = new BudgetsActionStack(app, 'BudgetsAction', { env, stagePrefix: 'prod', data });
  const template = Template.fromStack(stack);

  it('sends a record that fails after its stream retries to the sync DLQ', () => {
    const syncLogicalId = stack.getLogicalId(stack.sync.node.defaultChild as cdk.CfnElement);
    const mappings = Object.values(template.findResources('AWS::Lambda::EventSourceMapping')).filter(
      (m) => m.Properties.FunctionName?.Ref === syncLogicalId,
    );
    expect(mappings).toHaveLength(1);
    const mapping = mappings[0].Properties;
    expect(mapping.MaximumRetryAttempts).toBe(3);
    expect(mapping.BisectBatchOnFunctionError).toBe(true);

    const queues = Object.keys(
      template.findResources('AWS::SQS::Queue', {
        Properties: { QueueName: 'prod-bbg-budgets-action-sync-dlq' },
      }),
    );
    expect(queues).toHaveLength(1);
    expect(mapping.DestinationConfig?.OnFailure?.Destination).toEqual({
      'Fn::GetAtt': [queues[0], 'Arn'],
    });
  });
});
