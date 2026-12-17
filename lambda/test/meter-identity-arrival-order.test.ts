/**
 * The spend row a Bedrock call lands on must not depend on whether its
 * invocation log or its CloudTrail event reached BBG first.
 *
 * CloudTrail first: identity-cache stores `canonicalize(userIdentity)`, which
 * keys an assumed role by its sessionIssuer ARN, path included
 * (`arn:aws:iam::ACCT:role/team/ml/<Role>`, or
 * `arn:aws:iam::ACCT:role/aws-reserved/sso.amazonaws.com/<region>/AWSReservedSSO_...`).
 * That is the key Budgets uses.
 *
 * Log first: the IdentityCache lookup misses and the meter keys the spend from
 * the log's own `identity.arn` (`arn:aws:sts::ACCT:assumed-role/<Role>/<session>`).
 * An STS session ARN never carries the role path, so the meter must resolve the
 * role's full ARN to land on the same key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import { GetRoleCommand, IAMClient } from '@aws-sdk/client-iam';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import type { EventBridgeEvent } from 'aws-lambda';
import type { BedrockInvocationLog } from '../src/meter/index.js';
import { canonicalize, type CloudTrailUserIdentity } from '../src/shared/arn.js';
import { ddb } from '../src/shared/ddb.js';

vi.mock('../src/shared/ddb.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/shared/ddb.js')>(),
  ddb: { send: vi.fn() },
}));

process.env.RUNNING_SPEND_TABLE = 'test-bbg-running-spend';
process.env.METER_DEDUP_TABLE = 'test-bbg-meter-dedup';
process.env.IDENTITY_CACHE_TABLE = 'test-bbg-identity-cache';
process.env.PENDING_METER_TABLE = 'test-bbg-pending-meter';
process.env.PRINCIPALS_SEEN_TABLE = 'test-bbg-principals-seen';
process.env.AGENT_SESSIONS_TABLE = 'test-bbg-agent-sessions';
process.env.PRICING_TABLE = 'test-bbg-pricing';
process.env.BUDGETS_TABLE = 'test-bbg-budgets';
const { handler: meter } = await import('../src/meter/index.js');
const { handler: identityCache } = await import('../src/identity-cache/index.js');

const ACCOUNT = '111122223333';

interface Caller {
  description: string;
  roleName: string;
  roleArn: string;
  sessionName: string;
}

const CALLERS: Caller[] = [
  {
    // An IAM role created with a path, e.g. `aws iam create-role --path /team/ml/`.
    description: 'a role with an IAM path',
    roleName: 'BedrockCaller',
    roleArn: `arn:aws:iam::${ACCOUNT}:role/team/ml/BedrockCaller`,
    sessionName: 'worker-session',
  },
  {
    // An IAM Identity Center permission-set role.
    description: 'an SSO permission-set role',
    roleName: 'AWSReservedSSO_BedrockUsers_0123456789abcdef',
    roleArn: `arn:aws:iam::${ACCOUNT}:role/aws-reserved/sso.amazonaws.com/us-west-2/AWSReservedSSO_BedrockUsers_0123456789abcdef`,
    sessionName: 'alice@example.com',
  },
];

const sessionArn = (caller: Caller) =>
  `arn:aws:sts::${ACCOUNT}:assumed-role/${caller.roleName}/${caller.sessionName}`;

const userIdentityOf = (caller: Caller): CloudTrailUserIdentity => ({
  type: 'AssumedRole',
  arn: sessionArn(caller),
  principalId: `AROAEXAMPLEID:${caller.sessionName}`,
  accountId: ACCOUNT,
  sessionContext: {
    sessionIssuer: { type: 'Role', arn: caller.roleArn, userName: caller.roleName },
  },
});

const invocationLog = (caller: Caller, requestId: string): BedrockInvocationLog => ({
  schemaType: 'ModelInvocationLog',
  timestamp: '2026-11-17T06:46:34Z',
  region: 'us-west-2',
  requestId,
  operation: 'Converse',
  modelId: 'anthropic.claude-sonnet-4-6',
  input: { inputTokenCount: 1200 },
  output: { outputTokenCount: 300 },
  identity: { arn: sessionArn(caller) },
});

const cloudTrailEvent = (caller: Caller, requestId: string) => ({
  'detail-type': 'AWS API Call via CloudTrail',
  detail: {
    eventVersion: '1.09',
    eventTime: '2026-11-17T06:46:33Z',
    eventSource: 'bedrock.amazonaws.com',
    eventName: 'Converse',
    awsRegion: 'us-west-2',
    requestID: requestId,
    userIdentity: userIdentityOf(caller),
    requestParameters: { modelId: 'anthropic.claude-sonnet-4-6' },
  },
}) as unknown as EventBridgeEvent<'AWS API Call via CloudTrail', never>;

const deliverLog = (log: BedrockInvocationLog) => meter({
  'detail-type': 'bbg.bedrock-invocation',
  detail: { sourceRegion: 'us-west-2', cwlMessage: JSON.stringify(log) },
});

// In-memory IdentityCache and PendingMeter tables shared by both Lambdas.
const tables = new Map<string, Map<string, Record<string, unknown>>>();
const table = (name: string | undefined) => {
  const key = name ?? '';
  if (!tables.has(key)) tables.set(key, new Map());
  return tables.get(key)!;
};

/** Principal of every primary (non-lens) RunningSpend row written for `requestId`. */
const spendPrincipals = (requestId: string): string[] => vi.mocked(ddb.send).mock.calls
  .map(([command]): unknown => command)
  .flatMap((command) => (command instanceof TransactWriteCommand ? [command.input.TransactItems!] : []))
  .filter(([marker]) => JSON.stringify(marker.Put?.Item ?? {}).includes(requestId))
  .filter(([, spend]) => spend.Update!.ExpressionAttributeValues?.[':ilens'] === undefined)
  .map(([, spend]) => spend.Update!.Key!.principal as string);

