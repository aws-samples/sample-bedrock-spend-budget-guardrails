import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { AdminUsers } from '../src/pages/AdminUsers';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// Saving the Edit user modal writes the attributes first and the group
// membership second. When the attributes are saved but the group update
// fails, the new attributes are already stored on the server. If the admin
// then closes the modal, reopens Edit for the same user and saves a group
// change, the earlier attribute change must not be reverted.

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

type ListedUsers = Awaited<ReturnType<typeof api.listAdminUsers>>;
type UpdateBody = Parameters<typeof api.updateAdminUser>[2];

const modal = () => createWrapper(document.body).findModal()!;

const formInput = (label: string) => {
  const field = createWrapper(modal().getElement())
    .findAllFormFields()
    .find((f) => f.findLabel()?.getElement().textContent === label)!;
  return createWrapper(field.getElement()).findInput()!;
};

const openEdit = async () => {
  const row = (await screen.findByText('alice@example.com')).closest('tr')!;
  const edit = Array.from(row.querySelectorAll('button')).find((b) => b.textContent === 'Edit')!;
  fireEvent.click(edit);
  await waitFor(() => expect(modal()).toBeTruthy());
};

it('saving a group change after a failed group update keeps the attributes saved just before', async () => {
  // A small in-memory stand-in for the user pool.
  const server = {
    attributes: { email: 'alice@example.com', given_name: 'Alice', family_name: 'Smith' } as Record<string, string>,
    groups: [] as string[],
  };
  vi.mocked(api.listAdminUsers).mockImplementation(async () => ({
    items: [{
      username: 'alice',
      status: 'CONFIRMED',
      enabled: true,
      attributes: { ...server.attributes },
      groups: [...server.groups],
    }],
  } as ListedUsers));
  vi.mocked(api.listAdminGroups).mockResolvedValue({ items: [{ name: 'Admins' }, { name: 'Analysts' }] });
  vi.mocked(api.listIdentities).mockResolvedValue({ items: [] } as unknown as Awaited<ReturnType<typeof api.listIdentities>>);
  vi.mocked(api.updateAdminUser).mockImplementation(async (_c, username, body: UpdateBody) => {
    if (body.name !== undefined) server.attributes.name = body.name;
    if (body.givenName !== undefined) server.attributes.given_name = body.givenName;
    if (body.familyName !== undefined) server.attributes.family_name = body.familyName;
    if (body.email !== undefined) server.attributes.email = body.email;
    if (body.team !== undefined) server.attributes['custom:team'] = body.team;
    return { username, updated: Object.keys(body) };
  });
  vi.mocked(api.setAdminUserGroups)
    .mockRejectedValueOnce(new Error('Group update failed'))
    .mockImplementation(async (_c, username, groups) => {
      server.groups = [...groups];
      return { username, groups };
    });
  render(<AdminUsers config={config} />);

  // First save: the given name is stored, the group update fails.
  await openEdit();
  formInput('Given name').setInputValue('Alicia');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByText('Group update failed');
  expect(server.attributes.given_name).toBe('Alicia');

  // The admin closes the modal and opens Edit for the same user again.
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(createWrapper(document.body).findModal()).toBeNull());
  await openEdit();

  // Second save: only the groups are changed this time.
  const groupsSelect = createWrapper(modal().getElement()).findMultiselect()!;
  groupsSelect.openDropdown();
  groupsSelect.selectOptionByValue('Analysts');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(api.setAdminUserGroups).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(createWrapper(document.body).findModal()).toBeNull());

  expect(server.groups).toEqual(['Analysts']);
  expect(server.attributes.given_name).toBe('Alicia');
});
