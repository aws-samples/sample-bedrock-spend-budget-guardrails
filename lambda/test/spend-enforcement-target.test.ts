import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { denyPolicyName } from '../src/shared/policies';

// GET /admin/spend names the budget whose deny is on each row, so the
// Budgets page can show a `model#*` wildcard budget's deny (stamped on the
// concrete model row) and offer its Release.

process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
const db = mockClient(DynamoDBDocumentClient);
const event = () => ({
  routeKey: 'GET /admin/spend',
  queryStringParameters: {},
  requestContext: { authorizer: { jwt: { claims: {
    'bbg:scope': '["*"]', 'cognito:groups': ['BBG-Admin-Wildcard'],
  } } } },
});

const P = 'principal#arn:aws:iam::123456789012:user/alice';
const HAIKU = 'model#anthropic.claude-haiku-4-5';
const OPUS = 'model#anthropic.claude-opus-4-7';
const NOVA = 'model#amazon.nova-micro-v1:0';
const arn = (target: string) => `arn:aws:iam::123456789012:policy/${denyPolicyName(P, target, '2026-09')}`;
const row = (target: string, policy?: string) => ({
  principal: P, sk: `period#2026-09#target#${target}`, period: '2026-09', target, spendUsd: 1,
  ...(policy ? { enforcementPolicyArn: policy } : {}),
});

beforeEach(() => {
  db.reset();
  db.on(QueryCommand).resolves({ Items: [row(HAIKU, arn('model#*')), row(OPUS, arn(OPUS)), row(NOVA)] });
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-21T12:00:00Z'));
});
afterEach(() => vi.useRealTimers());

describe('GET /admin/spend enforcementTarget', () => {
  it('names the wildcard, the exact budget, or nothing', async () => {
    const { handler } = await import('../src/api/spend');
    const body = JSON.parse((await handler(event() as never)).body as string) as {
      items: Array<{ target: string; enforced: boolean; enforcementTarget?: string }>;
    };
    const byTarget = Object.fromEntries(body.items.map((i) => [i.target, [i.enforced, i.enforcementTarget]]));
    expect(byTarget).toEqual({
      [HAIKU]: [true, 'model#*'],
      [OPUS]: [true, OPUS],
      [NOVA]: [false, undefined],
    });
  });
});
