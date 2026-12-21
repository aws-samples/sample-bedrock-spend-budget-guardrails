import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { AdminBudgets } from '../src/pages/AdminBudgets';
import { api, type BudgetRow } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// Checking "Unlimited (no enforcement)" hides the Rate limits section, and an
// unlimited budget has no rpm/tpm. Making a budget stored with an rpm or tpm
// limit unlimited therefore saves without an error about the hidden rate
// fields, and the PUT clears the stored rate limit and its window.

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
const RATE_ERROR = 'Unlimited budgets cannot have rpm or tpm rate limits.';

const cases: Record<string, { budget: BudgetRow; body: Record<string, unknown> }> = {
  'stored with rpm': {
    budget: {
      principal: 'principal#sourceIdentity#deny-warn-only', target: TARGET,
      limitUsd: 10, action: 'deny', enabled: true, rpm: 2, rateWindowSeconds: 60, thresholds: warnOnly,
    } as BudgetRow,
    body: { unlimited: true, action: 'alert', rpm: null, rateWindowSeconds: null },
  },
  'stored with tpm': {
    budget: {
      principal: 'principal#sourceIdentity#alert-rate-only', target: TARGET,
      limitUsd: 0, action: 'alert', enabled: true, tpm: 100, rateWindowSeconds: 60,
    } as BudgetRow,
    body: { unlimited: true, action: 'alert', tpm: null, rateWindowSeconds: null },
  },
};

const clickUnlimited = () => {
  let el: HTMLElement | null = within(screen.getByRole('dialog')).getByText('Unlimited (no enforcement)');
  while (el && !el.querySelector('input[type="checkbox"]')) el = el.parentElement;
  const box = el?.querySelector('input[type="checkbox"]');
  expect(box).toBeTruthy();
  fireEvent.click(box as HTMLElement);
};

describe('making a rate-limited budget unlimited', () => {
  for (const [name, { budget, body }] of Object.entries(cases)) {
    it(`saves a stored unlimited row with a hidden rate limit unchanged (${name})`, async () => {
      // C2 scan 5b F-20 names this case too: the stored row is already
      // unlimited and has a rate limit. An unchanged Save must not fail on
      // a field the admin cannot see, and must not rewrite it.
      vi.mocked(api.listBudgets).mockResolvedValue({ items: [{ ...budget, unlimited: true, action: 'alert' }] });
      vi.mocked(api.listSpend).mockResolvedValue({ period: 'monthly', items: [] });
      vi.mocked(api.updateBudget).mockResolvedValue({ ...budget, unlimited: true });
      render(<MemoryRouter><AdminBudgets config={config} /></MemoryRouter>);
      fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(api.updateBudget).toHaveBeenCalledTimes(1));
      expect(vi.mocked(api.updateBudget).mock.calls[0][3]).toEqual({});
      expect(screen.queryByText('Unlimited budgets cannot have rpm or tpm rate limits.')).toBeNull();
    });

    it(`saves and clears the hidden rate limit (${name})`, async () => {
      vi.mocked(api.listBudgets).mockResolvedValue({ items: [budget] });
      vi.mocked(api.listSpend).mockResolvedValue({ period: 'monthly', items: [] });
      vi.mocked(api.updateBudget).mockResolvedValue(budget);
      render(<MemoryRouter><AdminBudgets config={config} /></MemoryRouter>);
      const tr = (await screen.findByText(budget.principal.split('#').pop()!)).closest('tr')!;
      fireEvent.click(within(tr).getByRole('button', { name: 'Edit' }));

      const dialog = within(screen.getByRole('dialog'));
      expect(dialog.getByText('Requests per window')).toBeTruthy();
      clickUnlimited();
      expect(dialog.queryByText('Requests per window')).toBeNull();
      expect(dialog.queryByText('Tokens per window')).toBeNull();

      fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
      await waitFor(() =>
        expect(vi.mocked(api.updateBudget).mock.calls.length > 0 || dialog.queryByText(RATE_ERROR) !== null).toBe(true),
      );
      expect(dialog.queryByText(RATE_ERROR)?.textContent ?? null).toBeNull();
      expect(api.updateBudget).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.updateBudget).mock.calls[0][3]).toEqual(body);
    });
  }
});
