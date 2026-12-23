import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PricingOverrides } from '../src/pages/PricingOverrides';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// While a confirmed "Delete" of a pricing row is in flight the row stays
// selected in the table, so the admin can still open its Edit dialog. That
// dialog must never write the row back: Save is unavailable while the DELETE
// is pending, the dialog closes once the DELETE succeeds, and an Edit saved
// after the row is gone from the server (for example when the DELETE reported
// an error after the server applied it) sends no override. Likewise no DELETE
// can be sent while a save is pending.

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

const pricingRow = (model: string, displayName: string): Record<string, unknown> => ({
  model,
  displayName,
  source: 'override',
  dimensions: {
    inputTokens: { unit: '1K tokens', pricePerUnit: 0.001 },
    outputTokens: { unit: '1K tokens', pricePerUnit: 0.002 },
  },
});

const ALPHA = 'acme.alpha-v1:0';
const BETA = 'acme.beta-v1:0';

const rowFor = async (model: string): Promise<HTMLElement> => (await screen.findByText(model)).closest('tr')!;

/**
 * Serves alpha and beta until alpha is deleted, then beta only; an upsert of
 * alpha re-creates it. Returns the shared "alpha deleted on the server" flag.
 */
const pricingServer = () => {
  const state = { deleted: false };
  const alpha = pricingRow(ALPHA, 'Alpha');
  const beta = pricingRow(BETA, 'Beta');
  vi.mocked(api.listPricing).mockImplementation(async () => ({ items: state.deleted ? [beta] : [alpha, beta] }));
  vi.mocked(api.listPricingDiscounts).mockResolvedValue({ items: [] });
  vi.mocked(api.listOrgAccounts).mockRejectedValue(new Error('unavailable'));
  vi.mocked(api.upsertPricingOverride).mockImplementation(async (_c, body) => {
    if (body.model === ALPHA) state.deleted = false;
    return { ...body };
  });
  return state;
};

/** Select alpha, Delete, confirm; returns once the DELETE is issued. */
const confirmDeleteAlpha = async () => {
  fireEvent.click(within(await rowFor(ALPHA)).getByRole('radio'));
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  const confirmDialog = await screen.findByRole('dialog');
  fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(api.deletePricingOverride).toHaveBeenCalledTimes(1));
  expect(vi.mocked(api.deletePricingOverride).mock.calls[0][1]).toBe(ALPHA);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
};

/** Edit on the selected alpha row; returns its dialog. */
const openAlphaEditor = async (): Promise<HTMLElement> => {
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  const editDialog = await screen.findByRole('dialog');
  expect(within(editDialog).getByText(`Edit pricing for ${ALPHA}`)).toBeTruthy();
  return editDialog;
};

describe('a pricing row deleted while its edit dialog is in use', () => {
  it('closes its edit dialog without writing the row back once the delete succeeds', async () => {
    const server = pricingServer();
    let finishDelete: () => void = () => {};
    vi.mocked(api.deletePricingOverride).mockImplementation(
      () => new Promise<void>((resolve) => { finishDelete = () => { server.deleted = true; resolve(); }; }),
    );

    render(<PricingOverrides config={config} />);
    await confirmDeleteAlpha();
    await openAlphaEditor();

    finishDelete();
    await waitFor(() => expect(api.listPricing).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText(ALPHA)).toBeNull());
    expect(screen.getByText(BETA)).toBeTruthy();

    const save = screen.queryByRole('button', { name: 'Save override' });
    if (save) {
      fireEvent.click(save);
      await waitFor(() => expect(api.listPricing).toHaveBeenCalledTimes(3));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(screen.queryByText(ALPHA)).toBeNull();
    expect(api.upsertPricingOverride).not.toHaveBeenCalled();
    expect(save).toBeNull();
  });

  it('does not save its edit dialog while the delete is pending', async () => {
    const server = pricingServer();
    let finishDelete: () => void = () => {};
    vi.mocked(api.deletePricingOverride).mockImplementation(
      () => new Promise<void>((resolve) => { finishDelete = () => { server.deleted = true; resolve(); }; }),
    );

    render(<PricingOverrides config={config} />);
    await confirmDeleteAlpha();
    const editDialog = await openAlphaEditor();
    fireEvent.click(within(editDialog).getByRole('button', { name: 'Save override' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(api.upsertPricingOverride).not.toHaveBeenCalled();

    finishDelete();
    await waitFor(() => expect(screen.queryByText(ALPHA)).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.upsertPricingOverride).not.toHaveBeenCalled();
    expect(server.deleted).toBe(true);
  });

  it('does not re-create the row from its edit dialog when the delete errors after removing it', async () => {
    const server = pricingServer();
    vi.mocked(api.deletePricingOverride).mockImplementation(async () => {
      server.deleted = true;
      throw new Error('network error');
    });

    render(<PricingOverrides config={config} />);
    await confirmDeleteAlpha();
    await screen.findByText('Error: network error');

    // The table still shows alpha, so Edit opens it; Save finds it gone.
    const editDialog = await openAlphaEditor();
    fireEvent.click(within(editDialog).getByRole('button', { name: 'Save override' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.upsertPricingOverride).not.toHaveBeenCalled();
    expect(server.deleted).toBe(true);
  });

  it('offers no Delete while a save of the row is pending', async () => {
    pricingServer();
    let finishSave: () => void = () => {};
    vi.mocked(api.upsertPricingOverride).mockImplementation(
      (_c, body) => new Promise((resolve) => { finishSave = () => resolve({ ...body }); }),
    );

    render(<PricingOverrides config={config} />);
    fireEvent.click(within(await rowFor(ALPHA)).getByRole('radio'));
    const editDialog = await openAlphaEditor();
    fireEvent.click(within(editDialog).getByRole('button', { name: 'Save override' }));
    await waitFor(() => expect(api.upsertPricingOverride).toHaveBeenCalledTimes(1));

    // The editor stays open while its save is pending (Cancel is off), and the
    // page's Delete behind it is off too.
    const remove = screen.getByRole('button', { name: 'Delete', hidden: true });
    expect(remove.hasAttribute('disabled')).toBe(true);
    fireEvent.click(remove);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText(/Delete pricing row for/)).toBeNull();

    finishSave();
    await waitFor(() => expect(api.listPricing).toHaveBeenCalledTimes(3));
    expect(api.deletePricingOverride).not.toHaveBeenCalled();
  });
});
