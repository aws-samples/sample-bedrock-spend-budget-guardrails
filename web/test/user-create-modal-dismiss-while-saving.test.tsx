import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AdminUsers } from '../src/pages/AdminUsers';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';
import createWrapper from '@cloudscape-design/components/test-utils/dom';

// While a user create is in flight the dialog's Cancel button is disabled.
// The dialog's other ways out (close X, Esc, overlay click) are held back the
// same way, so the dialog stays open until the request settles.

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

it('keeps the Create user dialog open when dismissed while the create is pending', async () => {
  vi.mocked(api.listAdminUsers).mockResolvedValue({ items: [] });
  vi.mocked(api.listAdminGroups).mockResolvedValue({ items: [{ name: 'Users' }] });
  vi.mocked(api.listIdentities).mockResolvedValue({ items: [] });
  let finishCreate: (r: { username: string; temporaryPassword: string }) => void = () => undefined;
  vi.mocked(api.createAdminUser).mockImplementation(
    () => new Promise((resolve) => { finishCreate = resolve; }),
  );

  render(<AdminUsers config={config} />);
  await waitFor(() => expect(api.listAdminUsers).toHaveBeenCalledTimes(1));
  fireEvent.click(await screen.findByRole('button', { name: 'Create user' }));

  fireEvent.change(screen.getByPlaceholderText('user@example.com'), {
    target: { value: 'alice@example.com' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
  await waitFor(() => expect(api.createAdminUser).toHaveBeenCalledTimes(1));

  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);

  const modal = createWrapper(document.body).findModal();
  expect(modal).toBeTruthy();
  act(() => modal!.findDismissButton().click());
  expect(screen.queryByRole('dialog'), 'dialog open while the create is pending').not.toBeNull();

  await act(async () => {
    finishCreate({ username: 'alice@example.com', temporaryPassword: 'Tmp-Pass-1!' });
  });
  await waitFor(() => expect(api.listAdminUsers).toHaveBeenCalledTimes(2));
});
