import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AdminActivity } from '../src/pages/AdminActivity';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

vi.mock('../src/api/client', () => ({
  api: { listActivity: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

// Cloudscape renders a loading button with aria-disabled instead of disabled.
const isEnabled = (el: Element | null) =>
  el !== null && !(el as HTMLButtonElement).disabled && el.getAttribute('aria-disabled') !== 'true';

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

// When fetching the next page fails, the error is shown and "Load more" stays
// on screen; clicking it again retries that page with the same cursor.
it('retries the next page when Load more is clicked after the page failed to load', async () => {
  vi.mocked(api.listActivity)
    .mockResolvedValueOnce({
      items: [{ ts: '2026-07-30T00:00:00.000Z', type: 'threshold.warning', summary: 'Spend crossed 80%' }],
      cursor: 'c1',
    })
    .mockRejectedValueOnce(new Error('HTTP 503'))
    .mockResolvedValue({
      items: [{ ts: '2026-07-29T00:00:00.000Z', type: 'budget.created', summary: 'Budget created' }],
    });

  render(<AdminActivity config={config} />);

  // Page 1 loads and offers Load more.
  await screen.findByText('Load more');
  await waitFor(() => expect(isEnabled(screen.getByText('Load more').closest('button'))).toBe(true));
  expect(api.listActivity).toHaveBeenCalledTimes(1);

  // Load more: the request for page 2 fails.
  fireEvent.click(screen.getByText('Load more'));
  await screen.findByText(/HTTP 503/);
  expect(api.listActivity).toHaveBeenCalledTimes(2);
  expect(vi.mocked(api.listActivity).mock.calls[1][1]).toMatchObject({ cursor: 'c1' });

  // Load more is still shown and enabled; clicking it fetches page 2 again.
  const retry = screen.getByText('Load more').closest('button');
  await waitFor(() => expect(isEnabled(retry)).toBe(true));
  await act(async () => { fireEvent.click(screen.getByText('Load more')); });

  await waitFor(() => expect(api.listActivity).toHaveBeenCalledTimes(3), { timeout: 1000 });
  expect(vi.mocked(api.listActivity).mock.calls[2][1]).toMatchObject({ cursor: 'c1' });
  await screen.findByText('Budget created');
  expect(screen.queryByText(/HTTP 503/)).toBeNull();
});
