import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { AdminUsers } from '../src/pages/AdminUsers';
import { api } from '../src/api/client';
import type { BbgConfig } from '../src/config';

// While an Edit user save is in flight the dialog's Cancel button is
// disabled. The dialog's other ways out (close X, Esc, overlay click) are
// held back the same way, so the dialog stays open until the save settles
// and a failure can still be shown in it.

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

it('keeps the Edit user dialog open when dismissed while the save is pending', async () => {
  vi.mocked(api.listAdminUsers).mockResolvedValue({
    items: [{
      username: 'alice',
      status: 'CONFIRMED',
      enabled: true,
      attributes: { email: 'alice@example.com', given_name: 'Alice' },
      groups: ['Users'],
    }],
  } as never);
  vi.mocked(api.listAdminGroups).mockResolvedValue({ items: [{ name: 'Users' }] } as never);
  vi.mocked(api.listIdentities).mockResolvedValue({ items: [] } as never);
  let finishUpdate: (r: unknown) => void = () => undefined;
  vi.mocked(api.updateAdminUser).mockImplementation(
    () => new Promise((resolve) => { finishUpdate = resolve; }) as never,
  );
  vi.mocked(api.setAdminUserGroups).mockResolvedValue({} as never);

  render(<AdminUsers config={config} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  expect(screen.getByRole('dialog')).toBeTruthy();
  // Save sends only changed attributes, so change one.
  fireEvent.change(screen.getByDisplayValue('Alice'), { target: { value: 'Alicia' } });

  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(api.updateAdminUser).toHaveBeenCalledTimes(1));

  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel' }).disabled).toBe(true);

  const modal = createWrapper(document.body).findModal();
  expect(modal).toBeTruthy();
  act(() => modal!.findDismissButton().click());
  expect(screen.queryByRole('dialog'), 'dialog open while the save is pending').not.toBeNull();

  await act(async () => { finishUpdate({ username: 'alice', updated: [] }); });
  await waitFor(() => expect(api.listAdminUsers).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('dialog')).toBeNull();
});
