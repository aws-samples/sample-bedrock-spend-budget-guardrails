/**
 * Test for the wildcard sum and notify: enforcement now denies a
 * `model#*` budget on the principal's summed spend, and stamps that sum in
 * `enforcementMetric`. The "Bedrock access blocked" email is the user's only
 * explanation of the deny; it should not report a spend below the limit.
 */
import { CognitoIdentityProviderClient, ListUsersCommand, ListUsersInGroupCommand } from '@aws-sdk/client-cognito-identity-provider';
import { SESClient, SendEmailCommand } from '@aws-sdk/client-ses';
import { DynamoDBDocumentClient, GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { denyPolicyName } from '../src/shared/policies.js';
import { beforeEach, describe, expect, it } from 'vitest';

process.env.BUDGETS_TABLE = 'test-budgets';
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
process.env.USER_POOL_ID = 'us-east-1_test';
process.env.NOTIFY_SENDER_ADDRESS = 'bbg@example.com';
process.env.AWS_ACCOUNT_ID = '123456789012';

const ddbMock = mockClient(DynamoDBDocumentClient);
const sesMock = mockClient(SESClient);
const cognitoMock = mockClient(CognitoIdentityProviderClient);

const ARN = 'arn:aws:iam::123456789012:user/alice';
const PRINCIPAL = `principal#${ARN}`;
const TARGET_B = 'model#anthropic.claude-sonnet-4-6';
const now = new Date();
const PERIOD = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
const SK = `period#${PERIOD}#target#${TARGET_B}`;
// The wildcard budget's deny name, as enforcement names it.
const POLICY_ARN = `arn:aws:iam::123456789012:policy/${denyPolicyName(PRINCIPAL, 'model#*', PERIOD)}`;

const image = (withStamp: boolean) => ({
  principal: { S: PRINCIPAL },
  sk: { S: SK },
  spendUsd: { N: '4' },
  period: { S: PERIOD },
  target: { S: TARGET_B },
  lastUpdated: { S: now.toISOString() },
  lastNotifiedThreshold: { N: '0' },
  ...(withStamp
    ? {
        enforcementPolicyArn: { S: POLICY_ARN },
        enforcementReason: { S: 'usd' },
        // What enforcement stamps now: the summed spend (model A $8 + B $4).
        enforcementMetric: { M: { value: { N: '12' }, limit: { N: '10' } } },
      }
    : {}),
});

beforeEach(() => {
  ddbMock.reset();
  sesMock.reset();
  cognitoMock.reset();
  ddbMock.on(GetCommand).callsFake((i: { TableName: string; Key: { target?: string } }) => {
    if (i.TableName === 'test-budgets') {
      return i.Key.target === 'model#*'
        ? { Item: { principal: PRINCIPAL, target: 'model#*', limitUsd: 10, action: 'deny', enabled: true } }
        : {};
    }
    return { Item: { enforcementPolicyArn: POLICY_ARN } };
  });
  ddbMock.on(QueryCommand).resolves({ Items: [] });
  ddbMock.on(UpdateCommand).resolves({});
  sesMock.on(SendEmailCommand).resolves({ MessageId: 'm-1' });
  cognitoMock.on(ListUsersInGroupCommand).resolves({ Users: [] });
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
    ],
  });
});

describe('blocked email for a deny on the summed wildcard spend', () => {
  it('does not tell the user their spend is under the budget', async () => {
    const notify = (await import('../src/notify')).handler;
    await notify({
      Records: [{ eventName: 'MODIFY', dynamodb: { OldImage: image(false), NewImage: image(true) } }],
    } as never);

    const bodies = sesMock.commandCalls(SendEmailCommand).map((c) => c.args[0].input.Message?.Body?.Text?.Data ?? '');
    expect(bodies).toHaveLength(1);
    // Received today: "...reached $4.0000 against a budget of $10.0000 (40%)..."
    expect(bodies[0]).not.toMatch(/\((\d|[1-9]\d)%\)/);
  });
});
