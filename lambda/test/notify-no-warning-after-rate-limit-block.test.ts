import {
  CognitoIdentityProviderClient,
  ListUsersCommand,
  ListUsersInGroupCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { SESClient, SendEmailCommand } from '@aws-sdk/client-ses';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// notify does not announce a stamp in a period that has ended, so the
// clock is pinned inside the test period.
vi.useFakeTimers({ toFake: ['Date'] });
vi.setSystemTime(new Date('2026-06-15T12:00:00Z'));

// The notify Lambda reads its configuration at module load; set it before
// the dynamic import below.
process.env.BUDGETS_TABLE = 'test-budgets';
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
process.env.USER_POOL_ID = 'test-pool';
process.env.NOTIFY_SENDER_ADDRESS = 'bbg@example.com';

const ddbMock = mockClient(DynamoDBDocumentClient);
const cognitoMock = mockClient(CognitoIdentityProviderClient);
const sesMock = mockClient(SESClient);

const importNotify = async () => (await import('../src/notify/index.js')).handler;

const ARN = 'arn:aws:iam::123456789012:user/alice';
const PRINCIPAL = `principal#${ARN}`;
const TARGET = 'model#anthropic.claude-opus-4-7-v1';
const PERIOD = '2026-06';
const SK = `period#${PERIOD}#target#${TARGET}`;
const POLICY_ARN = 'arn:aws:iam::123456789012:policy/bbg-deny-alice';

type Attr = { S: string } | { N: string } | { M: Record<string, Attr> };

interface RowState {
  spendUsd: number;
  lastNotifiedThreshold?: number;
  stamped?: boolean;
}

// Stream image of the RunningSpend row, in the shape the enforcement
// Lambda leaves it after a rate-limit deny: enforcementPolicyArn,
// enforcementReason and the enforcementMetric snapshot.
const image = (s: RowState): Record<string, Attr> => {
  const img: Record<string, Attr> = {
    principal: { S: PRINCIPAL },
    sk: { S: SK },
    target: { S: TARGET },
    period: { S: PERIOD },
    spendUsd: { N: String(s.spendUsd) },
  };
  if (s.lastNotifiedThreshold !== undefined) {
    img.lastNotifiedThreshold = { N: String(s.lastNotifiedThreshold) };
  }
  if (s.stamped) {
    img.enforcementPolicyArn = { S: POLICY_ARN };
    img.enforcementReason = { S: 'rpm' };
    img.enforcementMetric = {
      M: { value: { N: '130' }, limit: { N: '120' }, windowSeconds: { N: '60' } },
    };
  }
  return img;
};

const modify = (oldState: RowState, newState: RowState) => ({
  Records: [
    {
      eventName: 'MODIFY',
      dynamodb: { OldImage: image(oldState), NewImage: image(newState) },
    },
  ],
});

const sentEmails = () =>
  sesMock.commandCalls(SendEmailCommand).map((c) => ({
    to: c.args[0].input.Destination?.ToAddresses?.[0],
    subject: c.args[0].input.Message?.Subject?.Data ?? '',
    body: c.args[0].input.Message?.Body?.Text?.Data ?? '',
  }));

beforeEach(() => {
  ddbMock.reset();
  cognitoMock.reset();
  sesMock.reset();

  // $10/month deny budget with the default 50/80 warn + 100 block ladder and
  // an rpm rate limit.
  ddbMock.on(GetCommand, { TableName: 'test-budgets' }).resolves({
    Item: {
      principal: PRINCIPAL,
      target: TARGET,
      limitUsd: 10,
      action: 'deny',
      enabled: true,
      rpm: 120,
    },
  });
  ddbMock.on(UpdateCommand).resolves({});
  ddbMock.on(PutCommand).resolves({});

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
  sesMock.on(SendEmailCommand).resolves({ MessageId: 'm' });
});

describe('notify after a rate-limit deny', () => {
  it('sends no threshold warning while the rate-limit deny is attached', async () => {
    const notify = await importNotify();

    // 55% of budget: the 50% heads-up goes out and the latch is persisted.
    await notify(modify({ spendUsd: 4 }, { spendUsd: 5.5 }) as never);
    expect(sentEmails().map((e) => e.subject)).toEqual([
      `[BBG dev] 50% of your anthropic.claude-opus-4-7-v1 budget used`,
    ]);
    const latch = ddbMock
      .commandCalls(UpdateCommand)
      .map((c) => c.args[0].input.ExpressionAttributeValues?.[':t']);
    expect(latch).toEqual([50]);

    // An agent loop trips the rpm limit at 60% of the USD budget; the
    // enforcement Lambda attaches the deny and stamps the row.
    await notify(
      modify(
        { spendUsd: 6, lastNotifiedThreshold: 50 },
        { spendUsd: 6, lastNotifiedThreshold: 50, stamped: true },
      ) as never,
    );
    expect(sentEmails()).toHaveLength(2);
    expect(sentEmails()[1].subject).toBe(
      `[BBG dev] Bedrock access blocked (rate limit): anthropic.claude-opus-4-7-v1`,
    );

    // Requests that were already in flight when the deny landed are metered
    // afterwards and take spend to 85%. The deny is still attached.
    await notify(
      modify(
        { spendUsd: 6, lastNotifiedThreshold: 50, stamped: true },
        { spendUsd: 8.5, lastNotifiedThreshold: 50, stamped: true },
      ) as never,
    );

    // The user already knows access is blocked; a threshold warning saying a
    // deny will be attached "once you reach 100%" would contradict that.
    expect(sentEmails().slice(2)).toEqual([]);
  });
});

