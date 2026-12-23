import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { AdminUsers } from '../src/pages/AdminUsers';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';
import createWrapper from '@cloudscape-design/components/test-utils/dom';

// When the invitation email is turned off, the generated temporary password
// is only ever shown in the Create user dialog after the create succeeds. The
// dialog stays open on that confirmation until the admin closes it, so the
// password is never lost.

vi.mock('../src/api/client', () => ({
  api: {
    listAdminUsers: vi.fn(),
    listAdminGroups: vi.fn(),
    listIdentities: vi.fn(),
    createAdminUser: vi.fn(),
  },
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: '', userPoolClientId: '', userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '', webAuthnEnabled: false,
};

type Created = Awaited<ReturnType<typeof api.createAdminUser>>;

const created: Created = {
  username: 'new.user@example.com',
  temporaryPassword: 'Gen3rated!Pass#42',
};

const openFormWithoutInvite = async () => {
  vi.mocked(api.listAdminUsers).mockResolvedValue({ items: [] });
  vi.mocked(api.listAdminGroups).mockResolvedValue({ items: [{ name: 'Users' }] });
  vi.mocked(api.listIdentities).mockResolvedValue({ items: [] } as Awaited<ReturnType<typeof api.listIdentities>>);

  render(<MemoryRouter><AdminUsers config={config} /></MemoryRouter>);
  await waitFor(() => expect(api.listAdminUsers).toHaveBeenCalledTimes(1));

  fireEvent.click(await screen.findByRole('button', { name: 'Create user' }));
  fireEvent.change(screen.getByPlaceholderText('user@example.com'), {
    target: { value: created.username },
  });
  const inviteToggle = createWrapper(document.body)
    .findAllToggles()
    .find((t) => t.getElement().textContent?.includes('Send invitation email'));
  expect(inviteToggle).toBeTruthy();
  act(() => inviteToggle!.findNativeInput().click());
  expect(inviteToggle!.findNativeInput().getElement().checked).toBe(false);
};

it('shows the generated temporary password after creating a user without an invitation email', async () => {
  vi.mocked(api.createAdminUser).mockResolvedValue(created);
  await openFormWithoutInvite();

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  });
  await waitFor(() => expect(api.createAdminUser).toHaveBeenCalledTimes(1));
  expect(vi.mocked(api.createAdminUser).mock.calls[0][1]).toMatchObject({ sendInvite: false });
  await waitFor(() => expect(api.listAdminUsers).toHaveBeenCalledTimes(2));

  expect(screen.queryByRole('dialog'), 'Create user dialog open on the confirmation').not.toBeNull();
  expect(screen.queryByText(created.temporaryPassword), 'temporary password shown').not.toBeNull();

  const close = screen.getByRole<HTMLButtonElement>('button', { name: 'Close' });
  expect(close.disabled).toBe(false);
  fireEvent.click(close);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps the Create user dialog open when dismissed while the create is pending', async () => {
  let finishCreate: (r: Created) => void = () => undefined;
  vi.mocked(api.createAdminUser).mockImplementation(
    () => new Promise<Created>((resolve) => { finishCreate = resolve; }),
  );
  await openFormWithoutInvite();

  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  await waitFor(() => expect(api.createAdminUser).toHaveBeenCalledTimes(1));

  const modal = createWrapper(document.body).findModal();
  expect(modal).toBeTruthy();
  act(() => modal!.findDismissButton().click());
  expect(screen.queryByRole('dialog'), 'dialog open while the create is pending').not.toBeNull();

  await act(async () => { finishCreate(created); });
  await waitFor(() => expect(api.listAdminUsers).toHaveBeenCalledTimes(2));
  expect(screen.queryByText(created.temporaryPassword), 'temporary password shown').not.toBeNull();
});
