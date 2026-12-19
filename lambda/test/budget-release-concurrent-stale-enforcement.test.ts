import {
  AttachUserPolicyCommand,
  CreatePolicyCommand,
  DeletePolicyCommand,
  DetachUserPolicyCommand,
  GetPolicyCommand,
  IAMClient,
  ListEntitiesForPolicyCommand,
  ListPolicyVersionsCommand,
} from '@aws-sdk/client-iam';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import type { DynamoDBRecord, DynamoDBStreamEvent } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { denyPolicyName } from '../src/shared/policies.js';

// POST /admin/budget/release while the enforcement Lambda handles an older
// stream record of the same spend row.
//
// Two metered requests land on alice's row before enforcement has handled the
// first, so both stream records carry images without enforcementPolicyArn.
// Enforcement handles the first record (create + stamp + attach). An admin
// then releases the deny while enforcement handles the second record: the
// release detaches and deletes the policy, enforcement creates it again under
// the same name, its stamp is refused because the row still carries the
// released ARN, and the release then clears that stamp. Whichever side wins,
// a deny attached to alice is recorded on her spend row, so a later release
// or the period rollover can lift it.
//
// The test keeps an in-memory RunningSpend table and IAM account, turns every
// RunningSpend write into the stream record DynamoDB emits, and only delays
// individual calls to order the two Lambdas' steps.

process.env.BUDGETS_TABLE = 'test-budgets';
process.env.RUNNING_SPEND_TABLE = 'test-running-spend';
process.env.INFERENCE_PROFILES_TABLE = 'test-inference-profiles';
process.env.AWS_ACCOUNT_ID = '123456789012';

const ACCOUNT = '123456789012';
const PRINCIPAL = `principal#arn:aws:iam::${ACCOUNT}:user/alice`;
const TARGET = 'model#anthropic.claude-opus-4-7-v1';
const PERIOD = '2026-05';
const SK = `period#${PERIOD}#target#${TARGET}`;
const POLICY_ARN = `arn:aws:iam::${ACCOUNT}:policy/${denyPolicyName(PRINCIPAL, TARGET, PERIOD)}`;

const ddbMock = mockClient(DynamoDBDocumentClient);
const iamMock = mockClient(IAMClient);

type Row = Record<string, unknown>;

// ---- In-memory RunningSpend table with a stream --------------------------
const runningSpend = new Map<string, Row>();
const stream: DynamoDBRecord[] = [];
const keyOf = (principal: unknown, sk: unknown) => `${String(principal)}|${String(sk)}`;

const conditionFailed = () =>
  Object.assign(new Error('The conditional request failed'), {
    name: 'ConditionalCheckFailedException',
  });

const writeRow = (before: Row | undefined, after: Row) => {
  runningSpend.set(keyOf(after.principal, after.sk), after);
  stream.push({
    eventName: before ? 'MODIFY' : 'INSERT',
    dynamodb: {
      Keys: marshall({ principal: after.principal, sk: after.sk }) as never,
      NewImage: marshall(after, { removeUndefinedValues: true }) as never,
      ...(before ? { OldImage: marshall(before, { removeUndefinedValues: true }) as never } : {}),
    },
  });
};

// What the meter's `ADD spendUsd :spend` upsert does to the row.
const meterAdd = (spendUsd: number) => {
  const before = runningSpend.get(keyOf(PRINCIPAL, SK));
  const after: Row = {
    ...(before ?? { principal: PRINCIPAL, sk: SK }),
    spendUsd: ((before?.spendUsd as number | undefined) ?? 0) + spendUsd,
    period: PERIOD,
    target: TARGET,
  };
  writeRow(before, after);
};

// Hooks that delay a single call, so the test can order the steps of the
// release and of the enforcement invocation that run at the same time.
let beforeStampClear: (() => Promise<void>) | undefined;
let afterStampClear: (() => void) | undefined;
let afterStampRead: (() => void) | undefined;
let beforeAttach: (() => Promise<void>) | undefined;

const applyRunningSpendUpdate = async (input: {
  Key: { principal: string; sk: string };
  UpdateExpression: string;
  ConditionExpression?: string;
  ExpressionAttributeValues?: Record<string, unknown>;
}) => {
  const values = input.ExpressionAttributeValues ?? {};
  if (input.UpdateExpression.startsWith('SET enforcementPolicyArn = :a')) {
    // enforcement stamp: attribute_not_exists(enforcementPolicyArn)
    const before = runningSpend.get(keyOf(input.Key.principal, input.Key.sk));
    if (before?.enforcementPolicyArn !== undefined) throw conditionFailed();
    writeRow(before, {
      ...(before ?? input.Key),
      enforcementPolicyArn: values[':a'],
      enforcementReason: values[':r'],
      ...(values[':m'] !== undefined ? { enforcementMetric: values[':m'] } : {}),
    });
    return {};
  }
  if (input.UpdateExpression.startsWith('REMOVE enforcementPolicyArn')) {
    // release latch: enforcementPolicyArn = :arn
    if (values[':arn'] !== undefined && beforeStampClear) await beforeStampClear();
    const before = runningSpend.get(keyOf(input.Key.principal, input.Key.sk));
    const expected = values[':arn'] ?? values[':a'];
    if (!before || before.enforcementPolicyArn !== expected) throw conditionFailed();
    const after: Row = { ...before };
    delete after.enforcementPolicyArn;
    delete after.enforcementReason;
    delete after.enforcementMetric;
    writeRow(before, after);
    if (values[':arn'] !== undefined) afterStampClear?.();
    return {};
  }
  throw new Error(`unexpected RunningSpend update: ${input.UpdateExpression}`);
};

