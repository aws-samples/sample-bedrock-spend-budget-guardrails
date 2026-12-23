import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PricingOverrides } from '../src/pages/PricingOverrides';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';
import createWrapper from '@cloudscape-design/components/test-utils/dom';

// The pricing override editor is a modal over the Pricing page. When Save is
// refused (a missing Model ID, or the API rejecting the upsert), the reason
// has to be shown inside the editor, where the admin is looking; otherwise
// Save appears to do nothing.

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

const renderPage = async () => {
  vi.mocked(api.listPricing).mockResolvedValue({ items: [] });
  vi.mocked(api.listPricingDiscounts).mockResolvedValue({ items: [] });
  vi.mocked(api.listOrgAccounts).mockRejectedValue(new Error('not the management account'));
  render(<PricingOverrides config={config} />);
  await waitFor(() => expect(api.listPricing).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: 'Add override' }));
  const modal = createWrapper(document.body).findModal();
  expect(modal).not.toBeNull();
  return modal!;
};

const clickSave = async (modal: ReturnType<ReturnType<typeof createWrapper>['findModal']>) => {
  const save = modal!.findFooter()!.findAllButtons().find((b) => b.getElement().textContent === 'Save override');
  expect(save).toBeDefined();
  await act(async () => { save!.click(); });
};

it('shows the missing Model ID error inside the Add pricing override editor', async () => {
  const modal = await renderPage();

  await clickSave(modal);

  // The save is refused and the editor stays open.
  await waitFor(() => expect(document.body.textContent).toContain('Model ID is required.'));
  expect(api.upsertPricingOverride).not.toHaveBeenCalled();
  const openModal = createWrapper(document.body).findModal();
  expect(openModal).not.toBeNull();
  // The reason is shown inside the editor, not only on the page behind it.
  expect(openModal!.getElement().textContent).toContain('Model ID is required.');
});

it('shows a rejected save inside the Add pricing override editor', async () => {
  vi.mocked(api.upsertPricingOverride).mockRejectedValue(new Error('API 400: invalid dimensions'));
  const modal = await renderPage();

  // The first input in the editor is Model ID.
  const modelInput = modal.findContent().findInput()!;
  act(() => { modelInput.setInputValue('amazon.nova-micro-v1:0'); });
  // A blank price is refused before the upsert, so price both dimensions.
  for (const price of screen.getAllByRole('spinbutton')) {
    fireEvent.change(price, { target: { value: '0.001' } });
  }

  await clickSave(modal);

  await waitFor(() => expect(api.upsertPricingOverride).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(document.body.textContent).toContain('API 400: invalid dimensions'));
  const openModal = createWrapper(document.body).findModal();
  expect(openModal).not.toBeNull();
  expect(openModal!.getElement().textContent).toContain('API 400: invalid dimensions');
});
