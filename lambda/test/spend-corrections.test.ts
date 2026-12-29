import { describe, expect, it } from 'vitest';
import { correctionIdFor, correctionTransaction, replayMarkerIds, type SpendCorrection } from '../src/shared/spend-corrections.js';

const correction = (): SpendCorrection => {
  const c = {
    effectiveAt: '2026-09-01T00:00:00Z',
    changes: [{
      principal: 'principal#arn:aws:iam::111122223333:role/Example',
      sk: 'period#2026-09#target#model#openai.gpt-6-astra',
      target: 'model#openai.gpt-6-astra', period: '2026-09', region: 'us-west-2',
      spendUsd: 0.1, costs: { inputTokens: 0.1 }, requestIds: ['request-1'],
      alreadyProcessed: true, unpricedDelta: -1,
    }],
    ledger: [{ principal: 'principal#arn:aws:iam::111122223333:role/Example',
      target: 'model#openai.gpt-6-astra', spendUsd: 0.1, effectiveAt: '2026-09-01T00:00:00Z' }],
  };
  return { ...c, id: correctionIdFor(c) };
};

describe('historical spend corrections', () => {
  it('guards both original request membership and correction idempotency without adding tokens again', () => {
    const r = correctionTransaction('prod-bbg-running-spend', correction()).TransactItems![0].Update!;
    expect(r.ConditionExpression).toContain('NOT contains(appliedCorrectionIds, :id)');
    expect(r.ConditionExpression).toContain('contains(processedRequestIds, :rid0)');
    expect(r.ConditionExpression).toContain('unpricedInvocations >= :remaining');
    expect(r.UpdateExpression).not.toContain('processedRequestIds :requests');
    expect(Object.values(r.ExpressionAttributeNames!)).not.toContain('usage_inputTokens');
  });
  it('rejects a changed plan with an old correction ID or duplicate token accumulation', () => {
    const changed = correction(); changed.changes[0].spendUsd = 10;
    expect(() => correctionTransaction('prod-bbg-running-spend', changed)).toThrow();
    const duplicate = correction(); duplicate.changes[0].usage = { inputTokens: 100 };
    duplicate.id = correctionIdFor(duplicate);
    expect(() => correctionTransaction('prod-bbg-running-spend', duplicate)).toThrow('duplicate usage');
  });
  it('atomically moves an unchanged zero-dollar ARN row and guards new request membership', () => {
    const c = correction();
    c.changes[0].alreadyProcessed = false;
    c.changes[0].usage = { outputVideoSeconds: 4.75 };
    c.changes[0].unpricedDelta = undefined;
    c.deleteSource = {
      principal: c.changes[0].principal,
      sk: 'period#2026-09#target#model#arn:aws:bedrock:us-west-2::foundation-model/luma.ray-v2:0',
      lastUpdated: c.effectiveAt, unpricedInvocations: 1, requestIds: ['request-1'],
    };
    c.id = correctionIdFor(c);
    const tx = correctionTransaction('prod-bbg-running-spend', c);
    expect(tx.TransactItems).toHaveLength(2);
    expect(tx.TransactItems![0].Update!.ConditionExpression).toContain('NOT contains(processedRequestIds, :rid0)');
    expect(tx.TransactItems![1].Delete!.ConditionExpression).toContain('spendUsd = :zero');
    expect(tx.TransactItems![1].Delete!.ConditionExpression).toContain('processedRequestIds = :requests');
  });
  it('moves an unchanged zero-dollar gateway alias row to the model it served, adding the alias', () => {
    const c = correction();
    c.changes[0] = {
      ...c.changes[0], alreadyProcessed: false, unpricedDelta: undefined,
      usage: { inputTokens: 60, outputTokens: 26 }, gatewayAliases: ['chatbot-claude'],
    };
    c.deleteSource = {
      principal: c.changes[0].principal, sk: 'period#2026-09#target#model#chatbot-claude',
      lastUpdated: c.effectiveAt, unpricedInvocations: 5, requestIds: [],
    };
    c.id = correctionIdFor(c);
    const tx = correctionTransaction('prod-bbg-running-spend', c);
    const update = tx.TransactItems![0].Update!;
    expect(update.UpdateExpression).toContain('gatewayAliases :aliases');
    expect(update.ExpressionAttributeValues![':aliases']).toEqual(new Set(['chatbot-claude']));
    const del = tx.TransactItems![1].Delete!;
    expect(del.Key).toEqual({ principal: c.changes[0].principal, sk: 'period#2026-09#target#model#chatbot-claude' });
    expect(del.ConditionExpression).toBe(
      'spendUsd = :zero AND unpricedInvocations = :count AND lastUpdated = :time AND attribute_not_exists(processedRequestIds)');
    expect(del.ExpressionAttributeValues).toEqual({ ':zero': 0, ':count': 5, ':time': c.effectiveAt });
  });
  it('refuses to remove a real model row or an alias row with a request-ID set', () => {
    const c = correction();
    c.changes[0].alreadyProcessed = false; c.changes[0].unpricedDelta = undefined;
    c.deleteSource = { principal: c.changes[0].principal, sk: 'period#2026-09#target#model#anthropic.claude-haiku-5-5',
      lastUpdated: c.effectiveAt, unpricedInvocations: 1, requestIds: [] };
    c.id = correctionIdFor(c);
    expect(() => correctionTransaction('prod-bbg-running-spend', c)).toThrow('may be removed');
    c.deleteSource.sk = 'period#2026-09#target#model#chatbot';
    c.deleteSource.requestIds = ['request-1'];
    c.id = correctionIdFor(c);
    expect(() => correctionTransaction('prod-bbg-running-spend', c)).toThrow('no request-ID set');
  });
  it('books parked PendingMeter payloads and removes each only if it is still there and unbooked', () => {
    const c = correction();
    c.changes[0] = { ...c.changes[0], principal: 'principal#unattributed#111122223333#gateway/gw_jwt',
      alreadyProcessed: false, unpricedDelta: undefined, usage: { inputTokens: 10 }, requestIds: ['req_a', 'req_b'] };
    c.deletePending = ['req_a', 'req_b'];
    c.id = correctionIdFor(c);
    const tx = correctionTransaction('prod-bbg-running-spend', c);
    expect(tx.TransactItems).toHaveLength(3);
    expect(tx.TransactItems![1].Delete).toEqual({
      TableName: 'prod-bbg-pending-meter', Key: { requestId: 'req_a' },
      ConditionExpression: 'attribute_exists(requestId) AND attribute_not_exists(primaryCommitted)',
    });
    // The pending list is part of the correction's identity.
    const changed = { ...c, deletePending: ['req_a'] };
    expect(() => correctionTransaction('prod-bbg-running-spend', changed)).toThrow('identity');
  });
  it('names the replay markers the meter writes for every request it adds, and none for repriced ones', () => {
    const c = correction();
    expect(replayMarkerIds(c)).toEqual([]);
    c.changes[0] = { ...c.changes[0], alreadyProcessed: false, unpricedDelta: undefined, requestIds: ['r1'] };
    expect(replayMarkerIds(c)).toEqual([
      'principal#arn:aws:iam::111122223333:role/Example|period#2026-09#target#model#openai.gpt-6-astra|r1',
      'primary|model#openai.gpt-6-astra|r1',
    ]);
    c.changes[0] = { ...c.changes[0], principal: 'principal#sso-user#a@example.com' };
    expect(replayMarkerIds(c)).toEqual(['principal#sso-user#a@example.com|period#2026-09#target#model#openai.gpt-6-astra|r1']);
  });
});