beforeEach(() => {
  tables.clear();
  // IAM in the caller's account: GetRole answers with the role's full ARN;
  // the roles carry no tags.
  vi.spyOn(IAMClient.prototype, 'send').mockImplementation((async (command: unknown) => {
    if (command instanceof GetRoleCommand) {
      const caller = CALLERS.find((c) => c.roleName === command.input.RoleName);
      if (!caller) throw Object.assign(new Error('role not found'), { name: 'NoSuchEntityException' });
      return { Role: { RoleName: caller.roleName, Arn: caller.roleArn } };
    }
    return { Tags: [] };
  }) as never);
  // identity-cache emits bbg.identity-arrived for a parked log; keep it local.
  vi.spyOn(EventBridgeClient.prototype, 'send').mockImplementation(
    (async () => ({ FailedEntryCount: 0, Entries: [] })) as never,
  );
  vi.mocked(ddb.send).mockImplementation((async (command: unknown) => {
    if (command instanceof PutCommand) {
      const { TableName, Item } = command.input;
      table(TableName).set(Item!.requestId as string, Item!);
      return {};
    }
    if (command instanceof GetCommand) {
      const { TableName, Key } = command.input;
      const item = Key?.requestId ? table(TableName).get(Key.requestId as string) : undefined;
      return item ? { Item: item } : {};
    }
    return {};
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe.each(CALLERS)('meter principal key for $description', (caller) => {
  // The principal key Budgets and the Identities page use for this caller.
  const budgetPrincipal = canonicalize(userIdentityOf(caller)).principal;

  it('keys the spend by the budget principal when CloudTrail arrives before the log', async () => {
    const requestId = `req-ct-first-${caller.roleName}`;
    await identityCache(cloudTrailEvent(caller, requestId));
    await deliverLog(invocationLog(caller, requestId));

    expect(spendPrincipals(requestId)).toEqual([budgetPrincipal]);
  });

  it('keys the spend by the same budget principal when the log arrives before CloudTrail', async () => {
    const requestId = `req-log-first-${caller.roleName}`;
    await deliverLog(invocationLog(caller, requestId));
    await identityCache(cloudTrailEvent(caller, requestId));

    expect(spendPrincipals(requestId)).toEqual([budgetPrincipal]);
  });
});
