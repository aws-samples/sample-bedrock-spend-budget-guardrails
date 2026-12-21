import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { AdminBudgets } from '../src/pages/AdminBudgets';
import { api, type BudgetRow } from '../src/api/client';
import type { BbgConfig } from '../src/config';
import createWrapper from '@cloudscape-design/components/test-utils/dom';

// While a create is in flight the dialog's Cancel button is disabled. The
// dialog's other ways out (close X, Esc, overlay click) are held back the
// same way, so the dialog stays open until the request settles.

vi.mock('../src/api/client', () => ({
  api: { listBudgets: vi.fn(), listSpend: vi.fn(), createBudget: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const created: BudgetRow = {
  principal: 'principal#sourceIdentity#late-create',
  target: 'model#amazon.nova-micro-v1:0',
  limitUsd: 1,
  action: 'deny',
  enabled: true,
};

it('keeps the Create budget dialog open when dismissed while the create is pending', async () => {
  vi.mocked(api.listBudgets).mockResolvedValue({ items: [] });
  vi.mocked(api.listSpend).mockResolvedValue({ period: 'monthly', items: [] });
  let finishCreate: (row: BudgetRow) => void = () => undefined;
  vi.mocked(api.createBudget).mockImplementation(
    () => new Promise<BudgetRow>((resolve) => { finishCreate = resolve; }),
  );

  render(<MemoryRouter><AdminBudgets config={config} /></MemoryRouter>);
  await waitFor(() => expect(api.listBudgets).toHaveBeenCalledTimes(1));
  fireEvent.click(await screen.findByRole('button', { name: 'Create budget' }));

  fireEvent.change(screen.getByPlaceholderText('arn:aws:iam::ACCT:user/alice'), {
    target: { value: created.principal },
  });
  fireEvent.change(screen.getByPlaceholderText('anthropic.claude-sonnet-4-6'), {
    target: { value: created.target },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  await waitFor(() => expect(api.createBudget).toHaveBeenCalledTimes(1));

  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);

  const modal = createWrapper(document.body).findModal();
  expect(modal).toBeTruthy();
  act(() => modal!.findDismissButton().click());
  expect(screen.queryByRole('dialog'), 'dialog open while the create is pending').not.toBeNull();

  vi.mocked(api.listBudgets).mockResolvedValue({ items: [created] });
  await act(async () => { finishCreate(created); });
  await waitFor(() => expect(api.listBudgets).toHaveBeenCalledTimes(2));
  expect(await screen.findAllByText('late-create')).not.toHaveLength(0);
  expect(screen.queryByRole('dialog')).toBeNull();
});
