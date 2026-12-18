import {
  AttachUserPolicyCommand,
  CreatePolicyCommand,
  IAMClient,
} from '@aws-sdk/client-iam';
import {
  CognitoIdentityProviderClient,
  ListUsersCommand,
  ListUsersInGroupCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { SESClient, SendEmailCommand } from '@aws-sdk/client-ses';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';

// A principal-wide `model#*` budget is enforced by the enforcement Lambda
// (it looks up the exact target AND the `<dimension>#*` wildcard). When it
// attaches the deny it stamps `enforcementPolicyArn` on the per-model spend
// row, and notify is expected to send the "Bedrock access blocked" email to
// the mapped user and the admin-watch copy for that stamp.

process.env.BUDGETS_TABLE = 'test-budgets';
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
process.env.USER_POOL_ID = 'us-east-1_test';
process.env.NOTIFY_SENDER_ADDRESS = 'bbg@example.com';
process.env.AWS_ACCOUNT_ID = '123456789012';

const iamMock = mockClient(IAMClient);
const ddbMock = mockClient(DynamoDBDocumentClient);
const sesMock = mockClient(SESClient);
const cognitoMock = mockClient(CognitoIdentityProviderClient);

const ARN = 'arn:aws:iam::123456789012:user/alice';
const PRINCIPAL = `principal#${ARN}`;
const TARGET = 'model#anthropic.claude-opus-4-7-v1';
const now = new Date();
const PERIOD = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
const SK = `period#${PERIOD}#target#${TARGET}`;
const POLICY_ARN = 'arn:aws:iam::123456789012:policy/bbg-deny-abc123-' + PERIOD;

const budgetRow = (target: string) => ({
  principal: PRINCIPAL,
  target,
  limitUsd: 10,
  action: 'deny',
  enabled: true,
});

/** Budgets table holding only the given budget targets. */
const budgetsHolding = (targets: string[]) => {
  ddbMock.on(GetCommand).callsFake((input: { TableName: string; Key: { target?: string } }) =>
    input.TableName === 'test-budgets' && input.Key.target && targets.includes(input.Key.target)
      ? { Item: budgetRow(input.Key.target) }
      : {},
  );
};

const spendImage = (withStamp: boolean, spendUsd = '12.5', lastNotifiedThreshold = '80') => ({
  principal: { S: PRINCIPAL },
  sk: { S: SK },
  spendUsd: { N: spendUsd },
  period: { S: PERIOD },
  target: { S: TARGET },
  lastUpdated: { S: now.toISOString() },
  lastNotifiedThreshold: { N: lastNotifiedThreshold },
  ...(withStamp
    ? { enforcementPolicyArn: { S: POLICY_ARN }, enforcementReason: { S: 'usd' } }
    : {}),
});

/** The metered write that takes spend over the limit. */
const breachRecord = () => ({
  Records: [{ eventName: 'MODIFY', dynamodb: { NewImage: spendImage(false) } }],
});

/** Enforcement's own stamp write: enforcementPolicyArn absent -> present. */
const stampRecord = () => ({
  Records: [
    { eventName: 'MODIFY', dynamodb: { OldImage: spendImage(false), NewImage: spendImage(true) } },
  ],
});

/** A metered write that crosses the 80% warn band, below the block. */
const warnRecord = () => ({
  Records: [{ eventName: 'MODIFY', dynamodb: { NewImage: spendImage(false, '8.5', '0') } }],
});

const sentTo = (): string[] =>
  sesMock
    .commandCalls(SendEmailCommand)
    .flatMap((c) => c.args[0].input.Destination?.ToAddresses ?? []);

beforeEach(() => {
  iamMock.reset();
  ddbMock.reset();
  sesMock.reset();
  cognitoMock.reset();
  ddbMock.on(QueryCommand).resolves({ Items: [] });
  ddbMock.on(UpdateCommand).resolves({});
  iamMock.on(CreatePolicyCommand).resolves({});
  iamMock.on(AttachUserPolicyCommand).resolves({});
  sesMock.on(SendEmailCommand).resolves({ MessageId: 'm-1' });
  cognitoMock.on(ListUsersInGroupCommand).resolves({ Users: [{ Username: 'admin1' }] });
  cognitoMock.on(ListUsersCommand).resolves({
    Users: [
      {
        Username: 'alice',
        Attributes: [
          { Name: 'email', Value: 'alice@example.com' },
          { Name: 'email_verified', Value: 'true' },
          { Name: 'custom:iam_principal', Value: ARN },
        ],
      },
      {
        Username: 'admin1',
        Attributes: [
          { Name: 'email', Value: 'oncall@example.com' },
          { Name: 'email_verified', Value: 'true' },
          { Name: 'custom:notify_admin_watch', Value: 'true' },
        ],
      },
    ],
  });
});

describe('notify emails for a per-model row covered by a wildcard (model#*) budget', () => {
  it('emails the user and the admin watcher when an exact-target budget fired the deny', async () => {
    budgetsHolding([TARGET]);
    const notify = (await import('../src/notify')).handler;

    await notify(stampRecord() as never);

    expect(sentTo().sort()).toEqual(['alice@example.com', 'oncall@example.com']);
  });

  it('emails the user and the admin watcher when the model#* budget fired the deny', async () => {
    budgetsHolding(['model#*']);
    const enforcement = (await import('../src/enforcement')).handler;
    const notify = (await import('../src/notify')).handler;

    // Enforcement evaluates the wildcard budget against this per-model row and
    // attaches the deny.
    await enforcement(breachRecord() as never);
    expect(iamMock.commandCalls(AttachUserPolicyCommand)).toHaveLength(1);
    const stamped = ddbMock
      .commandCalls(UpdateCommand)
      .some((c) => String(c.args[0].input.UpdateExpression).includes('enforcementPolicyArn'));
    expect(stamped).toBe(true);

    // Notify then sees the stamp land on the same row.
    await notify(stampRecord() as never);

    expect(sentTo().sort()).toEqual(['alice@example.com', 'oncall@example.com']);
  });

  it('emails the user the warn-threshold notice when only a model#* budget covers the row', async () => {
    budgetsHolding(['model#*']);
    const notify = (await import('../src/notify')).handler;

    await notify(warnRecord() as never);

    const subjects = sesMock
      .commandCalls(SendEmailCommand)
      .map((c) => c.args[0].input.Message?.Subject?.Data ?? '');
    expect(sentTo()).toEqual(['alice@example.com']);
    expect(subjects[0]).toContain('80% of your');
  });
});
