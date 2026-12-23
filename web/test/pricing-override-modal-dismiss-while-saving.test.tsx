import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { PricingOverrides } from '../src/pages/PricingOverrides';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';
import createWrapper from '@cloudscape-design/components/test-utils/dom';

// While a pricing override save is in flight, the Add pricing override
// dialog stays open: Cancel is disabled and the close X / Esc / overlay
// click are held back, so a failed save still leaves the form on screen
// for the admin to correct and retry.

vi.mock('../src/api/client', () => ({
  api: {
    listPricing: vi.fn(),
    upsertPricingOverride: vi.fn(),
    deletePricingOverride: vi.fn(),
    listPricingDiscounts: vi.fn(),
    listOrgAccounts: vi.fn(),
  },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const startPendingSave = async () => {
  vi.mocked(api.listPricing).mockResolvedValue({ items: [] });
  vi.mocked(api.listPricingDiscounts).mockResolvedValue({ items: [] });
  vi.mocked(api.listOrgAccounts).mockRejectedValue(new Error('forbidden'));
  let failSave: (err: Error) => void = () => undefined;
  vi.mocked(api.upsertPricingOverride).mockImplementation(
    () => new Promise<never>((_resolve, reject) => { failSave = reject; }),
  );

  render(<MemoryRouter><PricingOverrides config={config} /></MemoryRouter>);
  await waitFor(() => expect(api.listPricing).toHaveBeenCalledTimes(1));
  fireEvent.click(await screen.findByRole('button', { name: 'Add override' }));

  const modal = createWrapper(document.body).findModal();
  expect(modal).toBeTruthy();
  fireEvent.change(modal!.findContent().findInput()!.findNativeInput().getElement(), {
    target: { value: 'amazon.nova-micro-v1:0' },
  });
  // A blank price is refused before the upsert, so price both dimensions.
  for (const price of screen.getAllByRole('spinbutton')) {
    fireEvent.change(price, { target: { value: '0.001' } });
  }
  fireEvent.click(screen.getByRole('button', { name: 'Save override' }));
  await waitFor(() => expect(api.upsertPricingOverride).toHaveBeenCalledTimes(1));
  return { modal: modal!, failSave: (err: Error) => failSave(err) };
};

it('keeps the Add pricing override dialog open when Cancel is clicked while the save is pending', async () => {
  const { failSave } = await startPendingSave();

  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('dialog'), 'dialog open while the save is pending').not.toBeNull();

  await act(async () => { failSave(new Error('save rejected')); });
  // In the editor's form (Cloudscape also repeats it in a live region).
  expect((await screen.findAllByText(/save rejected/)).length).toBeGreaterThan(0);
  expect(screen.queryByRole('dialog'), 'dialog open after the save failed').not.toBeNull();
});

it('keeps the Add pricing override dialog open when dismissed while the save is pending', async () => {
  const { modal, failSave } = await startPendingSave();

  act(() => modal.findDismissButton().click());
  expect(screen.queryByRole('dialog'), 'dialog open while the save is pending').not.toBeNull();

  await act(async () => { failSave(new Error('save rejected')); });
  // In the editor's form (Cloudscape also repeats it in a live region).
  expect((await screen.findAllByText(/save rejected/)).length).toBeGreaterThan(0);
  expect(screen.queryByRole('dialog'), 'dialog open after the save failed').not.toBeNull();
});
