import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { AdminUsers } from '../src/pages/AdminUsers';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// Disabling a user reloads the user list afterwards. When that reload fails,
// the page must tell the admin: the table still shows the user as enabled, so
// a bare "Disable successful." banner hides that the list is out of date.

vi.mock('../src/api/client', () => ({
  api: {
    listAdminUsers: vi.fn(),
    listAdminGroups: vi.fn(),
    listIdentities: vi.fn(),
    disableAdminUser: vi.fn(),
  },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const alice = {
  username: 'alice',
  status: 'CONFIRMED',
  enabled: true,
  attributes: { email: 'alice@example.com', given_name: 'Alice' },
  groups: [],
};

it('shows the reload error when the user list fails to reload after disabling a user', async () => {
  vi.mocked(api.listAdminUsers)
    .mockResolvedValueOnce({ items: [alice] })
    .mockRejectedValueOnce(new Error('Failed to reload users'));
  vi.mocked(api.listAdminGroups).mockResolvedValue({ items: [] });
  vi.mocked(api.listIdentities).mockResolvedValue({ items: [] } as never);
  vi.mocked(api.disableAdminUser).mockResolvedValue({ username: 'alice', enabled: false });
  render(<AdminUsers config={config} />);

  const row = (await screen.findByText('alice@example.com')).closest('tr')!;
  const actions = createWrapper(row).findButtonDropdown()!;
  actions.openDropdown();
  actions.findItemById('disable')!.click();

  await waitFor(() => expect(api.disableAdminUser).toHaveBeenCalledWith(config, 'alice'));
  await waitFor(() => expect(api.listAdminUsers).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(createWrapper(document.body).findTable()!.findLoadingText()).toBeNull());
  await new Promise((r) => setTimeout(r, 20));

  // The reload failed, so the table still shows the user as it was.
  expect(screen.getByText('Confirmed')).toBeTruthy();
  const alerts = createWrapper(document.body).findAllAlerts().map((a) => a.findContent().getElement().textContent);
  expect(alerts).toContain('Failed to reload users');
});
