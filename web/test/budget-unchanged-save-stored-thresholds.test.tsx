import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { AdminBudgets } from '../src/pages/AdminBudgets';
import { api, type BudgetRow, type Threshold } from '../src/api/client';
import type { BbgConfig } from '../src/config';
import createWrapper from '@cloudscape-design/components/test-utils/dom';

// The Default budget page saves its thresholds without the Budgets page's
// threshold checks, so a budget materialized from the defaults can be stored
// with thresholds the edit dialog does not accept from a new entry (out of
// order, or a Block step that is not last). Saving such a budget unchanged
// sends an empty body, like every other stored shape: the thresholds are
// checked only when the save sends them.

vi.mock('../src/api/client', () => ({
  api: { listBudgets: vi.fn(), listSpend: vi.fn(), updateBudget: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const TARGET = 'model#amazon.nova-micro-v1:0';

const defaultRow = (name: string, thresholds: Threshold[]): BudgetRow =>
  ({
    principal: `principal#sourceIdentity#${name}`,
    target: TARGET,
    limitUsd: 5,
    action: thresholds.some((t) => t.action === 'block') ? 'deny' : 'alert',
    enabled: true,
    window: 'monthly',
    source: 'default',
    thresholds,
  }) as BudgetRow;

/** Open the edit form for `budget`, press Save without changes, and report the form error and PUT calls. */
const saveUnchanged = async (budget: BudgetRow): Promise<{ formError: string | undefined; calls: unknown[][] }> => {
  vi.mocked(api.listBudgets).mockResolvedValue({ items: [budget] });
  vi.mocked(api.listSpend).mockResolvedValue({ period: 'monthly', items: [] });
  vi.mocked(api.updateBudget).mockResolvedValue(budget);
  render(<MemoryRouter><AdminBudgets config={config} /></MemoryRouter>);
  const tr = (await screen.findByText(budget.principal.split('#').pop()!)).closest('tr')!;
  fireEvent.click(within(tr).getByRole('button', { name: 'Edit' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
  await waitFor(() => {
    const shownError = createWrapper(document.body).findForm()?.findError()?.getElement().textContent;
    expect(Boolean(shownError) || vi.mocked(api.updateBudget).mock.calls.length > 0).toBe(true);
  });
  const formError = createWrapper(document.body).findForm()?.findError()?.getElement().textContent ?? undefined;
  return { formError, calls: vi.mocked(api.updateBudget).mock.calls };
};

describe('an unchanged save of a default-sourced budget sends no field, whatever thresholds it was stored with', () => {
  it('thresholds stored out of order', async () => {
    const budget = defaultRow('out-of-order', [{ at: 90, action: 'warn' }, { at: 80, action: 'warn' }]);
    const { formError, calls } = await saveUnchanged(budget);
    expect(formError).toBeUndefined();
    expect(calls).toEqual([[config, budget.principal, budget.target, {}]]);
  });

  it('a Block step stored before a warn step', async () => {
    const budget = defaultRow('block-not-last', [{ at: 100, action: 'block' }, { at: 120, action: 'warn' }]);
    const { formError, calls } = await saveUnchanged(budget);
    expect(formError).toBeUndefined();
    expect(calls).toEqual([[config, budget.principal, budget.target, {}]]);
  });
});
