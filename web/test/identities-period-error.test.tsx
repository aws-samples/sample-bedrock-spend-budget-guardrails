import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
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

// The table lists the callers seen in the window the selector names. When the
// load for a newly selected window fails, the page shows the error and must
// not keep listing the previous window's callers under the new window's label.
it('does not list the previous window\'s identities after the load for a new window fails', async () => {
  const oneHourCaller = 'arn:aws:iam::111122223333:role/one-hour-caller';
  vi.mocked(api.listIdentities).mockImplementation(async (_config, periodHours) => {
    if (periodHours === 1) {
      return {
        items: [{ principal: oneHourCaller, principalType: 'AssumedRole', lastSeen: '2024-01-01T00:00:00Z' }],
        periodHours: 1,
      };
    }
    throw new Error('500 Internal Server Error: GET /admin/identities?periodHours=720');
  });

  render(<MemoryRouter><Identities config={config} /></MemoryRouter>);
  const table = () => createWrapper(document.body).findTable()!;
  await waitFor(() => {
    expect(table().findRows()).toHaveLength(1);
  });
  expect(table().getElement().textContent).toContain('one-hour-caller');

  const select = createWrapper(document.body)
    .findAllSelects()
    .find((s) => s.findTrigger().getElement().textContent?.includes('Last 1 hour'));
  expect(select).toBeTruthy();
  select!.openDropdown();
  select!.selectOptionByValue('720', { expandToViewport: true });

  await screen.findByText(/500 Internal Server Error/);
  await waitFor(() => {
    expect(table().findLoadingText()).toBeNull();
  });

  // The third argument is the load's AbortSignal (C2 scan 5b F-26).
  expect(vi.mocked(api.listIdentities)).toHaveBeenLastCalledWith(config, 720, expect.any(AbortSignal));
  expect(select!.findTrigger().getElement().textContent).toContain('Last 30 days');
  // Neither the table nor the header counter may show the 1-hour data.
  expect(table().getElement().textContent).not.toContain('one-hour-caller');
  expect(table().findRows()).toHaveLength(0);
  expect(screen.queryByText('(1)')).toBeNull();
});
