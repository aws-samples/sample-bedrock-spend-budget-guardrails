import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PricingOverrides } from '../src/pages/PricingOverrides';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// "Add override" opens the editor with an Input tokens row and an Output
// tokens row, both with an empty price. An empty price is "not filled in",
// not "free": saving with a price left blank must not store a $0 rate for
// that dimension (the model would then be metered at $0 for it).

vi.mock('../src/api/client', () => ({
  api: {
    listPricing: vi.fn(),
    upsertPricingOverride: vi.fn(),
    deletePricingOverride: vi.fn(),
    listPricingDiscounts: vi.fn(),
  },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const MODEL = 'acme.example-chat-v1:0';

describe('adding a pricing override with a blank price', () => {
  it('does not save the blank output-token price as $0', async () => {
    vi.mocked(api.listPricing).mockResolvedValue({ items: [] });
    vi.mocked(api.listPricingDiscounts).mockResolvedValue({ items: [] });
    vi.mocked(api.upsertPricingOverride).mockResolvedValue({});
    render(<PricingOverrides config={config} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Add override' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getAllByRole('textbox')[0], { target: { value: MODEL } });
    // Fill in only the input-token price; the output-token price stays blank.
    const [inputPrice, outputPrice] = within(dialog).getAllByRole('spinbutton');
    fireEvent.change(inputPrice, { target: { value: '0.003' } });
    expect(outputPrice).toHaveProperty('value', '');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save override' }));
    await waitFor(() => {
      expect(
        vi.mocked(api.upsertPricingOverride).mock.calls.length > 0 ||
          within(dialog).queryByText('Price for Output tokens is required.') !== null,
      ).toBe(true);
    });

    const sent = vi.mocked(api.upsertPricingOverride).mock.calls[0]?.[1];
    const body = JSON.stringify(sent);
    expect(sent?.dimensions?.outputTokens?.pricePerUnit, `outputTokens price in ${body}`).not.toBe(0);
    expect(sent?.outputPer1k, `outputPer1k in ${body}`).not.toBe(0);
  });
});
