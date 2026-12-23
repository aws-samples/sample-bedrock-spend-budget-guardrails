import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { AdminUsers } from '../src/pages/AdminUsers';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// Saving the Edit user dialog sends two requests: the attribute update, then
// the group update. When the attribute update succeeds and the group update
// fails, the server already holds the new attributes, so the user list is
// reloaded. Reopening Edit for that user shows what the server stores, and a
// second Save does not write the old attributes back.

vi.mock('../src/api/client', () => ({
  api: {
    listAdminUsers: vi.fn(),
    listAdminGroups: vi.fn(),
    listIdentities: vi.fn(),
    updateAdminUser: vi.fn(),
    setAdminUserGroups: vi.fn(),
  },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

const givenNameInput = (): HTMLInputElement =>
  screen.getByLabelText<HTMLInputElement>('Given name');

it('reopened Edit dialog shows the attributes saved before the group update failed', async () => {
  // Server-side user record; the attribute update writes to it.
  const stored = {
    username: 'alice',
    status: 'CONFIRMED',
    enabled: true,
    attributes: { email: 'alice@example.com', given_name: 'Alice', family_name: 'Smith' } as Record<string, string>,
    groups: ['Users'],
  };
  vi.mocked(api.listAdminUsers).mockImplementation(async () => ({
    items: [{ ...stored, attributes: { ...stored.attributes }, groups: [...stored.groups] }],
  }) as never);
  vi.mocked(api.listAdminGroups).mockResolvedValue({ items: [{ name: 'Users' }, { name: 'Admins' }] } as never);
  vi.mocked(api.listIdentities).mockResolvedValue({ items: [] } as never);
  vi.mocked(api.updateAdminUser).mockImplementation(async (_config, username, body) => {
    if (body.givenName !== undefined) stored.attributes.given_name = body.givenName;
    if (body.familyName !== undefined) stored.attributes.family_name = body.familyName;
    return { username, updated: ['given_name', 'family_name'] } as never;
  });
  vi.mocked(api.setAdminUserGroups).mockRejectedValue(new Error('Group update failed: throttled'));

  render(<MemoryRouter><AdminUsers config={config} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));

  // Change the given name and save; attributes are stored, groups fail.
  const input = givenNameInput();
  expect(input.value).toBe('Alice');
  fireEvent.change(input, { target: { value: 'Alicia' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByText('Group update failed: throttled');
  expect(api.updateAdminUser).toHaveBeenCalledTimes(1);
  expect(stored.attributes.given_name, 'server stores the new given name').toBe('Alicia');

  // Close the dialog with Cancel and open Edit for the same user again.
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(createWrapper(document.body).findModal()).toBeNull());
  await act(async () => { await Promise.resolve(); });
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));

  await waitFor(
    () => expect(givenNameInput().value, 'reopened form shows the stored given name').toBe('Alicia'),
    { timeout: 1000, onTimeout: (error) => error },
  );
});
