/**
 * A failed PendingMeter lookup must fail the identity-cache invocation.
 *
 * When the meter sees a Bedrock invocation log before CloudTrail has
 * delivered the caller's identity, it parks the log in PendingMeter (1h TTL).
 * identity-cache completes the join: it writes IdentityCache, reads
 * PendingMeter for the requestId and, when a parked log is there, emits
 * bbg.identity-arrived so the meter drains it. Nothing else drains the row.
 *
 * If that PendingMeter read fails (throttling, a transient network error),
 * the handler must not report success: the error propagates so the async
 * Lambda retry / DLQ re-runs the invocation, and the retry emits
 * identity-arrived for the parked log.
 */
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { IAMClient, ListRoleTagsCommand, ListUserTagsCommand } from '@aws-sdk/client-iam';
import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { EventBridgeEvent } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { ddb } from '../src/shared/ddb.js';

process.env.IDENTITY_CACHE_TABLE = 'test-bbg-identity-cache';
process.env.PENDING_METER_TABLE = 'test-bbg-pending-meter';
process.env.AGENT_SESSIONS_TABLE = 'test-bbg-agent-sessions';
process.env.PRINCIPALS_SEEN_TABLE = 'test-bbg-principals-seen';

const ddbMock = mockClient(ddb);
const eventsMock = mockClient(EventBridgeClient);
const iamMock = mockClient(IAMClient);

const { handler } = await import('../src/identity-cache/index.js');

const REQUEST_ID = 'req-parked-1';
const MODEL_ID = 'anthropic.claude-3-5-sonnet-20240620-v1:0';

const throttled = (): Error =>
  Object.assign(new Error('Rate of requests exceeds the allowed throughput.'), {
    name: 'ProvisionedThroughputExceededException',
  });

const cloudTrailEvent = (): EventBridgeEvent<'AWS API Call via CloudTrail', never> =>
  ({
    version: '0',
    id: 'evt-1',
    'detail-type': 'AWS API Call via CloudTrail',
    source: 'aws.bedrock',
    account: '123456789012',
    time: '2026-11-03T10:00:00Z',
    region: 'us-east-1',
    resources: [],
    detail: {
      eventVersion: '1.08',
      eventTime: '2026-11-03T10:00:00Z',
      eventSource: 'bedrock.amazonaws.com',
      eventName: 'InvokeModel',
      awsRegion: 'us-east-1',
      requestID: REQUEST_ID,
      userIdentity: {
        type: 'IAMUser',
        arn: 'arn:aws:iam::123456789012:user/alice',
        accountId: '123456789012',
        principalId: 'AIDAEXAMPLE',
        userName: 'alice',
      },
      requestParameters: { modelId: MODEL_ID },
    },
  }) as unknown as EventBridgeEvent<'AWS API Call via CloudTrail', never>;

let pendingGets: number;

beforeEach(() => {
  ddbMock.reset();
  eventsMock.reset();
  iamMock.reset();
  pendingGets = 0;

  iamMock.on(ListUserTagsCommand).resolves({ Tags: [] });
  iamMock.on(ListRoleTagsCommand).resolves({ Tags: [] });
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(UpdateCommand).resolves({});
  // The meter has parked this request's log in PendingMeter. The first read
  // of it is throttled; any later read finds the row.
  ddbMock.on(GetCommand).callsFake(async () => {
    pendingGets += 1;
    if (pendingGets === 1) throw throttled();
    return { Item: { requestId: REQUEST_ID, modelId: MODEL_ID } };
  });
  eventsMock.on(PutEventsCommand).resolves({ FailedEntryCount: 0, Entries: [{ EventId: 'e-1' }] });
});

describe('identity-cache PendingMeter lookup failure', () => {
  it('fails the invocation instead of returning ok without emitting identity-arrived', async () => {
    await expect(handler(cloudTrailEvent())).rejects.toThrow(
      'Rate of requests exceeds the allowed throughput.',
    );

    const identityWritten = ddbMock
      .commandCalls(PutCommand)
      .some((c) => c.args[0].input.TableName === 'test-bbg-identity-cache');
    expect(identityWritten).toBe(true);
    expect(pendingGets).toBe(1);
    expect(eventsMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  it('emits identity-arrived for the parked log when the failed invocation is retried', async () => {
    await expect(handler(cloudTrailEvent())).rejects.toThrow();
    await expect(handler(cloudTrailEvent())).resolves.toEqual({ ok: true });

    const puts = eventsMock.commandCalls(PutEventsCommand);
    expect(puts).toHaveLength(1);
    const entry = puts[0].args[0].input.Entries?.[0];
    expect(entry?.DetailType).toBe('bbg.identity-arrived');
    expect(JSON.parse(entry?.Detail ?? '{}')).toMatchObject({
      requestId: REQUEST_ID,
      modelId: MODEL_ID,
    });
  });
});
