import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { confirmResetPassword, fetchAuthSession, resetPassword } from 'aws-amplify/auth';
import { AuthGate } from '../src/auth/AuthGate';

// A user who types a password on the sign-in screen and then follows
// "Forgot password?" (typically because that password was wrong) should get
// an empty "New password" field on the reset screen. The password typed on
// sign-in is not the new password they chose, and it must not be sent as the
// new password when they only fill in the reset code.

vi.mock('aws-amplify/auth', () => ({
  confirmResetPassword: vi.fn(),
  confirmSignIn: vi.fn(),
  fetchAuthSession: vi.fn(),
  resetPassword: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const SIGN_IN_PASSWORD = 'my-old-forgotten-password';

const reachResetScreenAfterTypingSignInPassword = async () => {
  vi.mocked(fetchAuthSession).mockResolvedValue({} as Awaited<ReturnType<typeof fetchAuthSession>>);
  vi.mocked(resetPassword).mockResolvedValue({} as Awaited<ReturnType<typeof resetPassword>>);
  vi.mocked(confirmResetPassword).mockResolvedValue(undefined);
  render(<AuthGate>{() => <div>app</div>}</AuthGate>);
  await screen.findByText('Forgot password?');

  const [emailInput, passwordInput] = createWrapper(document.body).findAllInputs();
  emailInput.setInputValue('user@example.com');
  passwordInput.setInputValue(SIGN_IN_PASSWORD);

  fireEvent.click(screen.getByText('Forgot password?'));
  createWrapper(document.body).findInput()!.setInputValue('user@example.com');
  fireEvent.click(screen.getByText('Send reset code'));
  await screen.findByText('Reset code');
};

describe('AuthGate password reset form', () => {
  it('starts the new-password field empty after a password was typed on sign-in', async () => {
    await reachResetScreenAfterTypingSignInPassword();

    const [, newPasswordInput] = createWrapper(document.body).findAllInputs();
    expect(newPasswordInput.getInputValue()).toBe('');
  });

  it('does not submit the sign-in password as the new password when only the code is entered', async () => {
    await reachResetScreenAfterTypingSignInPassword();

    const [codeInput] = createWrapper(document.body).findAllInputs();
    codeInput.setInputValue('123456');
    fireEvent.click(screen.getByText('Reset password'));

    expect(confirmResetPassword).not.toHaveBeenCalledWith(
      expect.objectContaining({ newPassword: SIGN_IN_PASSWORD }),
    );
  });
});
