import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { PricingOverrides } from '../src/pages/PricingOverrides';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// The pricing list loads when the page opens. If that first load is slow and
// the admin adds an override in the meantime, the save reloads the list. When
// the reload after the save answers first and the first load answers later
// with the list it read before the save, the table must still show the new
// override.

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

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

type PricingList = { items: Array<Record<string, unknown>> };

const existing = {
  model: 'amazon.nova-micro-v1:0',
  source: 'pricing-api',
  dimensions: {
    inputTokens: { unit: '1K tokens', pricePerUnit: 0.000035 },
    outputTokens: { unit: '1K tokens', pricePerUnit: 0.00014 },
  },
};
const NEW_MODEL = 'acme.new-model-v1:0';
const added = {
  model: NEW_MODEL,
  source: 'override',
  dimensions: {
    inputTokens: { unit: '1K tokens', pricePerUnit: 0.5 },
    outputTokens: { unit: '1K tokens', pricePerUnit: 1.5 },
  },
};

it('a new override stays in the table when the page-open load answers after the reload from its save', async () => {
  const firstLoad = deferred<PricingList>();
  const reloadAfterSave = deferred<PricingList>();
  vi.mocked(api.listPricing)
    .mockReturnValueOnce(firstLoad.promise as ReturnType<typeof api.listPricing>)
    .mockReturnValueOnce(reloadAfterSave.promise as ReturnType<typeof api.listPricing>);
  vi.mocked(api.upsertPricingOverride).mockResolvedValue({});
  vi.mocked(api.listPricingDiscounts).mockResolvedValue({ items: [] });
  vi.mocked(api.listOrgAccounts).mockRejectedValue(new Error('no org'));

  render(<PricingOverrides config={config} />);
  await waitFor(() => expect(api.listPricing).toHaveBeenCalledTimes(1));

  // While the first load is still pending, add an override for a new model.
  fireEvent.click(screen.getByRole('button', { name: 'Add override' }));
  const modalInputs = () => createWrapper(document.body).findModal()!.findContent().findAllInputs();
  await waitFor(() => expect(modalInputs().length).toBeGreaterThan(0));
  // Model ID, Display name, then Unit / Price per unit for each dimension.
  modalInputs()[0].setInputValue(NEW_MODEL);
  modalInputs()[3].setInputValue('0.5');
  modalInputs()[5].setInputValue('1.5');
  fireEvent.click(screen.getByRole('button', { name: 'Save override' }));

  await waitFor(() => expect(api.upsertPricingOverride).toHaveBeenCalledTimes(1));
  expect(vi.mocked(api.upsertPricingOverride).mock.calls[0][1].model).toBe(NEW_MODEL);
  await waitFor(() => expect(api.listPricing).toHaveBeenCalledTimes(2));

  // The reload after the save answers first and lists the new override.
  reloadAfterSave.resolve({ items: [existing, added] });
  await screen.findByText(NEW_MODEL);

  // Then the first load answers, with the list it read before the save.
  firstLoad.resolve({ items: [existing] });
  await new Promise((r) => setTimeout(r, 20));

  expect(screen.getByText('amazon.nova-micro-v1:0')).toBeTruthy();
  expect(screen.queryByText(NEW_MODEL)).not.toBeNull();
});
