import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { AdminBudgets } from '../src/pages/AdminBudgets';
import { api, type BudgetRow } from '../src/api/client';
import type { BbgConfig } from '../src/config';
import createWrapper from '@cloudscape-design/components/test-utils/dom';

// While a confirmed "Delete budget" is in flight the row stays in the table,
// so the admin can still open its Edit dialog or press Refresh. Once the
// DELETE succeeds, neither may bring the deleted budget back: the Edit dialog
// for it closes without sending a PUT, and a list requested before the delete
// finished does not put the row back in the table.

vi.mock('../src/api/client', () => ({
  api: { listBudgets: vi.fn(), listSpend: vi.fn(), updateBudget: vi.fn(), deleteBudget: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const TARGET = 'model#amazon.nova-micro-v1:0';
const row = (name: string): BudgetRow =>
  ({ principal: `principal#sourceIdentity#${name}`, target: TARGET, limitUsd: 10, action: 'alert', enabled: true }) as BudgetRow;

const rowFor = async (name: string): Promise<HTMLElement> => (await screen.findByText(name)).closest('tr')!;

/** More -> Delete budget on `name`, then confirm; returns once the DELETE is issued. */
const confirmDelete = async (name: string) => {
  const more = createWrapper(await rowFor(name)).findButtonDropdown()!;
  more.openDropdown();
  more.findItemById('delete')!.click();
  const confirmDialog = await screen.findByRole('dialog');
  fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(api.deleteBudget).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
};

/** deleteBudget stays pending until the returned function is called. */
const pendingDelete = (onDeleted: () => void): (() => void) => {
  let finish: () => void = () => {};
  vi.mocked(api.deleteBudget).mockImplementation(
    () => new Promise<void>((resolve) => { finish = () => { onDeleted(); resolve(); }; }),
  );
  return () => finish();
};

describe('a budget whose delete is in flight', () => {
  it('closes its edit dialog without a PUT once the delete succeeds', async () => {
    const alice = row('alice');
    const bob = row('bob');
    let deleted = false;
    vi.mocked(api.listBudgets).mockImplementation(async () => ({ items: deleted ? [bob] : [alice, bob] }));
    vi.mocked(api.listSpend).mockResolvedValue({ period: 'monthly', items: [] });
    vi.mocked(api.updateBudget).mockImplementation(async (_c, principal, target) => ({ ...alice, principal, target }));
    const finishDelete = pendingDelete(() => { deleted = true; });

    render(<MemoryRouter><AdminBudgets config={config} /></MemoryRouter>);
    await confirmDelete('alice');
    expect(vi.mocked(api.deleteBudget).mock.calls[0][1]).toBe(alice.principal);

    fireEvent.click(within(await rowFor('alice')).getByRole('button', { name: 'Edit' }));
    const editDialog = await screen.findByRole('dialog');
    expect(within(editDialog).getByText('Edit budget')).toBeTruthy();
    expect(within(editDialog).getByDisplayValue(alice.principal)).toBeTruthy();

    finishDelete();
    await waitFor(() => expect(screen.queryByText('alice')).toBeNull());
    expect(screen.getByText('bob')).toBeTruthy();

    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(api.updateBudget).not.toHaveBeenCalled();
  });

  it('keeps it out of the table when a list requested before the delete arrives last', async () => {
    const alice = row('alice');
    const bob = row('bob');
    let deleted = false;
    let answerEarlyList: () => void = () => {};
    vi.mocked(api.listBudgets).mockResolvedValueOnce({ items: [alice, bob] });
    vi.mocked(api.listSpend).mockResolvedValue({ period: 'monthly', items: [] });
    const finishDelete = pendingDelete(() => { deleted = true; });

    render(<MemoryRouter><AdminBudgets config={config} /></MemoryRouter>);
    await confirmDelete('alice');

    // Refresh while the DELETE is in flight; this list still has alice and
    // only arrives after the delete's own refresh.
    vi.mocked(api.listBudgets).mockImplementationOnce(
      () => new Promise((resolve) => { answerEarlyList = () => resolve({ items: [alice, bob] }); }),
    );
    vi.mocked(api.listBudgets).mockImplementation(async () => ({ items: deleted ? [bob] : [alice, bob] }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(api.listBudgets).toHaveBeenCalledTimes(2));

    finishDelete();
    await waitFor(() => expect(api.listBudgets).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByText('alice')).toBeNull());
    answerEarlyList();
    await waitFor(() => expect(api.listSpend).toHaveBeenCalledTimes(3));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(screen.getByText('bob')).toBeTruthy();
    expect(screen.queryByText('alice')).toBeNull();
  });
});
