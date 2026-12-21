import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { confirmSignIn, fetchAuthSession, signIn } from 'aws-amplify/auth';
import { AuthGate } from '../src/auth/AuthGate';

// Once signed in, AuthGate hands the shell an email and a display name that
// are always non-empty (AuthCtx.displayName). An ID token whose `email` claim
// is an empty string, with no `name` / `given_name`, is treated like one with
// no `email` claim: the shell gets the address the user signed in with.

vi.mock('aws-amplify/auth', () => ({
  confirmResetPassword: vi.fn(),
  confirmSignIn: vi.fn(),
  fetchAuthSession: vi.fn(),
  resetPassword: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const TYPED_EMAIL = 'admin@example.com';

type Session = Awaited<ReturnType<typeof fetchAuthSession>>;

const sessionWithIdPayload = (payload: Record<string, unknown>): Session =>
  ({ tokens: { idToken: { payload, toString: () => 'id-token' } } }) as unknown as Session;

const renderGate = async () => {
  // No session on mount: the gate shows the sign-in form.
  vi.mocked(fetchAuthSession).mockResolvedValueOnce({} as Session);
  render(
    <AuthGate>
      {({ email, displayName }) => (
        <div>
          <span data-testid="shell-email">{email}</span>
          <span data-testid="shell-display-name">{displayName}</span>
        </div>
      )}
    </AuthGate>,
  );
  const emailInput = await screen.findByPlaceholderText(TYPED_EMAIL);
  fireEvent.change(emailInput, { target: { value: TYPED_EMAIL } });
};

const typePassword = (value: string) => {
  const passwordInput = document.querySelector('input[type="password"]') as HTMLInputElement;
  fireEvent.change(passwordInput, { target: { value } });
};

const expectShellIdentity = async () => {
  const shellEmail = await screen.findByTestId('shell-email');
  const shellName = screen.getByTestId('shell-display-name');
  expect({ email: shellEmail.textContent, displayName: shellName.textContent }).toEqual({
    email: TYPED_EMAIL,
    displayName: TYPED_EMAIL,
  });
};

describe('AuthGate signed-in identity', () => {
  it('password sign-in with an empty email claim gives the shell the typed email as email and display name', async () => {
    await renderGate();
    typePassword('correct horse battery');

    vi.mocked(signIn).mockResolvedValueOnce({
      isSignedIn: true,
      nextStep: { signInStep: 'DONE' },
    });
    vi.mocked(fetchAuthSession).mockResolvedValueOnce(sessionWithIdPayload({ email: '' }));

    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    await waitFor(() => expect(fetchAuthSession).toHaveBeenCalledTimes(2));
    await expectShellIdentity();
  });

  it('passkey sign-in with an empty email claim gives the shell the typed email as email and display name', async () => {
    await renderGate();

    vi.mocked(signIn).mockResolvedValueOnce({
      isSignedIn: true,
      nextStep: { signInStep: 'DONE' },
    });
    vi.mocked(fetchAuthSession).mockResolvedValueOnce(sessionWithIdPayload({ email: '' }));

    fireEvent.click(screen.getByRole('button', { name: 'Sign in with passkey or security key' }));

    await waitFor(() => expect(fetchAuthSession).toHaveBeenCalledTimes(2));
    await expectShellIdentity();
  });

  it('new-password sign-in with an empty email claim gives the shell the typed email as email and display name', async () => {
    await renderGate();
    typePassword('temporary password');

    vi.mocked(signIn).mockResolvedValueOnce({
      isSignedIn: false,
      nextStep: { signInStep: 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED' },
    } as Awaited<ReturnType<typeof signIn>>);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    await screen.findByRole('button', { name: 'Set password & sign in' });
    typePassword('a brand new password');

    vi.mocked(confirmSignIn).mockResolvedValueOnce({
      isSignedIn: true,
      nextStep: { signInStep: 'DONE' },
    });
    vi.mocked(fetchAuthSession).mockResolvedValueOnce(sessionWithIdPayload({ email: '' }));

    fireEvent.click(screen.getByRole('button', { name: 'Set password & sign in' }));

    await waitFor(() => expect(fetchAuthSession).toHaveBeenCalledTimes(2));
    await expectShellIdentity();
  });
});
