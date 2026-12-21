import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { confirmResetPassword, fetchAuthSession, resetPassword, signIn } from 'aws-amplify/auth';
import { AuthGate } from '../src/auth/AuthGate';

// Cognito failure messages can contain the word "reset" (for example an
// invited user still in FORCE_CHANGE_PASSWORD gets NotAuthorizedException
// "User password cannot be reset in the current state."). Those failures are
// shown as error alerts; only the completed password reset is a success.

vi.mock('aws-amplify/auth', () => ({
  confirmResetPassword: vi.fn(),
  confirmSignIn: vi.fn(),
  fetchAuthSession: vi.fn(),
  resetPassword: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const cognitoError = (name: string, message: string): Error => {
  const err = new Error(message);
  err.name = name;
  return err;
};

const alertType = (): string | undefined => {
  const alert = createWrapper(document.body).findAlert();
  const cls = alert?.getElement().querySelector('[class*="awsui_type-"]')?.className ?? '';
  return /awsui_type-([a-z]+)_/.exec(cls)?.[1];
};

const alertText = (): string | null | undefined =>
  createWrapper(document.body).findAlert()?.getElement().textContent;

const renderSignedOut = async () => {
  vi.mocked(fetchAuthSession).mockResolvedValue({} as Awaited<ReturnType<typeof fetchAuthSession>>);
  render(<AuthGate>{() => <div>app</div>}</AuthGate>);
  await screen.findByText('Forgot password?');
};

describe('AuthGate alert type', () => {
  it.each([
    ['NotAuthorizedException', 'User password cannot be reset in the current state.'],
    [
      'InvalidParameterException',
      'Cannot reset password for the user as there is no registered/verified email or phone_number',
    ],
  ])('shows a failed reset code request (%s) as an error alert', async (name, message) => {
    vi.mocked(resetPassword).mockRejectedValue(cognitoError(name, message));
    await renderSignedOut();

    fireEvent.click(screen.getByText('Forgot password?'));
    createWrapper(document.body).findInput()!.setInputValue('invited@example.com');
    fireEvent.click(screen.getByText('Send reset code'));

    await waitFor(() => expect(alertText()).toContain(message));
    expect(screen.getByText('Send reset code')).toBeTruthy();
    expect(alertType()).toBe('error');
  });

  it('shows a failed sign-in whose message mentions a reset as an error alert', async () => {
    const message = 'Temporary password has expired and must be reset by an administrator.';
    vi.mocked(signIn).mockRejectedValue(cognitoError('NotAuthorizedException', message));
    await renderSignedOut();

    const [emailInput, passwordInput] = createWrapper(document.body).findAllInputs();
    emailInput.setInputValue('invited@example.com');
    passwordInput.setInputValue('expired-temporary-password');
    fireEvent.click(screen.getByText('Sign in'));

    await waitFor(() => expect(alertText()).toContain(message));
    expect(alertType()).toBe('error');
  });

  it('shows a completed password reset as a success alert', async () => {
    vi.mocked(resetPassword).mockResolvedValue({} as Awaited<ReturnType<typeof resetPassword>>);
    vi.mocked(confirmResetPassword).mockResolvedValue(undefined);
    await renderSignedOut();

    fireEvent.click(screen.getByText('Forgot password?'));
    createWrapper(document.body).findInput()!.setInputValue('user@example.com');
    fireEvent.click(screen.getByText('Send reset code'));
    await screen.findByText('Reset code');

    const [codeInput, passwordInput] = createWrapper(document.body).findAllInputs();
    codeInput.setInputValue('123456');
    passwordInput.setInputValue('a-new-long-password');
    fireEvent.click(screen.getByText('Reset password'));

    await waitFor(() => expect(alertText()).toContain('Password reset. Sign in with your new password.'));
    expect(alertType()).toBe('success');
  });
});
