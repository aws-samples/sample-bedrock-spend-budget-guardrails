/**
 * The CUR + AWS Budgets Action channel is turned off in every install
 * (v2.0.0): its AWS Budget filter matches no billed spend.
 *
 * An install that had `bbg:enableBudgetsAction` on must upgrade cleanly. CDK
 * never deletes a stack it stops synthesizing, so dropping BudgetsActionStack
 * from the app would leave its old sync running; and DataStack would drop the
 * Budgets stream-ARN export that only that stack imports, which
 * CloudFormation refuses while the import exists. So with the flag on, the
 * stack stays, its stream mapping is disabled, and DataStack keeps the export.
 * The flag counts whether it arrives as a boolean (cdk.json, SSM
 * operator-config) or as the string 'true' (`cdk ... -c key=true`).
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { AppStage } from '../lib/stages/app-stage.js';

const buildStage = (flag: unknown) => {
  const context: Record<string, unknown> = { 'aws:cdk:bundling-stacks': [] };
  if (flag !== undefined) context['bbg:enableBudgetsAction'] = flag;
  const app = new cdk.App({ context });
  const stage = new AppStage(app, 'Dev', {
    env: { account: '111122223333', region: 'us-west-2' },
    stagePrefix: 'dev',
  });
  const stacks = stage.node.children.filter((c): c is cdk.Stack => c instanceof cdk.Stack);
  const byName = (name: string) => stacks.find((s) => s.stackName === name);
  return { byName };
};

const lambdaEnv = (template: Template, functionName: string): Record<string, unknown> => {
  const fns = Object.values(
    template.findResources('AWS::Lambda::Function', { Properties: { FunctionName: functionName } }),
  );
  expect(fns).toHaveLength(1);
  return (fns[0].Properties.Environment?.Variables ?? {}) as Record<string, unknown>;
};

const budgetsStreamExports = (data: cdk.Stack): string[] =>
  Object.values(Template.fromStack(data).toJSON().Outputs ?? {})
    .map((o) => (o as { Export?: { Name?: string } }).Export?.Name ?? '')
    .filter((name) => /Budgets[0-9A-F]+StreamArn/.test(name));

describe('CUR Budgets Action channel turned off', () => {
  it('builds no BudgetsActionStack when the flag was never on', () => {
    const { byName } = buildStage(undefined);
    expect(byName('dev-bbg-budgets-action')).toBeUndefined();
    expect(budgetsStreamExports(byName('dev-bbg-data')!)).toEqual([]);
  }, 120_000);

  it.each([
    ['boolean true (cdk.json, SSM operator-config)', true],
    ["string 'true' (cdk -c bbg:enableBudgetsAction=true)", 'true'],
  ])('with the flag on as %s, keeps the stack with its stream mapping disabled', (_label, flag) => {
    const { byName } = buildStage(flag);

    const budgetsAction = byName('dev-bbg-budgets-action');
    expect(budgetsAction).toBeDefined();
    const mappings = Object.values(
      Template.fromStack(budgetsAction!).findResources('AWS::Lambda::EventSourceMapping'),
    );
    expect(mappings).toHaveLength(1);
    expect(mappings[0].Properties.Enabled).toBe(false);

    // The export the old stack imports is still there, so the upgrade's
    // DataStack update is not refused.
    expect(budgetsStreamExports(byName('dev-bbg-data')!)).toHaveLength(1);

    // Rollover and release do not run the CUR-channel paths.
    expect(
      lambdaEnv(Template.fromStack(byName('dev-bbg-enforcement')!), 'dev-bbg-period-rollover'),
    ).not.toHaveProperty('BUDGETS_ACTION_ENABLED');
    expect(lambdaEnv(Template.fromStack(byName('dev-bbg-api')!), 'dev-bbg-api-budgets')).not.toHaveProperty(
      'BUDGETS_ACTION_ENABLED',
    );
  }, 120_000);
});
