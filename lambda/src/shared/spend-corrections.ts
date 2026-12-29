import type { TransactWriteCommandInput } from '@aws-sdk/lib-dynamodb';
import type { DimensionKind } from './pricing.js';
import { createHash } from 'node:crypto';
import { isBedrockModelId } from './gateway-aliases.js';
import { dedupKey, primaryDedupKey } from './dedup-keys.js';

export interface SpendCorrection {
  id: string;
  effectiveAt: string;
  changes: Array<{
    principal: string;
    sk: string;
    target: string;
    period: string;
    region: string;
    spendUsd: number;
    costs: Partial<Record<DimensionKind, number>>;
    /** Only supplied for usage that was never accumulated at this target. */
    usage?: Partial<Record<DimensionKind, number>>;
    requestIds: string[];
    alreadyProcessed: boolean;
    unpricedDelta?: number;
    ttl?: number;
    /** Bedrock gateway aliases to add to the row's `gatewayAliases` set. */
    gatewayAliases?: string[];
  }>;
  /**
   * Move a zero-dollar source row atomically with the canonical update: a
   * legacy foundation-model ARN target, or a Bedrock gateway alias target
   * (`model#<alias>`) booked before the meter resolved aliases. An alias row
   * carries no `processedRequestIds` (the meter removed that set), so its
   * `requestIds` is empty and the row must have none.
   */
  deleteSource?: {
    principal: string;
    sk: string;
    lastUpdated: string;
    unpricedInvocations: number;
    requestIds: string[];
  };
  /**
   * PendingMeter payloads this correction books (requests the meter parked
   * and never joined). Removed in the same transaction, each only if it is
   * still there and was not booked already (`primaryCommitted` unset).
   */
  deletePending?: string[];
  /** Primary-model ledger deltas only; profile/lens rows must not duplicate USD. */
  ledger: Array<Record<string, unknown>>;
}

export const correctionIdFor = (c: Omit<SpendCorrection, 'id'>): string =>
  createHash('sha256').update(JSON.stringify({
    effectiveAt: c.effectiveAt, changes: c.changes, deleteSource: c.deleteSource, ledger: c.ledger,
    ...(c.deletePending ? { deletePending: c.deletePending } : {}),
  })).digest('hex').slice(0, 32);

/**
 * The MeterDedup markers the meter would have written for every request a
 * correction adds to a row (`alreadyProcessed: false`): the row marker and,
 * for a primary (non-lens) row, the target marker. With them in place a replay of
 * a moved or newly booked request, for example a metering-DLQ redrive, finds
 * its marker and is not counted again.
 */
