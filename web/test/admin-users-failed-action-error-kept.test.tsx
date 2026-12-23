import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { AdminUsers } from '../src/pages/AdminUsers';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// Two row actions can be in flight at once: the rows stay clickable while a
// Disable request is pending. When the first one fails and the second one
// then succeeds, the admin must still be told that the first one failed.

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

const user = (name: string, enabled: boolean) => ({
  username: name,
  status: 'CONFIRMED',
  enabled,
  attributes: { email: `${name}@example.com` },
  groups: ['Users'],
});

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const chooseDisable = (email: string) => {
  const row = screen.getByText(email).closest('tr')!;
  const actions = createWrapper(row).findButtonDropdown()!;
  actions.openDropdown();
  actions.findItemById('disable')!.click();
};

it('keeps a failed Disable visible when another row\'s Disable succeeds afterwards', async () => {
  vi.mocked(api.listAdminGroups).mockResolvedValue({ items: [{ name: 'Users' }] });
  vi.mocked(api.listIdentities).mockResolvedValue({ items: [], periodHours: 1, truncated: false });
  vi.mocked(api.listAdminUsers)
    .mockResolvedValueOnce({ items: [user('alice', true), user('bob', true)] })
    .mockResolvedValueOnce({ items: [user('alice', true), user('bob', false)] });
  const aliceDisable = deferred<{ username: string; enabled: boolean }>();
  const bobDisable = deferred<{ username: string; enabled: boolean }>();
  vi.mocked(api.disableAdminUser).mockImplementation((_config, username) =>
    username === 'alice' ? aliceDisable.promise : bobDisable.promise,
  );

  render(<AdminUsers config={config} />);
  await screen.findByText('alice@example.com');

  // Disable alice, then bob, while alice's request is still pending.
  chooseDisable('alice@example.com');
  chooseDisable('bob@example.com');
  await waitFor(() => expect(api.disableAdminUser).toHaveBeenCalledTimes(2));

  // Alice's request is refused: the page reports it.
  await act(async () => { aliceDisable.reject(new Error('Not authorized to disable alice')); });
  expect(screen.queryByText('Not authorized to disable alice')).not.toBeNull();

  // Bob's request then succeeds and the list reloads.
  await act(async () => { bobDisable.resolve({ username: 'bob', enabled: false }); });
  await waitFor(() => expect(api.listAdminUsers).toHaveBeenCalledTimes(2));
  await screen.findByText('Disabled');

  // The success of bob's Disable does not replace the report of alice's failure.
  expect(
    screen.queryByText('Not authorized to disable alice'),
    'the failure of alice\'s Disable is still on the page',
  ).not.toBeNull();
  expect(screen.queryByText('Disable successful.')).toBeNull();
});
