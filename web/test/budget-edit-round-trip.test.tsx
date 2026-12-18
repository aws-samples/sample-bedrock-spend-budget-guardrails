import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { AdminBudgets } from '../src/pages/AdminBudgets';
import { api, type BudgetRow } from '../src/api/client';
import type { BbgConfig } from '../src/config';
import createWrapper from '@cloudscape-design/components/test-utils/dom';

// The Budgets page never changes a stored field as a side effect. An edit
// sends only the fields the admin changed, so saving any budget unchanged
// sends an empty body, and `PUT /admin/budget` keeps every field a body
// leaves out (lambda/test/api-budget-put-unchanged.test.ts runs the same
// shapes through the API with that empty body: the stored item comes back
// identical apart from `updatedAt`). `action`, which decides whether rate
// limits deny, changes only when the admin adds or removes the Block step
// or toggles unlimited.

vi.mock('../src/api/client', () => ({
  api: { listBudgets: vi.fn(), listSpend: vi.fn(), updateBudget: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const TARGET = 'model#amazon.nova-micro-v1:0';
const warnOnly = [{ at: 80, action: 'warn' as const }, { at: 100, action: 'warn' as const }];
const withBlock = [{ at: 80, action: 'warn' as const }, { at: 100, action: 'block' as const }];

/** Every stored budget shape: the SPA's own, the API-only ones, defaults and manifest rows. */
const SHAPES: Record<string, Omit<BudgetRow, 'principal' | 'target'> & Record<string, unknown>> = {
  'alert-no-thresholds': { limitUsd: 10, action: 'alert', enabled: true, rpm: 2 },
  'alert-warn-only': { limitUsd: 10, action: 'alert', enabled: true, rpm: 2, thresholds: warnOnly },
  'alert-with-block': { limitUsd: 10, action: 'alert', enabled: true, rpm: 2, thresholds: withBlock },
  'alert-rate-only': { limitUsd: 0, action: 'alert', enabled: true, tpm: 100 },
  'deny-warn-only': { limitUsd: 10, action: 'deny', enabled: true, rpm: 2, thresholds: warnOnly },
  'deny-no-thresholds': { limitUsd: 10, action: 'deny', enabled: true, rpm: 2 },
  'deny-with-block': { limitUsd: 10, action: 'deny', enabled: true, rpm: 2, thresholds: withBlock },
  'deny-rate-only': { limitUsd: 0, action: 'deny', enabled: true, rpm: 2 },
  'default-warn-only': { limitUsd: 5, action: 'deny', enabled: true, rpm: 2, thresholds: warnOnly, source: 'default', window: 'monthly' },
  'manifest-no-thresholds': { limitUsd: 5, action: 'alert', enabled: true, rpm: 2, source: 'manifest' },
  'manifest-warn-only': { limitUsd: 5, action: 'alert', enabled: true, rpm: 2, thresholds: warnOnly, source: 'manifest' },
  'manifest-with-block': { limitUsd: 5, action: 'deny', enabled: true, rpm: 2, thresholds: withBlock, source: 'manifest' },
  unlimited: { limitUsd: 0, action: 'alert', enabled: true, unlimited: true },
  // API-only shapes: unlimited stored as deny, or with no action at all.
  'unlimited-deny': { limitUsd: 0, action: 'deny', enabled: true, unlimited: true },
  'unlimited-no-action': { limitUsd: 0, enabled: true, unlimited: true } as never,
  'full-rate-and-condition': {
    limitUsd: 10, action: 'deny', enabled: true, thresholds: withBlock, window: 'weekly',
    rpm: 20, tpm: 5000, rateWindowSeconds: 300, condition: { tagKey: 'team', tagValue: 'ml' },
  },
  'three-decimal-limit': { limitUsd: 0.125, action: 'deny', enabled: true },
  'window-without-rate': { limitUsd: 10, action: 'deny', enabled: true, rateWindowSeconds: 900 },
  disabled: { limitUsd: 10, action: 'deny', enabled: false, rpm: 2 },
};

const rowFor = (name: string): BudgetRow =>
  ({ principal: `principal#sourceIdentity#${name}`, target: TARGET, ...SHAPES[name] }) as BudgetRow;

/** Open the edit form for `budget`, optionally act on it, press Save, and return the PUT body. */
const saveEdit = async (budget: BudgetRow, act?: () => void): Promise<Record<string, unknown>> => {
  vi.mocked(api.listBudgets).mockResolvedValue({ items: [budget] });
  vi.mocked(api.listSpend).mockResolvedValue({ period: 'monthly', items: [] });
  vi.mocked(api.updateBudget).mockResolvedValue(budget);
  render(<MemoryRouter><AdminBudgets config={config} /></MemoryRouter>);
  const tr = (await screen.findByText(budget.principal.split('#').pop()!)).closest('tr')!;
  fireEvent.click(within(tr).getByRole('button', { name: 'Edit' }));
  act?.();
  fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
  await waitFor(() => expect(api.updateBudget).toHaveBeenCalledTimes(1));
  const [, principal, target, body] = vi.mocked(api.updateBudget).mock.calls[0];
  expect({ principal, target }).toEqual({ principal: budget.principal, target: budget.target });
  return body as Record<string, unknown>;
};

describe('an unchanged save sends no field, for every stored budget shape', () => {
  for (const name of Object.keys(SHAPES)) {
    it(name, async () => {
      expect(await saveEdit(rowFor(name))).toEqual({});
    });
  }
});

describe('an explicit change sends only that change', () => {
  it('a new dollar limit sends only limitUsd', async () => {
    const body = await saveEdit(rowFor('deny-warn-only'), () => {
      const input = screen.getByDisplayValue('10.00');
      fireEvent.change(input, { target: { value: '12.50' } });
    });
    expect(body).toEqual({ limitUsd: 12.5 });
  });

  it('adding a Block step sends the thresholds and action deny', async () => {
    const body = await saveEdit(rowFor('alert-no-thresholds'), () =>
      fireEvent.click(screen.getByRole('button', { name: 'Block @100 only' })),
    );
    expect(body).toEqual({ thresholds: [{ at: 100, action: 'block' }], action: 'deny' });
  });

  it('removing the Block step sends the thresholds and action alert', async () => {
    const body = await saveEdit(rowFor('deny-with-block'), () =>
      fireEvent.click(screen.getByRole('button', { name: 'Warn @50/80/100 (no block)' })),
    );
    expect(body).toEqual({
      thresholds: [{ at: 50, action: 'warn' }, { at: 80, action: 'warn' }, { at: 100, action: 'warn' }],
      action: 'alert',
    });
  });

  it('changing the thresholds but keeping the Block step does not send action', async () => {
    const body = await saveEdit(rowFor('alert-with-block'), () =>
      fireEvent.click(screen.getByRole('button', { name: 'Block @100 only' })),
    );
    expect(body).toEqual({ thresholds: [{ at: 100, action: 'block' }] });
  });

  it('a new dollar limit on a manifest entry with no thresholds sends only limitUsd', async () => {
    const body = await saveEdit(rowFor('manifest-no-thresholds'), () => {
      fireEvent.change(screen.getByDisplayValue('5.00'), { target: { value: '7.00' } });
    });
    expect(body).toEqual({ limitUsd: 7 });
  });

  it('a window-only change on a row with no rpm or tpm sends the new window', async () => {
    const body = await saveEdit(rowFor('window-without-rate'), () => {
      const select = createWrapper(document.body)
        .findAllSelects()
        .find((s) => s.findTrigger().getElement().textContent?.includes('15 minutes'));
      expect(select).toBeTruthy();
      select!.openDropdown();
      select!.selectOptionByValue('300');
    });
    expect(body).toEqual({ rateWindowSeconds: 300 });
  });

  it('turning unlimited off on an API unlimited deny row keeps it a deny budget', async () => {
    const body = await saveEdit(rowFor('unlimited-deny'), () => {
      // The checkbox whose label is "Unlimited (no enforcement)", inside the edit dialog.
      let el: HTMLElement | null = within(screen.getByRole('dialog')).getByText('Unlimited (no enforcement)');
      while (el && !el.querySelector('input[type="checkbox"]')) el = el.parentElement;
      const box = el?.querySelector('input[type="checkbox"]');
      expect(box).toBeTruthy();
      fireEvent.click(box as HTMLElement);
    });
    expect(body).toEqual({ unlimited: false, action: 'deny' });
  });

  it('clearing only rpm while tpm stays keeps the window', async () => {
    const body = await saveEdit(rowFor('full-rate-and-condition'), () => {
      fireEvent.change(screen.getByDisplayValue('20'), { target: { value: '' } });
    });
    expect(body).toEqual({ rpm: null, rateWindowSeconds: 300 });
  });

  it('clearing the rpm limit sends rpm null and clears the window', async () => {
    const body = await saveEdit(rowFor('deny-warn-only'), () => {
      fireEvent.change(screen.getByDisplayValue('2'), { target: { value: '' } });
    });
    expect(body).toEqual({ rpm: null, rateWindowSeconds: null });
  });
});