export const replayMarkerIds = (correction: SpendCorrection): string[] =>
  correction.changes.flatMap((c) => (c.alreadyProcessed ? [] : c.requestIds.flatMap((rid) => [
    dedupKey(c.principal, c.sk, rid),
    // Identity-lens rows get the row marker only, as in the meter.
    ...(/^principal#(sso-user|sourceIdentity)#/.test(c.principal) ? [] : [primaryDedupKey(c.target, rid)]),
  ])));

export const correctionTransaction = (
  table: string, correction: SpendCorrection,
): TransactWriteCommandInput => {
  if (!/^[a-zA-Z0-9-]+-bbg-running-spend$/.test(table)
    || correction.id !== correctionIdFor(correction)
    || !Number.isFinite(Date.parse(correction.effectiveAt))
    || correction.changes.length === 0 || correction.changes.length > 90) {
    throw new Error('Invalid correction identity or table');
  }
  const transactItems: NonNullable<TransactWriteCommandInput['TransactItems']> =
    correction.changes.map((c) => {
      if (!Number.isFinite(c.spendUsd) || c.requestIds.length === 0
        || c.sk !== `period#${c.period}#target#${c.target}`
        || !/^(model|profile)#/.test(c.target)
        || (c.alreadyProcessed && c.usage && Object.keys(c.usage).length > 0)) {
        throw new Error('Invalid correction change or duplicate usage');
      }
      const values: Record<string, unknown> = {
        ':id': correction.id, ':ids': new Set([correction.id]),
        ':spend': c.spendUsd, ':period': c.period, ':target': c.target,
        ':time': correction.effectiveAt, ':skip': true,
      };
      const names: Record<string, string> = {};
      const add = ['spendUsd :spend', 'appliedCorrectionIds :ids'];
      let removeUnpriced = '';
      let retention = '';
      const conditions = ['NOT contains(appliedCorrectionIds, :id)'];
      // shortcut: these checks read the row's legacy processedRequestIds set.
      // The meter now guards replays with MeterDedup markers and removes that
      // set when it next writes the row, so an `alreadyProcessed` change only
      // passes on a row the meter has not written since (closed periods) and
      // otherwise fails closed. Check the markers instead before repairing
      // current-period rows.
      c.requestIds.forEach((id, i) => {
        values[`:rid${i}`] = id;
        conditions.push(`${c.alreadyProcessed ? '' : 'NOT '}contains(processedRequestIds, :rid${i})`);
      });
      const increment = (key: string, n: number): void => {
        if (!Number.isFinite(n)) throw new Error(`Invalid delta for ${key}`);
        const i = Object.keys(names).length;
        names[`#n${i}`] = key;
        values[`:n${i}`] = n;
        add.push(`#n${i} :n${i}`);
      };
      for (const [k, n] of Object.entries(c.costs)) increment(`cost_${k}`, n);
      for (const [k, n] of Object.entries(c.usage ?? {})) increment(`usage_${k}`, n);
      if (!c.alreadyProcessed) {
        values[':requests'] = new Set(c.requestIds);
        add.push('processedRequestIds :requests');
        increment('inputTokens', c.usage?.inputTokens ?? 0);
        increment('outputTokens', c.usage?.outputTokens ?? 0);
      }
      if (c.unpricedDelta) {
        increment('unpricedInvocations', c.unpricedDelta);
        if (c.unpricedDelta < 0) {
          values[':remaining'] = -c.unpricedDelta;
          conditions.push('unpricedInvocations >= :remaining');
          values[':unpricedIds'] = new Set(c.requestIds);
          removeUnpriced = ' DELETE unpricedRequestIds :unpricedIds';
        }
      }
      increment(`region_${c.region.replace(/-/g, '_')}`, c.spendUsd);
      if (c.gatewayAliases?.length) {
        values[':aliases'] = new Set(c.gatewayAliases);
        add.push('gatewayAliases :aliases');
      }
      if (c.ttl !== undefined) {
        names['#ttl'] = 'ttl';
        values[':ttl'] = c.ttl;
        retention = ', #ttl = if_not_exists(#ttl, :ttl)';
      }
      return {
        Update: {
          TableName: table, Key: { principal: c.principal, sk: c.sk },
          UpdateExpression: `ADD ${add.join(', ')} SET period = :period, target = :target, lastUpdated = if_not_exists(lastUpdated, :time), lastCorrectionId = :id, lastCorrectionEffectiveAt = :time, lastCorrectionSuppressLedger = :skip${retention}${removeUnpriced}`,
          ConditionExpression: conditions.join(' AND '),
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        },
      };
    });
  if (correction.deleteSource) {
    const s = correction.deleteSource;
    const legacyArn = s.sk.includes('#target#model#arn:aws:bedrock:') && s.sk.includes(':foundation-model/');
    const sourceModel = s.sk.split('#target#model#')[1] ?? '';
    const gatewayAlias = !legacyArn && sourceModel !== '' && !isBedrockModelId(sourceModel);
    if (!legacyArn && !gatewayAlias) {
      throw new Error('Only legacy foundation-model ARN or gateway alias source rows may be removed');
    }
    if (gatewayAlias && s.requestIds.length > 0) {
      throw new Error('A gateway alias source row carries no request-ID set');
    }
    const values: Record<string, unknown> = {
      ':zero': 0, ':count': s.unpricedInvocations, ':time': s.lastUpdated,
    };
    if (legacyArn) values[':requests'] = new Set(s.requestIds);
    transactItems.push({
      Delete: {
        TableName: table, Key: { principal: s.principal, sk: s.sk },
        ConditionExpression: 'spendUsd = :zero AND unpricedInvocations = :count AND lastUpdated = :time AND '
          + (legacyArn ? 'processedRequestIds = :requests' : 'attribute_not_exists(processedRequestIds)'),
        ExpressionAttributeValues: values,
      },
    });
  }
  if (correction.deletePending?.length) {
    const pendingTable = table.replace(/-bbg-running-spend$/, '-bbg-pending-meter');
    for (const requestId of correction.deletePending) {
      transactItems.push({
        Delete: {
          TableName: pendingTable, Key: { requestId },
          ConditionExpression: 'attribute_exists(requestId) AND attribute_not_exists(primaryCommitted)',
        },
      });
    }
  }
  if (transactItems.length > 100) throw new Error('A correction must fit one 100-item transaction');
  return { TransactItems: transactItems };
};
