import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { Identities } from '../src/pages/Identities';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

vi.mock('../src/api/client', () => ({
  api: { listIdentities: vi.fn() },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const identity = (n: number) => ({
  principal: `arn:aws:iam::111122223333:role/caller-${n}`,
  principalType: 'AssumedRole',
  lastSeen: '2026-07-30T00:00:00.000Z',
});

// Loads 'Last 1 hour' with three identities, then switches the lookback
// window to 'Last 6 hours'. Returns the page wrapper and a counter reader.
async function switchToSixHours() {
  const { container } = render(<MemoryRouter><Identities config={config} /></MemoryRouter>);
  const page = createWrapper(container);
  const counter = () => page.findHeader()!.findCounter()?.getElement().textContent?.trim();

  await screen.findByText('caller-1', { exact: false });
  expect(counter()).toBe('(3)');

  const select = page.findSelect()!;
  // The lookback Select renders its dropdown in a portal (expandToViewport).
  act(() => select.openDropdown());
  act(() => select.selectOptionByValue('6', { expandToViewport: true }));

  // The third argument is the load's AbortSignal (C2 scan 5b F-26).
  await waitFor(() => expect(api.listIdentities).toHaveBeenLastCalledWith(config, 6, expect.any(AbortSignal)));
  expect(select.findTrigger().getElement().textContent).toContain('Last 6 hours');
  return { page, counter };
}

// The header count describes the selected window. While the new window
// loads, it must not keep reporting the previous window's total.
it('does not show the previous window\'s identity count while a new window loads', async () => {
  const listIdentities = vi.mocked(api.listIdentities);
  listIdentities.mockResolvedValueOnce({ items: [identity(1), identity(2), identity(3)] } as never);
  listIdentities.mockReturnValueOnce(new Promise(() => {}) as never);

  const { page, counter } = await switchToSixHours();

  expect(page.findTable()!.findLoadingText()).not.toBeNull();
  expect(counter()).not.toBe('(3)');
});

// When the new window fails to load, the page shows the error and neither the
// header count nor the table keeps the previous window's identities.
it('does not show the previous window\'s identities after a new window fails to load', async () => {
  const listIdentities = vi.mocked(api.listIdentities);
  listIdentities.mockResolvedValueOnce({ items: [identity(1), identity(2), identity(3)] } as never);
  listIdentities.mockRejectedValueOnce(new Error('GET /identities failed: 500'));

  const { page, counter } = await switchToSixHours();

  await screen.findByText('Error: GET /identities failed: 500');
  expect(page.findTable()!.findLoadingText()).toBeNull();
  expect(counter()).not.toBe('(3)');
  expect(screen.queryByText('caller-1', { exact: false })).toBeNull();
});
