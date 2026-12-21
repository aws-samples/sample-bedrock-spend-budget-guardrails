import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { AdminBudgets } from '../src/pages/AdminBudgets';
import { api, type BudgetRow } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// Saving an edit and deleting a budget each reload the budget list. When the
// reload started by the save answers after the reload started by the delete,
// the table must still show the budgets as they are after the delete.

vi.mock('../src/api/client', () => ({
  api: { listBudgets: vi.fn(), listSpend: vi.fn(), updateBudget: vi.fn(), deleteBudget: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const TARGET = 'model#amazon.nova-micro-v1:0';
const row = (name: string): BudgetRow => ({
  principal: `principal#sourceIdentity#${name}`, target: TARGET, limitUsd: 10, action: 'alert', enabled: true,
});

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

it('a deleted budget stays out of the table when the reload after a save answers last', async () => {
  const kept = row('kept-person');
  const gone = row('gone-person');
  const deleteDone = deferred<void>();
  const listAfterSave = deferred<{ items: BudgetRow[] }>();
  const listAfterDelete = deferred<{ items: BudgetRow[] }>();
  vi.mocked(api.listBudgets)
    .mockResolvedValueOnce({ items: [kept, gone] })
    .mockReturnValueOnce(listAfterSave.promise)
    .mockReturnValueOnce(listAfterDelete.promise);
  vi.mocked(api.listSpend).mockResolvedValue({ period: 'monthly', items: [] });
  vi.mocked(api.updateBudget).mockResolvedValue(kept);
  vi.mocked(api.deleteBudget).mockReturnValue(deleteDone.promise);
  render(<MemoryRouter><AdminBudgets config={config} /></MemoryRouter>);

  // Delete the second budget; the DELETE is still in flight.
  const goneRow = (await screen.findByText('gone-person')).closest('tr')!;
  const more = createWrapper(goneRow).findButtonDropdown()!;
  more.openDropdown();
  more.findItemById('delete')!.click();
  const confirmButtons = await screen.findAllByRole('button', { name: 'Delete', exact: true });
  fireEvent.click(confirmButtons[confirmButtons.length - 1]);
  await waitFor(() => expect(api.deleteBudget).toHaveBeenCalledWith(config, gone.principal, gone.target));

  // Meanwhile edit and save the first budget: the modal closes and a reload
  // starts; the server still lists the second budget at that point.
  const keptRow = screen.getByText('kept-person').closest('tr')!;
  fireEvent.click(within(keptRow).getByRole('button', { name: 'Edit' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
  await waitFor(() => expect(api.listBudgets).toHaveBeenCalledTimes(2));

  // The DELETE completes and its own reload starts.
  deleteDone.resolve();
  await waitFor(() => expect(api.listBudgets).toHaveBeenCalledTimes(3));

  // The reload after the delete answers first: the table drops the budget.
  listAfterDelete.resolve({ items: [kept] });
  await waitFor(() => expect(screen.queryByText('gone-person')).toBeNull());
  await screen.findByText('kept-person');

  // Then the reload after the save answers, with the list it read earlier.
  listAfterSave.resolve({ items: [kept, gone] });
  await waitFor(() => expect(api.listSpend).toHaveBeenCalledTimes(3));
  await new Promise((r) => setTimeout(r, 20));

  expect(screen.getByText('kept-person')).toBeTruthy();
  expect(screen.queryByText('gone-person')).toBeNull();
});
