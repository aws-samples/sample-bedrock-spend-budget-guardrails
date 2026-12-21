import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { AdminActivity } from '../src/pages/AdminActivity';
import { api, type ActivityItem } from '../src/api/client';
import type { BbgConfig } from '../src/config';
import createWrapper from '@cloudscape-design/components/test-utils/dom';

// The Activity page keeps showing that it is loading for as long as any
// request it started is still pending. Picking a new lookback window while
// the first page is still loading starts a second request; when that second
// request fails first, the first one is still outstanding, so the table and
// the Refresh button must stay in their loading state until it settles.

vi.mock('../src/api/client', () => ({
  api: { listActivity: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

interface Pending {
  days: number | undefined;
  resolve: (v: { items: ActivityItem[]; cursor?: string }) => void;
  reject: (e: Error) => void;
}

// Adapted from C2 scan 5b F-08's repro. The bug: whichever load settled
// first cleared `loading`, so the page looked idle while the selected
// window's request was still pending. The fix lets only the newest request
// drive `loading` (the same request that alone may write rows and errors,
// C2 F-02). So the page stays loading while the selected window is pending,
// however an older request ends; and once the selected window has settled,
// an older request still pending neither keeps it loading nor changes it.
// (C2's original case asserted the opposite of that last part, which would
// keep the table's loading text over the selected window's rows or error.)

it('stays loading while the selected window is pending, even when an older request settles first', async () => {
  const pending: Pending[] = [];
  vi.mocked(api.listActivity).mockImplementation(
    (_config, opts) =>
      new Promise((resolve, reject) => {
        pending.push({ days: opts?.days, resolve, reject });
      }),
  );

  render(<AdminActivity config={config} />);
  await waitFor(() => expect(pending).toHaveLength(1));

  const wrapper = createWrapper(document.body);
  const tableLoadingText = () =>
    wrapper.findTable()!.findLoadingText()?.getElement().textContent ?? null;
  const select = wrapper.findSelect()!;
  select.openDropdown();
  select.selectOptionByValue('365');
  await waitFor(() => expect(pending).toHaveLength(2));

  // The old 7-day request fails first; the 365-day request is still pending.
  pending[0].reject(new Error('old window failed'));
  await new Promise((r) => setTimeout(r, 50));
  expect(tableLoadingText()).toBe('Loading activity');
  expect(screen.queryByText(/old window failed/)).toBeNull();

  pending[1].resolve({ items: [{ ts: '2026-07-30T00:00:00.000Z', type: 'threshold.warning', summary: 'row 365' }] });
  await screen.findByText('row 365');
  expect(tableLoadingText()).toBeNull();
});

it('stops loading when the selected window fails, and a late older response changes nothing', async () => {
  const pending: Pending[] = [];
  vi.mocked(api.listActivity).mockImplementation(
    (_config, opts) =>
      new Promise((resolve, reject) => {
        pending.push({ days: opts?.days, resolve, reject });
      }),
  );

  render(<AdminActivity config={config} />);
  await waitFor(() => expect(pending).toHaveLength(1));
  expect(pending[0].days).toBe(7);

  const wrapper = createWrapper(document.body);
  // The header's Refresh button is the only button on the page while there
  // is no next page to load.
  const refreshButton = () => {
    const buttons = wrapper.findAllButtons();
    expect(buttons).toHaveLength(1);
    return buttons[0];
  };
  const tableLoadingText = () =>
    wrapper.findTable()!.findLoadingText()?.getElement().textContent ?? null;
  expect(tableLoadingText()).toBe('Loading activity');
  expect(refreshButton().findLoadingIndicator()).not.toBeNull();

  const select = wrapper.findSelect()!;
  select.openDropdown();
  select.selectOptionByValue('365');
  await waitFor(() => expect(pending).toHaveLength(2));
  expect(pending[1].days).toBe(365);

  // The 365-day request fails while the 7-day request is still pending.
  pending[1].reject(new Error('network down'));
  await screen.findByText(/network down/);

  // The selected window has settled: the page shows its error, not a spinner.
  expect(tableLoadingText()).toBeNull();
  expect(refreshButton().findLoadingIndicator()).toBeNull();

  // The older 7-day request lands late: its rows are not shown.
  pending[0].resolve({ items: [{ ts: '2026-07-30T00:00:00.000Z', type: 'threshold.warning', summary: 'row 7' }] });
  await new Promise((r) => setTimeout(r, 50));
  expect(screen.queryByText('row 7')).toBeNull();
  expect(screen.getByText(/network down/)).toBeTruthy();
});
