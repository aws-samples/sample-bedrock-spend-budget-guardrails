import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PricingOverrides } from '../src/pages/PricingOverrides';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// `POST /admin/pricing/overrides` replaces the whole row, so an edit must
// start from the prices the row's last save stored. After a save the table
// refreshes and shows the new prices; clicking Edit again on the still
// selected row must open the editor on those prices, and a second save that
// only changes the display name must keep the first save's price.

vi.mock('../src/api/client', () => ({
  api: {
    listPricing: vi.fn(),
    upsertPricingOverride: vi.fn(),
    deletePricingOverride: vi.fn(),
    listPricingDiscounts: vi.fn(),
    listOrgAccounts: vi.fn(),
    upsertPricingDiscount: vi.fn(),
    deletePricingDiscount: vi.fn(),
  },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const MODEL = 'amazon.nova-micro-v1:0';

type Stored = Record<string, unknown>;

/** In-memory pricing API: every list returns the rows as stored at that moment. */
const servePricing = (initial: Stored[]) => {
  let rows = initial;
  const upserts: Stored[] = [];
  vi.mocked(api.listPricing).mockImplementation(() => Promise.resolve({ items: structuredClone(rows) }));
  vi.mocked(api.upsertPricingOverride).mockImplementation((_config, body) => {
    upserts.push(structuredClone(body));
    rows = rows.map((r) => (r.model === body.model ? { ...r, ...structuredClone(body), source: 'override' } : r));
    return Promise.resolve(structuredClone(rows.find((r) => r.model === body.model)!));
  });
  vi.mocked(api.listPricingDiscounts).mockResolvedValue({ items: [] });
  vi.mocked(api.listOrgAccounts).mockRejectedValue(new Error('no org'));
  const stored = (model: string): Stored => rows.find((r) => r.model === model)!;
  return { upserts, stored };
};

const openEdit = async (): Promise<HTMLElement> => {
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  return screen.findByRole('dialog');
};

const saveAndClose = async (dialog: HTMLElement): Promise<void> => {
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save override' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
};

describe('PricingOverrides edit after save', () => {
  it('opens the next edit of the selected row on the prices the last save stored', async () => {
    const server = servePricing([{
      model: MODEL,
      displayName: 'Nova Micro',
      provider: 'Amazon',
      source: 'pricing-api',
      dimensions: {
        inputTokens: { unit: '1K tokens', pricePerUnit: 3, label: 'Input tokens' },
      },
    }]);
    render(<PricingOverrides config={config} />);

    const row = (await screen.findByText(MODEL)).closest('tr')!;
    fireEvent.click(within(row).getByRole('radio'));

    // First edit: raise the input-token price from 3 to 5.
    let dialog = await openEdit();
    fireEvent.change(within(dialog).getByDisplayValue('3'), { target: { value: '5' } });
    await saveAndClose(dialog);
    await waitFor(() => expect(screen.getByText(/Input tokens: \$5 \//)).toBeTruthy());

    // Second edit of the same, still selected row: change only the display name.
    dialog = await openEdit();
    const shownPrices = within(dialog).getAllByRole('spinbutton').map((el) => (el as HTMLInputElement).value);
    fireEvent.change(within(dialog).getByDisplayValue('Nova Micro'), { target: { value: 'Nova Micro (override)' } });
    await saveAndClose(dialog);

    expect(server.upserts).toHaveLength(2);
    expect((server.stored(MODEL).dimensions as Stored).inputTokens).toMatchObject({ pricePerUnit: 5 });
    expect(server.upserts[1].dimensions).toEqual({
      inputTokens: { unit: '1K tokens', pricePerUnit: 5, label: 'Input tokens' },
    });
    expect(shownPrices).toEqual(['5']);
  });
});
