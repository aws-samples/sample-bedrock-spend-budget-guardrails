import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { confirmSignIn, fetchAuthSession, signIn } from 'aws-amplify/auth';
import { AuthGate } from '../src/auth/AuthGate';

// An invited user's first sign-in lands on the "choose a new password"
// form. That form can only succeed while Cognito's challenge session is
// live (AuthSessionValidity: three minutes by default, and at least that).
// Once the session has lapsed, or confirmSignIn moves on to a step the gate
// does not handle, the only way forward is to sign in again, so the form
// always leads back to the sign-in form: through a "Back to sign-in" link,
// and on its own when the session runs out or the step is unsupported.

vi.mock('aws-amplify/auth', () => ({
  confirmResetPassword: vi.fn(),
  confirmSignIn: vi.fn(),
  fetchAuthSession: vi.fn(),
  resetPassword: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.useRealTimers(); });

const cognitoError = (name: string, message: string): Error => {
  const err = new Error(message);
  err.name = name;
  return err;
};

const EXPIRED = 'Invalid session for the user, session is expired.';

const alertText = (): string | null | undefined =>
  createWrapper(document.body).findAlert()?.getElement().textContent;

/** Mounts the gate with no stored session and signs in with a temporary password. */
const openNewPasswordForm = async () => {
  vi.mocked(fetchAuthSession).mockResolvedValue({} as Awaited<ReturnType<typeof fetchAuthSession>>);
  vi.mocked(signIn).mockResolvedValue({
    isSignedIn: false,
    nextStep: { signInStep: 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED' },
  } as Awaited<ReturnType<typeof signIn>>);
  render(<AuthGate>{() => <div>app</div>}</AuthGate>);
  await screen.findByText('Sign in');
  const [emailInput, passwordInput] = createWrapper(document.body).findAllInputs();
  emailInput.setInputValue('invited@example.com');
  passwordInput.setInputValue('Temp-password-1');
  fireEvent.click(screen.getByText('Sign in'));
  await screen.findByText('Set password & sign in');
};

const submitNewPassword = () => {
  createWrapper(document.body).findInput()!.setInputValue('A-new-Password-123');
  fireEvent.click(screen.getByText('Set password & sign in'));
};

describe('AuthGate new-password challenge', () => {
  it('offers a way back to sign-in after the new-password session has expired', async () => {
    vi.mocked(confirmSignIn).mockRejectedValue(cognitoError('NotAuthorizedException', EXPIRED));
    await openNewPasswordForm();

    for (let attempt = 0; attempt < 2; attempt++) {
      submitNewPassword();
      await waitFor(() => expect(alertText()).toContain(EXPIRED));
      await waitFor(() => expect(vi.mocked(confirmSignIn)).toHaveBeenCalledTimes(attempt + 1));
    }
    expect(screen.getByText('Set password & sign in')).toBeTruthy();

    const back = screen.queryByRole('button', { name: /back to sign-in/i });
    expect(back, 'new-password form has no way back to sign-in').not.toBeNull();
    fireEvent.click(back!);
    expect(await screen.findByText('Sign in')).toBeTruthy();
    expect(screen.queryByText('Set password & sign in')).toBeNull();
    expect(alertText()).toBeUndefined();
  });

  it('returns to sign-in before the new-password challenge session runs out', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await openNewPasswordForm();

    act(() => { vi.advanceTimersByTime(3 * 60 * 1000); });

    expect(await screen.findByText('Sign in')).toBeTruthy();
    expect(screen.queryByText('Set password & sign in')).toBeNull();
    expect(alertText()).toMatch(/expired/i);
    expect(vi.mocked(confirmSignIn)).not.toHaveBeenCalled();
  });

  it('returns to sign-in when the new password leads to an unsupported sign-in step', async () => {
    vi.mocked(confirmSignIn).mockResolvedValue({
      isSignedIn: false,
      nextStep: { signInStep: 'CONTINUE_SIGN_IN_WITH_TOTP_SETUP' },
    } as Awaited<ReturnType<typeof confirmSignIn>>);
    await openNewPasswordForm();

    submitNewPassword();

    expect(await screen.findByText('Sign in')).toBeTruthy();
    expect(screen.queryByText('Set password & sign in')).toBeNull();
    expect(alertText()).toContain('CONTINUE_SIGN_IN_WITH_TOTP_SETUP');
  });
});
