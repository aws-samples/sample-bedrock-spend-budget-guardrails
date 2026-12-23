import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PricingOverrides } from '../src/pages/PricingOverrides';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';
import createWrapper from '@cloudscape-design/components/test-utils/dom';

// After the admin confirms "Delete pricing row", the DELETE request is in
// flight and the row stays selected in the table. Pressing Delete and
// confirming again for the same row must not send a second DELETE for it.

vi.mock('../src/api/client', () => ({
  api: {
    listPricing: vi.fn(),
    upsertPricingOverride: vi.fn(),
    deletePricingOverride: vi.fn(),
    listPricingDiscounts: vi.fn(),
    upsertPricingDiscount: vi.fn(),
    deletePricingDiscount: vi.fn(),
    listOrgAccounts: vi.fn(),
  },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const MODEL = 'amazon.nova-micro-v1:0';
const OTHER = 'amazon.nova-lite-v1:0';
const pricingRow = (model: string) => ({
  model,
  provider: 'Amazon',
  source: 'override',
  dimensions: {
    inputTokens: { unit: '1K tokens', pricePerUnit: 0.000035 },
    outputTokens: { unit: '1K tokens', pricePerUnit: 0.00014 },
  },
});

/** The model pricing table (the page also renders the discounts table above it). */
const pricingTable = () => {
  const table = createWrapper()
    .findAllTables()
    .find((t) => t.findColumnHeaders().some((h) => h.getElement().textContent?.includes('Model ID')));
  if (!table) throw new Error('pricing table not rendered');
  return table;
};

/** Selects the table row whose cells mention `model`. */
const selectRow = async (model: string) => {
  await waitFor(() => {
    const rows = pricingTable().findRows();
    expect(rows.some((r) => r.getElement().textContent?.includes(model))).toBe(true);
  });
  const rows = pricingTable().findRows();
  const index = rows.findIndex((r) => r.getElement().textContent?.includes(model));
  pricingTable().findRowSelectionArea(index + 1)!.click();
};

/** Presses the header Delete button and, if a confirmation dialog opens, confirms it. */
const pressDeleteAndConfirm = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const dialog = screen.queryByRole('dialog');
  if (!dialog) return;
  fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('a pricing row whose delete is in flight', () => {
  it('does not send a second DELETE when Delete is confirmed again', async () => {
    let deleted = false;
    vi.mocked(api.listPricing).mockImplementation(async () => ({
      items: deleted ? [pricingRow(OTHER)] : [pricingRow(MODEL), pricingRow(OTHER)],
    }));
    vi.mocked(api.listPricingDiscounts).mockResolvedValue({ items: [] });
    vi.mocked(api.listOrgAccounts).mockRejectedValue(new Error('not in an organization'));
    // Every DELETE stays pending until released below.
    const pendingDeletes: Array<() => void> = [];
    vi.mocked(api.deletePricingOverride).mockImplementation(
      () => new Promise<void>((resolve) => { pendingDeletes.push(resolve); }),
    );
    const finishDeletes = () => { deleted = true; pendingDeletes.forEach((resolve) => resolve()); };

    render(<PricingOverrides config={config} />);
    await selectRow(MODEL);

    await pressDeleteAndConfirm();
    expect(api.deletePricingOverride).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.deletePricingOverride).mock.calls[0][1]).toBe(MODEL);

    // Same row, still selected, while the first DELETE has not answered yet.
    await pressDeleteAndConfirm();

    finishDeletes();
    await waitFor(() => {
      const rows = pricingTable().findRows();
      expect(rows.some((r) => r.getElement().textContent?.includes(MODEL))).toBe(false);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(vi.mocked(api.deletePricingOverride).mock.calls.map((c) => c[1])).toEqual([MODEL]);
    // One list on page load and one after the delete.
    expect(api.listPricing).toHaveBeenCalledTimes(2);
  });
});