// ---- In-memory IAM account ------------------------------------------------
const policies = new Set<string>(); // policy ARNs that exist
const userAttachments = new Map<string, Set<string>>(); // user -> attached policy ARNs

const iamError = (name: string) => Object.assign(new Error(name), { name });
const attachedTo = (user: string) => [...(userAttachments.get(user) ?? [])];

const installFakes = () => {
  ddbMock.on(GetCommand).callsFake(async (input: { TableName: string; Key: Row }) => {
    if (
      input.TableName === 'test-budgets' &&
      input.Key.principal === PRINCIPAL &&
      input.Key.target === TARGET
    ) {
      return {
        Item: {
          principal: PRINCIPAL,
          target: TARGET,
          limitUsd: 10,
          action: 'deny',
          enabled: true,
        },
      };
    }
    if (input.TableName === 'test-running-spend') {
      const row = runningSpend.get(keyOf(input.Key.principal, input.Key.sk));
      const item = row?.enforcementPolicyArn !== undefined
        ? { enforcementPolicyArn: row.enforcementPolicyArn }
        : row
          ? {}
          : undefined;
      afterStampRead?.();
      return item ? { Item: item } : {};
    }
    return {};
  });
  ddbMock.on(QueryCommand).callsFake(
    async (input: { TableName: string; IndexName?: string; ExpressionAttributeValues: Row }) => {
      if (input.TableName === 'test-running-spend' && !input.IndexName) {
        // Admin release: `principal = :p`, filter `target = :t AND attribute_exists(enforcementPolicyArn)`.
        const v = input.ExpressionAttributeValues;
        const items = [...runningSpend.values()]
          .filter((r) => r.principal === v[':p'] && r.target === v[':t'] && r.enforcementPolicyArn)
          .sort((a, b) => String(a.sk).localeCompare(String(b.sk)));
        return { Items: items.map((r) => ({ ...r })) };
      }
      return { Items: [] };
    },
  );
  ddbMock.on(UpdateCommand).callsFake(async (input: Parameters<typeof applyRunningSpendUpdate>[0] & { TableName: string }) => {
    if (input.TableName !== 'test-running-spend') throw new Error(`unexpected table ${input.TableName}`);
    return applyRunningSpendUpdate(input);
  });

  iamMock.on(CreatePolicyCommand).callsFake(async (input: { PolicyName: string }) => {
    const arn = `arn:aws:iam::${ACCOUNT}:policy/${input.PolicyName}`;
    if (policies.has(arn)) throw iamError('EntityAlreadyExistsException');
    policies.add(arn);
    return { Policy: { Arn: arn, PolicyName: input.PolicyName } };
  });
  iamMock.on(GetPolicyCommand).callsFake(async (input: { PolicyArn: string }) => {
    if (!policies.has(input.PolicyArn)) throw iamError('NoSuchEntityException');
    return { Policy: { Arn: input.PolicyArn } };
  });
  iamMock.on(AttachUserPolicyCommand).callsFake(async (input: { UserName: string; PolicyArn: string }) => {
    if (beforeAttach) await beforeAttach();
    if (!policies.has(input.PolicyArn)) throw iamError('NoSuchEntityException');
    const set = userAttachments.get(input.UserName) ?? new Set<string>();
    set.add(input.PolicyArn);
    userAttachments.set(input.UserName, set);
    return {};
  });
  iamMock.on(ListEntitiesForPolicyCommand).callsFake(async (input: { PolicyArn: string }) => {
    if (!policies.has(input.PolicyArn)) throw iamError('NoSuchEntityException');
    return {
      PolicyUsers: [...userAttachments.entries()]
        .filter(([, arns]) => arns.has(input.PolicyArn))
        .map(([UserName]) => ({ UserName })),
      PolicyRoles: [],
    };
  });
  iamMock.on(DetachUserPolicyCommand).callsFake(async (input: { UserName: string; PolicyArn: string }) => {
    userAttachments.get(input.UserName)?.delete(input.PolicyArn);
    return {};
  });
  iamMock.on(ListPolicyVersionsCommand).resolves({ Versions: [] });
  iamMock.on(DeletePolicyCommand).callsFake(async (input: { PolicyArn: string }) => {
    if ([...userAttachments.values()].some((arns) => arns.has(input.PolicyArn))) {
      throw iamError('DeleteConflictException');
    }
    if (!policies.delete(input.PolicyArn)) throw iamError('NoSuchEntityException');
    return {};
  });
};

