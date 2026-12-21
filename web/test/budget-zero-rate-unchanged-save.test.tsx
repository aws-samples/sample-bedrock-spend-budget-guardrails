import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { AdminBudgets } from '../src/pages/AdminBudgets';
import { api, type BudgetRow } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// The Budgets table, the manifest export and the Defaults form all treat a
// stored rpm or tpm of 0 as "no rate limit" (they only show or export the
// value when it is > 0). Opening such a budget and pressing Save without
// touching anything must still save it: an unchanged edit sends an empty
// body, as it does for every other stored shape.

vi.mock('../src/api/client', () => ({
  api: { listBudgets: vi.fn(), listSpend: vi.fn(), updateBudget: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const TARGET = 'model#amazon.nova-micro-v1:0';
const withBlock = [{ at: 80, action: 'warn' as const }, { at: 100, action: 'block' as const }];

const row = (name: string, fields: Partial<BudgetRow>): BudgetRow =>
  ({ principal: `principal#sourceIdentity#${name}`, target: TARGET, enabled: true, ...fields }) as BudgetRow;

/** Open the edit form for `budget`, press Save without changing anything, and report what happened. */
const saveUnchanged = async (budget: BudgetRow): Promise<{ body?: unknown; error?: string }> => {
  vi.mocked(api.listBudgets).mockResolvedValue({ items: [budget] });
  vi.mocked(api.listSpend).mockResolvedValue({ period: 'monthly', items: [] });
  vi.mocked(api.updateBudget).mockResolvedValue(budget);
  render(<MemoryRouter><AdminBudgets config={config} /></MemoryRouter>);
  const tr = (await screen.findByText(budget.principal.split('#').pop()!)).closest('tr')!;
  fireEvent.click(within(tr).getByRole('button', { name: 'Edit' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
  const dialog = screen.getByRole('dialog');
  // The form's error text is rendered more than once (visible text and a live region).
  const formError = () => within(dialog).queryAllByText(/must be positive numbers|cannot have rpm/)[0];
  await waitFor(() => {
    expect(vi.mocked(api.updateBudget).mock.calls.length > 0 || formError() !== undefined).toBe(true);
  });
  const call = vi.mocked(api.updateBudget).mock.calls[0];
  return { body: call?.[3], error: formError()?.textContent ?? undefined };
};

describe('an unchanged save of a budget stored with a zero rate limit', () => {
  it('saves a budget stored with tpm 0 and sends no field', async () => {
    const result = await saveUnchanged(
      row('zero-tpm', { limitUsd: 10, action: 'deny', thresholds: withBlock, rpm: 20, tpm: 0, rateWindowSeconds: 60 }),
    );
    expect(result).toEqual({ body: {}, error: undefined });
  });

  it('saves an unlimited budget stored with rpm 0 and sends no field', async () => {
    const result = await saveUnchanged(
      row('unlimited-zero-rpm', { limitUsd: 0, action: 'alert', unlimited: true, rpm: 0 }),
    );
    expect(result).toEqual({ body: {}, error: undefined });
  });
});
