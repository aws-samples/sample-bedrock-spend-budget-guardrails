import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { AdminUsers } from '../src/pages/AdminUsers';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// Disabling a user reloads the user list once the disable is applied. When
// the admin also clicks Refresh while the disable is still in flight, that
// earlier reload can answer after the one started by the disable. The table
// must still show the user as disabled, matching the success banner.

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

type ListedUsers = Awaited<ReturnType<typeof api.listAdminUsers>>;

const user = (enabled: boolean): ListedUsers['items'][number] => ({
  username: 'alice',
  status: 'CONFIRMED',
  enabled,
  attributes: { email: 'alice@example.com', given_name: 'Alice' },
  groups: [],
});

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
};

it('a disabled user stays disabled when a manual refresh started before the disable answers last', async () => {
  const disableDone = deferred<{ username: string; enabled: boolean }>();
  const listFromRefreshButton = deferred<ListedUsers>();
  const listAfterDisable = deferred<ListedUsers>();
  vi.mocked(api.listAdminUsers)
    .mockResolvedValueOnce({ items: [user(true)] })
    .mockReturnValueOnce(listFromRefreshButton.promise)
    .mockReturnValueOnce(listAfterDisable.promise);
  vi.mocked(api.listAdminGroups).mockResolvedValue({ items: [] });
  vi.mocked(api.listIdentities).mockResolvedValue({ items: [] } as unknown as Awaited<ReturnType<typeof api.listIdentities>>);
  vi.mocked(api.disableAdminUser).mockReturnValue(disableDone.promise);
  render(<AdminUsers config={config} />);

  // Disable the user; the request is still in flight.
  const row = (await screen.findByText('alice@example.com')).closest('tr')!;
  const actions = createWrapper(row).findButtonDropdown()!;
  actions.openDropdown();
  actions.findItemById('disable')!.click();
  await waitFor(() => expect(api.disableAdminUser).toHaveBeenCalledWith(config, 'alice'));

  // Meanwhile the admin clicks Refresh; the server has not applied the
  // disable yet when it reads the list.
  await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' }).hasAttribute('disabled')).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(api.listAdminUsers).toHaveBeenCalledTimes(2));

  // The disable completes and its own reload starts.
  disableDone.resolve({ username: 'alice', enabled: false });
  await waitFor(() => expect(api.listAdminUsers).toHaveBeenCalledTimes(3));

  // The reload after the disable answers first.
  listAfterDisable.resolve({ items: [user(false)] });
  await screen.findByText('Disable successful.');
  await screen.findByText('Disabled');

  // Then the manual refresh answers, with the list it read earlier.
  listFromRefreshButton.resolve({ items: [user(true)] });
  await new Promise((r) => setTimeout(r, 20));

  expect(screen.getByText('Disable successful.')).toBeTruthy();
  expect(screen.queryByText('Confirmed')).toBeNull();
  expect(screen.getByText('Disabled')).toBeTruthy();
});
