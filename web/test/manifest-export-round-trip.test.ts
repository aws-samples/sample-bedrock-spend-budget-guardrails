import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { manifestFromCurrent } from '../src/pages/AdminManifest';
import type { BudgetRow, DefaultsConfig } from '../src/api/client';

// The Manifest page's export must carry every field a manifest apply
// compares (lambda/src/shared/manifest.ts sameBudget and the defaults diff):
// limit, window, thresholds, enabled, condition, rpm, tpm and
// rateWindowSeconds. A field the export drops reads as a change on the next
// apply, which rewrites the budget without it (for rpm/tpm: without its
// rate limits).

const budgets: BudgetRow[] = [
  {
    principal: 'principal#arn:aws:iam::123456789012:role/Agents',
    target: 'model#anthropic.claude-haiku-4-5',
    limitUsd: 25,
    action: 'deny',
    enabled: true,
    window: 'weekly',
    thresholds: [{ at: 80, action: 'warn' }, { at: 100, action: 'block' }],
    rpm: 20,
    tpm: 50000,
    rateWindowSeconds: 300,
  },
  {
    principal: 'principal#arn:aws:iam::123456789012:role/Federated',
    target: 'model#*',
    limitUsd: 0,
    action: 'deny',
    enabled: false,
    tpm: 1000,
    condition: { tagKey: 'team', tagValue: 'ml' },
  },
  {
    principal: 'principal#arn:aws:iam::123456789012:user/plain',
    target: 'model#amazon.nova-micro-v1:0',
    limitUsd: 5,
    action: 'alert',
    enabled: true,
  },
];

const defaults: DefaultsConfig = {
  enabled: true,
  limitUsd: 10,
  window: 'monthly',
  thresholds: [{ at: 100, action: 'block' }],
  rpm: 60,
  rateWindowSeconds: 900,
};

type Exported = {
  defaults?: Record<string, unknown>;
  budgets: Array<Record<string, unknown>>;
};

describe('manifest export', () => {
  const out = parse(manifestFromCurrent(budgets, defaults)) as Exported;

  it('keeps each budget rate limit and window', () => {
    expect(out.budgets[0]).toMatchObject({ rpm: 20, tpm: 50000, rateWindowSeconds: 300 });
    expect(out.budgets[1]).toMatchObject({ tpm: 1000 });
  });

  it('keeps the session-tag condition', () => {
    expect(out.budgets[1].condition).toEqual({ tagKey: 'team', tagValue: 'ml' });
  });

  it('writes no rate or condition keys for a budget that has none', () => {
    for (const key of ['rpm', 'tpm', 'rateWindowSeconds', 'condition']) {
      expect(out.budgets[2]).not.toHaveProperty(key);
    }
  });

  it('keeps the other compared fields', () => {
    expect(out.budgets[0]).toMatchObject({
      principal: budgets[0].principal,
      target: budgets[0].target,
      limitUsd: 25,
      window: 'weekly',
      thresholds: budgets[0].thresholds,
      enabled: true,
    });
    expect(out.budgets[1]).toMatchObject({ limitUsd: 0, enabled: false, window: 'monthly' });
  });

  it('leaves rpm and tpm out for an unlimited budget, which the manifest refuses them on', () => {
    const unlimited: BudgetRow = {
      principal: 'principal#arn:aws:iam::123456789012:role/Research',
      target: 'model#*',
      limitUsd: 0,
      action: 'alert',
      enabled: true,
      unlimited: true,
      rpm: 30,
      tpm: 9000,
    };
    const exported = parse(manifestFromCurrent([unlimited], undefined)) as Exported;
    expect(exported.budgets[0]).toMatchObject({ unlimited: true });
    expect(exported.budgets[0]).not.toHaveProperty('rpm');
    expect(exported.budgets[0]).not.toHaveProperty('tpm');
  });

  it('keeps the defaults rate limits', () => {
    expect(out.defaults).toMatchObject({ enabled: true, limitUsd: 10, rpm: 60, rateWindowSeconds: 900 });
    expect(out.defaults).not.toHaveProperty('tpm');
  });
});
