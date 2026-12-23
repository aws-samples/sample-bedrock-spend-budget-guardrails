import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { PricingOverrides } from '../src/pages/PricingOverrides';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// `POST /admin/pricing/overrides` writes the override the form sends. An edit
// of an existing override must start from what that override stores, so an
// admin who only changes a price keeps the override's internal note.

vi.mock('../src/api/client', () => ({
  api: {
    listPricing: vi.fn(), upsertPricingOverride: vi.fn(), deletePricingOverride: vi.fn(),
    listPricingDiscounts: vi.fn(), listOrgAccounts: vi.fn(),
    upsertPricingDiscount: vi.fn(), deletePricingDiscount: vi.fn(),
  },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const MODEL = 'anthropic.claude-3-5-sonnet-20240620-v1:0';
const NOTE = 'Negotiated private rate, see contract 2024-17';

const pricingTable = () =>
  createWrapper(document.body).findAllTables().find((t) => t.getElement().textContent?.includes(MODEL))!;

describe('editing a pricing override', () => {
  it('keeps the override note when only a price is changed', async () => {
    vi.mocked(api.listPricingDiscounts).mockResolvedValue({ items: [] });
    vi.mocked(api.listOrgAccounts).mockRejectedValue(new Error('no organization'));
    vi.mocked(api.listPricing).mockResolvedValue({
      items: [{
        model: MODEL,
        source: 'override',
        notes: NOTE,
        dimensions: {
          inputTokens: { unit: '1K tokens', pricePerUnit: 3 },
          outputTokens: { unit: '1K tokens', pricePerUnit: 15 },
        },
      }],
    });
    vi.mocked(api.upsertPricingOverride).mockResolvedValue({});
    render(<PricingOverrides config={config} />);
    await screen.findAllByText(MODEL);

    pricingTable().findRowSelectionArea(1)!.click();
    const edit = screen.getAllByRole('button', { name: 'Edit' }).find((b) => !b.closest('[role="dialog"]'))!;
    fireEvent.click(edit);
    const dialog = await screen.findByRole('dialog');

    fireEvent.change(within(dialog).getByDisplayValue('3'), { target: { value: '4' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save override' }));
    await waitFor(() => expect(api.upsertPricingOverride).toHaveBeenCalledTimes(1));

    const body = vi.mocked(api.upsertPricingOverride).mock.calls[0][1];
    expect(body.dimensions?.inputTokens?.pricePerUnit).toBe(4);
    expect(body.notes).toBe(NOTE);
  });
});
