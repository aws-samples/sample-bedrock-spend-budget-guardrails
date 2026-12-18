import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { AdminBudgets } from '../src/pages/AdminBudgets';
import { api, type BudgetRow, type SpendRow } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// A `model#*` wildcard budget's deny sits on the concrete model row it
// breached, and the spend API names the budget it belongs to in
// `enforcementTarget`. The Budgets page must show the wildcard budget as
// enforced and offer its Release, which releases target `model#*`.

vi.mock('../src/api/client', () => ({
  api: { listBudgets: vi.fn(), listSpend: vi.fn(), releaseBudget: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const PRINCIPAL = 'principal#sourceIdentity#wild-person';
const HAIKU = 'model#anthropic.claude-haiku-4-5';

const spend = (target: string, enforcementTarget?: string): SpendRow => ({
  principal: PRINCIPAL, target, sk: `period#2026-12#target#${target}`,
  spendUsd: 3, enforced: Boolean(enforcementTarget), enforcementTarget,
  enforcementReason: enforcementTarget ? 'rpm' : undefined,
  enforcementMetric: enforcementTarget ? { value: 9, limit: 5, windowSeconds: 60 } : undefined,
  inputTokens: 0, outputTokens: 0,
});

const renderWith = async (budgets: BudgetRow[], rows: SpendRow[]) => {
  vi.mocked(api.listBudgets).mockResolvedValue({ items: budgets });
  vi.mocked(api.listSpend).mockResolvedValue({ period: 'monthly', items: rows });
  render(<MemoryRouter><AdminBudgets config={config} /></MemoryRouter>);
  await screen.findAllByText('wild-person');
};

/** The Release buttons in the budget table rows (not the confirm dialog's). */
const tableReleaseButtons = () =>
  screen.getAllByText('wild-person')
    .map((el) => el.closest('tr'))
    .flatMap((tr) => (tr ? within(tr).queryAllByRole('button', { name: 'Release', exact: true }) : []));

/** Click a row's Release, then the confirm dialog's Release. */
const releaseVia = async (button: HTMLElement) => {
  fireEvent.click(button);
  const all = await screen.findAllByRole('button', { name: 'Release', exact: true });
  fireEvent.click(all[all.length - 1]);
};

it('shows a wildcard budget denied on a concrete row as enforced, and releases model#*', async () => {
  const wild: BudgetRow = { principal: PRINCIPAL, target: 'model#*', limitUsd: 1, action: 'deny', enabled: true, rpm: 5 };
  await renderWith([wild], [spend(HAIKU, 'model#*')]);
  vi.mocked(api.releaseBudget).mockResolvedValue({ released: true });

  const buttons = tableReleaseButtons();
  expect(buttons).toHaveLength(1);
  await releaseVia(buttons[0]);
  await waitFor(() => expect(api.releaseBudget).toHaveBeenCalledWith(config, PRINCIPAL, 'model#*'));
});

it("does not show the wildcard budget as enforced for an exact budget's deny", async () => {
  const wild: BudgetRow = { principal: PRINCIPAL, target: 'model#*', limitUsd: 1, action: 'deny', enabled: true, rpm: 5 };
  const exact: BudgetRow = { principal: PRINCIPAL, target: HAIKU, limitUsd: 1, action: 'deny', enabled: true };
  await renderWith([wild, exact], [spend(HAIKU, HAIKU)]);
  vi.mocked(api.releaseBudget).mockResolvedValue({ released: true });

  // One Release, on the exact budget's row.
  const buttons = tableReleaseButtons();
  expect(buttons).toHaveLength(1);
  await releaseVia(buttons[0]);
  await waitFor(() => expect(api.releaseBudget).toHaveBeenCalledWith(config, PRINCIPAL, HAIKU));
});
