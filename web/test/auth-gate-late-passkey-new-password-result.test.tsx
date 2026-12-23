import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { confirmSignIn, fetchAuthSession, signIn } from 'aws-amplify/auth';
import { AuthGate } from '../src/auth/AuthGate';

// AuthGate drops an answer that arrives after the user left its screen (C2 scan
// 5b F-17). The password sign-in case is in auth-gate-late-sign-in-result and
// the reset cases in auth-gate-late-reset-result. These are the other two:
// - passkey sign-in: "Forgot password?" stays clickable while it runs;
// - new password: Back is disabled while it saves, and the challenge timeout
//   waits for that save: a failure then returns to sign-in with the expiry
//   notice, a success enters the app.

vi.mock('aws-amplify/auth', () => ({
  confirmResetPassword: vi.fn(),
  confirmSignIn: vi.fn(),
  fetchAuthSession: vi.fn(),
  resetPassword: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.useRealTimers(); });

const deferred = <T,>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

type SignInResult = Awaited<ReturnType<typeof signIn>>;

const cognitoError = (name: string, message: string): Error => {
  const err = new Error(message);
  err.name = name;
  return err;
};

const alertText = (): string | null | undefined =>
  createWrapper(document.body).findAlert()?.getElement().textContent;

const renderSignedOut = async () => {
  vi.mocked(fetchAuthSession).mockResolvedValue({} as Awaited<ReturnType<typeof fetchAuthSession>>);
  render(<AuthGate webAuthnEnabled>{() => <div>app</div>}</AuthGate>);
  await screen.findByText('Forgot password?');
};

/** Starts a passkey sign-in that stays pending, then opens "Forgot password?". */
const startPasskeyThenOpenForgotPassword = async () => {
  const pending = deferred<SignInResult>();
  vi.mocked(signIn).mockReturnValue(pending.promise);
  await renderSignedOut();
  createWrapper(document.body).findAllInputs()[0].setInputValue('admin@example.com');
  fireEvent.click(screen.getByText('Sign in with passkey or security key'));
  expect(signIn).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('Forgot password?'));
  expect(screen.getByText('Send reset code')).toBeTruthy();
  return pending;
};

const onResetForm = () => {
  expect(screen.getByText('Send reset code')).toBeTruthy();
  expect(screen.queryByText('app')).toBeNull();
};

/** Signs in with a temporary password, then saves a new one; the save stays pending. */
const saveNewPasswordPending = async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.mocked(signIn).mockResolvedValue({
    isSignedIn: false,
    nextStep: { signInStep: 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED' },
  } as SignInResult);
  const pending = deferred<Awaited<ReturnType<typeof confirmSignIn>>>();
  vi.mocked(confirmSignIn).mockReturnValue(pending.promise);
  await renderSignedOut();
  const [emailInput, passwordInput] = createWrapper(document.body).findAllInputs();
  emailInput.setInputValue('invited@example.com');
  passwordInput.setInputValue('Temp-password-1');
  fireEvent.click(screen.getByText('Sign in'));
  await screen.findByText('Set password & sign in');
  createWrapper(document.body).findInput()!.setInputValue('A-new-Password-123');
  fireEvent.click(screen.getByText('Set password & sign in'));
  expect(confirmSignIn).toHaveBeenCalledTimes(1);
  // The challenge timeout fires while the save is still pending. Cognito may
  // still accept a password sent in time, so the form waits for the answer.
  act(() => { vi.advanceTimersByTime(3 * 60 * 1000); });
  expect(screen.getByText('Set password & sign in')).toBeTruthy();
  expect(alertText() ?? '').not.toMatch(/expired/i);
  return pending;
};

describe('AuthGate late passkey and new-password answers', () => {
  it('a late passkey sign-in does not leave the reset-password form', async () => {
    const pending = await startPasskeyThenOpenForgotPassword();
    vi.mocked(fetchAuthSession).mockResolvedValue({
      tokens: { idToken: { payload: { email: 'admin@example.com' } } },
    } as unknown as Awaited<ReturnType<typeof fetchAuthSession>>);

    await act(async () => {
      pending.resolve({ isSignedIn: true, nextStep: { signInStep: 'DONE' } } as SignInResult);
    });

    onResetForm();
  });

  it('a late passkey cancel shows no error on the reset-password form', async () => {
    const pending = await startPasskeyThenOpenForgotPassword();

    await act(async () => {
      pending.reject(cognitoError('PasskeyAuthenticationCanceled', 'Passkey authentication has been canceled.'));
    });

    onResetForm();
    expect(alertText()).toBeUndefined();
  });

  it('a late new-password failure does not replace the expiry notice', async () => {
    const pending = await saveNewPasswordPending();

    await act(async () => {
      pending.reject(cognitoError('NotAuthorizedException', 'Invalid session for the user, session is expired.'));
    });

    expect(screen.queryByText('Set password & sign in')).toBeNull();
    expect(alertText()).toContain('Your sign-in session expired. Sign in again with your temporary password.');
  });

  it('a late new-password success enters the app instead of leaving its session behind the sign-in form', async () => {
    const pending = await saveNewPasswordPending();
    vi.mocked(fetchAuthSession).mockResolvedValue({
      tokens: { idToken: { payload: { email: 'invited@example.com' } } },
    } as unknown as Awaited<ReturnType<typeof fetchAuthSession>>);

    await act(async () => {
      pending.resolve({ isSignedIn: true, nextStep: { signInStep: 'DONE' } } as Awaited<ReturnType<typeof confirmSignIn>>);
    });

    await waitFor(() => expect(screen.getByText('app')).toBeTruthy());
    expect(screen.queryByText('Sign in')).toBeNull();
  });
});
