import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { confirmResetPassword, fetchAuthSession, resetPassword } from 'aws-amplify/auth';
import { AuthGate } from '../src/auth/AuthGate';

// AuthGate: an answer to a password-reset request that arrives after the user
// left that screen does not move them or show its error (the reset half of
// "a late sign-in or reset answer"; the sign-in half is in
// auth-gate-late-sign-in-result.test.tsx). Each Cognito call is a promise the
// test settles after the user has clicked away.

vi.mock('aws-amplify/auth', () => ({
  confirmResetPassword: vi.fn(),
  confirmSignIn: vi.fn(),
  fetchAuthSession: vi.fn(),
  resetPassword: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const cognitoError = (name: string, message: string): Error => {
  const err = new Error(message);
  err.name = name;
  return err;
};

const alertText = (): string | null | undefined =>
  createWrapper(document.body).findAlert()?.getElement().textContent;

const onSignInForm = () => {
  expect(screen.getByText('Forgot password?')).toBeTruthy();
  expect(screen.queryByText('Send reset code')).toBeNull();
  expect(screen.queryByText('Reset code')).toBeNull();
};

const openForgotPassword = async () => {
  vi.mocked(fetchAuthSession).mockResolvedValue({} as Awaited<ReturnType<typeof fetchAuthSession>>);
  render(<AuthGate>{() => <div>app</div>}</AuthGate>);
  fireEvent.click(await screen.findByText('Forgot password?'));
  createWrapper(document.body).findInput()!.setInputValue('user@example.com');
};

const openCodeForm = async () => {
  vi.mocked(resetPassword).mockResolvedValue({} as Awaited<ReturnType<typeof resetPassword>>);
  await openForgotPassword();
  fireEvent.click(screen.getByText('Send reset code'));
  await screen.findByText('Reset code');
  const [codeInput, passwordInput] = createWrapper(document.body).findAllInputs();
  codeInput.setInputValue('123456');
  passwordInput.setInputValue('a-new-long-password');
};

describe('AuthGate reset answer arriving after the user left the screen', () => {
  it('a late reset-code answer does not open the code form after Back to sign-in', async () => {
    const reset = deferred<Awaited<ReturnType<typeof resetPassword>>>();
    vi.mocked(resetPassword).mockReturnValue(reset.promise);
    await openForgotPassword();

    fireEvent.click(screen.getByText('Send reset code'));
    expect(resetPassword).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Back to sign-in'));
    onSignInForm();

    await act(async () => {
      reset.resolve({} as Awaited<ReturnType<typeof resetPassword>>);
    });

    onSignInForm();
    expect(alertText()).toBeUndefined();
  });

  it('a late reset-code failure shows no error on the sign-in form', async () => {
    const reset = deferred<Awaited<ReturnType<typeof resetPassword>>>();
    vi.mocked(resetPassword).mockReturnValue(reset.promise);
    await openForgotPassword();

    fireEvent.click(screen.getByText('Send reset code'));
    fireEvent.click(screen.getByText('Back to sign-in'));

    await act(async () => {
      reset.reject(cognitoError('LimitExceededException', 'Attempt limit exceeded, please try after some time.'));
    });

    onSignInForm();
    expect(alertText()).toBeUndefined();
  });

  it('a late failure of Reset password shows no error after Cancel', async () => {
    await openCodeForm();
    const confirm = deferred<void>();
    vi.mocked(confirmResetPassword).mockReturnValue(confirm.promise);

    fireEvent.click(screen.getByText('Reset password'));
    expect(confirmResetPassword).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Cancel'));
    onSignInForm();

    await act(async () => {
      confirm.reject(cognitoError('CodeMismatchException', 'Invalid verification code provided, please try again.'));
    });

    onSignInForm();
    expect(alertText()).toBeUndefined();
  });

  it('a reset that completes after Cancel says so on the sign-in form', async () => {
    await openCodeForm();
    const confirm = deferred<void>();
    vi.mocked(confirmResetPassword).mockReturnValue(confirm.promise);

    fireEvent.click(screen.getByText('Reset password'));
    fireEvent.click(screen.getByText('Cancel'));

    await act(async () => {
      confirm.resolve();
    });

    onSignInForm();
    await waitFor(() => expect(alertText()).toContain('Password reset. Sign in with your new password.'));
  });
});