const drainStreamInto = async (
  enforcement: (e: DynamoDBStreamEvent) => Promise<unknown>,
): Promise<void> => {
  for (let round = 0; round < 10 && stream.length > 0; round++) {
    const batch = stream.splice(0, stream.length);
    await enforcement({ Records: batch });
  }
  expect(stream).toHaveLength(0);
};

const loadEnforcement = async () => {
  const { metrics } = await import('../src/shared/powertools.js');
  vi.spyOn(metrics, 'publishStoredMetrics').mockImplementation(() => metrics);
  return (await import('../src/enforcement/index.js')).handler;
};

const release = async () => {
  const { handler } = await import('../src/api/budgets/index.js');
  const res = (await handler({
    routeKey: 'POST /admin/budget/release',
    requestContext: {
      authorizer: { jwt: { claims: { 'bbg:scope': '["*"]', 'cognito:groups': ['BBG-Admin-Wildcard'] } } },
    },
    queryStringParameters: { principal: PRINCIPAL, target: TARGET },
    isBase64Encoded: false,
  } as never)) as { statusCode: number; body: string };
  return { statusCode: res.statusCode, body: JSON.parse(res.body) as Record<string, unknown> };
};

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

beforeEach(() => {
  ddbMock.reset();
  iamMock.reset();
  runningSpend.clear();
  stream.length = 0;
  policies.clear();
  userAttachments.clear();
  beforeStampClear = undefined;
  afterStampClear = undefined;
  afterStampRead = undefined;
  beforeAttach = undefined;
  installFakes();
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('admin release racing enforcement of an older stream record of the same row', () => {
  it('never leaves a deny attached that no spend row records', async () => {
    const enforcement = await loadEnforcement();
    vi.setSystemTime(new Date('2026-05-20T12:00:00Z'));

    // Two metered requests before enforcement handles the first one: both
    // stream records carry unstamped images.
    meterAdd(12.5);
    const firstRecord = stream.splice(0, stream.length);
    meterAdd(0.5);
    const secondRecord = stream.splice(0, stream.length);

    // Enforcement handles the first record: alice is denied and the row stamped.
    await enforcement({ Records: firstRecord });
    expect(attachedTo('alice')).toEqual([POLICY_ARN]);
    expect(runningSpend.get(keyOf(PRINCIPAL, SK))?.enforcementPolicyArn).toBe(POLICY_ARN);
    await drainStreamInto(enforcement); // the stamp's own MODIFY (bookkeeping only)

    // The admin releases while enforcement handles the second record: the
    // release detaches and deletes the policy and waits before clearing the
    // stamp until enforcement has read the row; an attach by enforcement
    // waits until the stamp is cleared.
    const releaseReachedStampClear = deferred();
    const enforcementReadStamp = deferred();
    const stampCleared = deferred();
    beforeStampClear = async () => {
      releaseReachedStampClear.resolve();
      await enforcementReadStamp.promise;
    };
    afterStampRead = () => enforcementReadStamp.resolve();
    afterStampClear = () => stampCleared.resolve();
    beforeAttach = () => stampCleared.promise;

    const releasing = release();
    await releaseReachedStampClear.promise;
    expect(attachedTo('alice')).toEqual([]);
    expect(policies.has(POLICY_ARN)).toBe(false);
    const enforcing = enforcement({ Records: secondRecord });
    const [released] = await Promise.all([releasing, enforcing]);
    beforeStampClear = undefined;
    afterStampClear = undefined;
    afterStampRead = undefined;
    beforeAttach = undefined;
    await drainStreamInto(enforcement);

    const stamp = runningSpend.get(keyOf(PRINCIPAL, SK))?.enforcementPolicyArn;
    const attached = attachedTo('alice');
    // Either the release won (alice is unblocked) or the re-enforcement won
    // (its deny is recorded on the spend row, so release/rollover can find it).
    expect
      .soft(
        { releaseResponse: released.body, attachedToAlice: attached, spendRowStamp: stamp },
        'a deny attached to alice must be recorded on her spend row',
      )
      .toEqual({
        releaseResponse: released.body,
        attachedToAlice: attached,
        spendRowStamp: attached.length > 0 ? attached[0] : undefined,
      });

    // A second release must be able to lift whatever deny is still attached.
    const again = await release();
    expect({ secondRelease: again.body, attachedToAlice: attachedTo('alice') }).toEqual({
      secondRelease: again.body,
      attachedToAlice: [],
    });
  }, 15_000);
});
