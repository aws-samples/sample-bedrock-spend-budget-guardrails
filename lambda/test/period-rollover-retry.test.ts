import {
  DeletePolicyCommand,
  DetachUserPolicyCommand,
  IAMClient,
  ListEntitiesForPolicyCommand,
  ListPolicyVersionsCommand,
} from '@aws-sdk/client-iam';
import { DynamoDBDocumentClient, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { beforeEach, describe, expect, it } from 'vitest';

// Both handlers read their table names at module load. AWS_ACCOUNT_ID matches
// the policy ARNs' account so the in-process IAMClient (mocked) is used.
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
process.env.BUDGETS_TABLE = 'test-budgets';
process.env.PRINCIPAL_ACTIVITY_TABLE = 'test-principal-activity';
process.env.AWS_ACCOUNT_ID = '123456789012';

const iamMock = mockClient(IAMClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

const PRINCIPAL = 'principal#arn:aws:iam::123456789012:user/alice';
const TARGET = 'model#x';
const CLOSED_PERIOD = '2026-04';
const CURRENT_PERIOD = '2026-05';
const CLOSED_SK = `period#${CLOSED_PERIOD}#target#${TARGET}`;
const CURRENT_SK = `period#${CURRENT_PERIOD}#target#${TARGET}`;
const CLOSED_POLICY = 'arn:aws:iam::123456789012:policy/bbg-deny-abc123def456-2026-04';
const CURRENT_POLICY = 'arn:aws:iam::123456789012:policy/bbg-deny-abc123def456-2026-05';

interface Row {
  principal: string;
  sk: string;
  period: string;
  target: string;
  enforcementPolicyArn?: string;
}

// A small in-memory RunningSpend table and IAM account, so that a retried
// rollover sees exactly what the first (failed) invocation left behind.
let rows: Map<string, Row>;
let policies: Map<string, Set<string>>; // policy ARN -> attached user names
let failNextStampClear: boolean;

const awsError = (name: string, message: string): Error => Object.assign(new Error(message), { name });

beforeEach(() => {
  iamMock.reset();
  ddbMock.reset();
  rows = new Map();
  policies = new Map();
  failNextStampClear = false;

  ddbMock.on(QueryCommand).callsFake(async (input: Record<string, unknown>) => {
    const values = input.ExpressionAttributeValues as Record<string, string>;
    const all = [...rows.values()].sort((a, b) => a.sk.localeCompare(b.sk));
    if (input.IndexName === 'byPeriod') {
      return { Items: all.filter((r) => r.period === values[':p']).map((r) => ({ ...r })) };
    }
    // Admin release: principal key + `target = :t AND attribute_exists(enforcementPolicyArn)`.
    return {
      Items: all
        .filter((r) => r.principal === values[':p'] && r.target === values[':t'] && r.enforcementPolicyArn)
        .map((r) => ({ ...r })),
    };
  });
  ddbMock.on(UpdateCommand).callsFake(async (input: Record<string, unknown>) => {
    const key = input.Key as { sk: string };
    const values = input.ExpressionAttributeValues as Record<string, string>;
    const row = rows.get(key.sk);
    if (!row || row.enforcementPolicyArn !== values[':arn']) {
      throw awsError('ConditionalCheckFailedException', 'The conditional request failed');
    }
    if (failNextStampClear) {
      failNextStampClear = false;
      throw awsError('InternalServerError', 'Internal server error');
    }
    delete row.enforcementPolicyArn;
    return {};
  });
  ddbMock.on(PutCommand).resolves({});

  iamMock.on(ListEntitiesForPolicyCommand).callsFake(async (input: { PolicyArn: string }) => {
    const attached = policies.get(input.PolicyArn);
    if (!attached) throw awsError('NoSuchEntityException', `Policy ${input.PolicyArn} does not exist`);
    return { PolicyUsers: [...attached].map((UserName) => ({ UserName })), PolicyRoles: [] };
  });
  iamMock.on(DetachUserPolicyCommand).callsFake(async (input: { PolicyArn: string; UserName: string }) => {
    policies.get(input.PolicyArn)?.delete(input.UserName);
    return {};
  });
  iamMock.on(ListPolicyVersionsCommand).resolves({ Versions: [] });
  iamMock.on(DeletePolicyCommand).callsFake(async (input: { PolicyArn: string }) => {
    policies.delete(input.PolicyArn);
    return {};
  });
});

const rolloverHandler = async () => (await import('../src/period-rollover/index.js')).handler;

// The closed period's deny is attached and stamped. The first rollover
// invocation deletes the policy but its stamp-clear write fails with a
// transient DynamoDB error, so the invocation fails and Lambda retries it
// with the same payload.
const rolloverFailsAfterDeleteThenRetries = async () => {
  rows.set(CLOSED_SK, {
    principal: PRINCIPAL,
    sk: CLOSED_SK,
    period: CLOSED_PERIOD,
    target: TARGET,
    enforcementPolicyArn: CLOSED_POLICY,
  });
  policies.set(CLOSED_POLICY, new Set(['alice']));

  const handler = await rolloverHandler();
  failNextStampClear = true;
  await expect(handler({ period: CLOSED_PERIOD })).rejects.toThrow('Internal server error');
  expect(policies.has(CLOSED_POLICY)).toBe(false);

  await handler({ period: CLOSED_PERIOD });
};

describe('period-rollover retried after a failed stamp clear', () => {
  it('clears the closed-period stamp once the deny policy is already gone', async () => {
    await rolloverFailsAfterDeleteThenRetries();

    // The deny policy no longer exists, so the retry must not leave the
    // closed-period row reporting it as active enforcement.
    expect(rows.get(CLOSED_SK)?.enforcementPolicyArn).toBeUndefined();
  }, 10_000);

  it('lets an admin release the current-period deny afterwards', async () => {
    await rolloverFailsAfterDeleteThenRetries();

    // The principal then breaches the new period's budget and is denied.
    rows.set(CURRENT_SK, {
      principal: PRINCIPAL,
      sk: CURRENT_SK,
      period: CURRENT_PERIOD,
      target: TARGET,
      enforcementPolicyArn: CURRENT_POLICY,
    });
    policies.set(CURRENT_POLICY, new Set(['alice']));

    const { handler } = await import('../src/api/budgets/index.js');
    const event = {
      routeKey: 'POST /admin/budget/release',
      requestContext: {
        authorizer: { jwt: { claims: { 'bbg:scope': '["*"]', 'cognito:groups': ['BBG-Admin-Wildcard'] } } },
      },
      queryStringParameters: { principal: PRINCIPAL, target: TARGET },
      isBase64Encoded: false,
    } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
    const res = (await handler(event)) as { statusCode: number; body: string };

    expect({ statusCode: res.statusCode, body: JSON.parse(res.body) }).toMatchObject({
      statusCode: 200,
      body: { released: true },
    });
    expect(policies.has(CURRENT_POLICY)).toBe(false);
    expect(rows.get(CURRENT_SK)?.enforcementPolicyArn).toBeUndefined();
  }, 10_000);
});

describe('deny policy already gone (nearby inputs)', () => {
  const stampRow = (sk: string, period: string, policyArn: string) =>
    rows.set(sk, { principal: PRINCIPAL, sk, period, target: TARGET, enforcementPolicyArn: policyArn });

  const release = async () => {
    const { handler } = await import('../src/api/budgets/index.js');
    const res = (await handler({
      routeKey: 'POST /admin/budget/release',
      requestContext: {
        authorizer: { jwt: { claims: { 'bbg:scope': '["*"]', 'cognito:groups': ['BBG-Admin-Wildcard'] } } },
      },
      queryStringParameters: { principal: PRINCIPAL, target: TARGET },
      isBase64Encoded: false,
    } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer)) as { statusCode: number; body: string };
    return { statusCode: res.statusCode, body: JSON.parse(res.body) };
  };

  it('rollover clears the stamp when the policy is deleted between detach and delete', async () => {
    stampRow(CLOSED_SK, CLOSED_PERIOD, CLOSED_POLICY);
    policies.set(CLOSED_POLICY, new Set(['alice']));
    // A concurrent admin release deletes it first.
    iamMock.on(DeletePolicyCommand).rejects(awsError('NoSuchEntityException', 'Policy does not exist'));

    const handler = await rolloverHandler();
    await handler({ period: CLOSED_PERIOD });

    expect(policies.get(CLOSED_POLICY)?.size).toBe(0);
    expect(rows.get(CLOSED_SK)?.enforcementPolicyArn).toBeUndefined();
  }, 10_000);

  it('admin release clears a current-period stamp whose policy no longer exists', async () => {
    stampRow(CURRENT_SK, CURRENT_PERIOD, CURRENT_POLICY);

    expect(await release()).toMatchObject({
      statusCode: 200,
      body: { released: true, policyArn: CURRENT_POLICY },
    });
    expect(rows.get(CURRENT_SK)?.enforcementPolicyArn).toBeUndefined();
    expect(iamMock.commandCalls(DeletePolicyCommand)).toHaveLength(0);
  }, 10_000);

  it.each(['rollover', 'admin release'])(
    '%s does not take a just-created policy that briefly reads as missing for a deleted one',
    async (path) => {
      // IAM is eventually consistent: the first ListEntitiesForPolicy right
      // after CreatePolicy can say NoSuchEntity while the deny is attached.
      const [sk, period, arn] =
        path === 'rollover' ? [CLOSED_SK, CLOSED_PERIOD, CLOSED_POLICY] : [CURRENT_SK, CURRENT_PERIOD, CURRENT_POLICY];
      stampRow(sk, period, arn);
      policies.set(arn, new Set(['alice']));
      let reads = 0;
      iamMock.on(ListEntitiesForPolicyCommand).callsFake(async (input: { PolicyArn: string }) => {
        reads += 1;
        if (reads === 1) throw awsError('NoSuchEntityException', `Policy ${input.PolicyArn} does not exist`);
        return { PolicyUsers: [...(policies.get(input.PolicyArn) ?? [])].map((UserName) => ({ UserName })), PolicyRoles: [] };
      });

      if (path === 'rollover') await (await rolloverHandler())({ period: CLOSED_PERIOD });
      else expect(await release()).toMatchObject({ statusCode: 200, body: { released: true } });

      expect(reads).toBe(2);
      expect(iamMock.commandCalls(DetachUserPolicyCommand).map((c) => c.args[0].input)).toEqual([
        { UserName: 'alice', PolicyArn: arn },
      ]);
      expect(policies.has(arn)).toBe(false);
      expect(rows.get(sk)?.enforcementPolicyArn).toBeUndefined();
    },
    10_000,
  );

  it('admin release also clears a closed-period stamp left with no policy, then releases the current deny', async () => {
    // The original F-4 end state: a retried rollover never ran, so the closed
    // row still names a deleted policy next to the current, attached deny.
    stampRow(CLOSED_SK, CLOSED_PERIOD, CLOSED_POLICY);
    stampRow(CURRENT_SK, CURRENT_PERIOD, CURRENT_POLICY);
    policies.set(CURRENT_POLICY, new Set(['alice']));

    expect(await release()).toMatchObject({ statusCode: 200, body: { released: true } });
    expect(rows.get(CLOSED_SK)?.enforcementPolicyArn).toBeUndefined();
    expect(rows.get(CURRENT_SK)?.enforcementPolicyArn).toBeUndefined();
    expect(policies.has(CURRENT_POLICY)).toBe(false);
  }, 10_000);

  it('admin release still fails, and keeps the stamp, on any other IAM error', async () => {
    stampRow(CURRENT_SK, CURRENT_PERIOD, CURRENT_POLICY);
    policies.set(CURRENT_POLICY, new Set(['alice']));
    iamMock.on(ListEntitiesForPolicyCommand).rejects(awsError('AccessDenied', 'not authorized'));

    expect(await release()).toMatchObject({ statusCode: 500 });
    expect(rows.get(CURRENT_SK)?.enforcementPolicyArn).toBe(CURRENT_POLICY);
    expect(policies.get(CURRENT_POLICY)).toEqual(new Set(['alice']));
  });

  it('rollover keeps the stamp when listing the policy fails for another reason', async () => {
    stampRow(CLOSED_SK, CLOSED_PERIOD, CLOSED_POLICY);
    policies.set(CLOSED_POLICY, new Set(['alice']));
    iamMock.on(ListEntitiesForPolicyCommand).rejects(awsError('ServiceFailure', 'try again'));

    const handler = await rolloverHandler();
    await handler({ period: CLOSED_PERIOD });

    expect(rows.get(CLOSED_SK)?.enforcementPolicyArn).toBe(CLOSED_POLICY);
  });
});
