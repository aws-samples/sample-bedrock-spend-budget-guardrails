import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { SignInOutput } from 'aws-amplify/auth';
import { AuthGate } from '../src/auth/AuthGate';

/**
 * AuthGate: an answer to a request started on one screen is dropped once the
 * user has moved to another screen.
 *
 * "Forgot password?" stays clickable while a sign-in request is in flight
 * (only the Sign in button shows a spinner). A user who opens the
 * reset-password form in that window stays on it when the sign-in answer
 * arrives afterwards.
 *
 * signIn() is stubbed with a promise the test settles explicitly, standing in
 * for the SRP round trips a real sign-in makes.
 */

const auth = vi.hoisted(() => {
  let resolveSignIn: ((r: SignInOutput) => void) | undefined;
  return {
    signIn: vi.fn(
      () =>
        new Promise<SignInOutput>((resolve) => {
          resolveSignIn = resolve;
        }),
    ),
    finishSignIn: (r: SignInOutput) => resolveSignIn?.(r),
    fetchAuthSession: vi.fn(() => Promise.resolve({ tokens: undefined })),
  };
});

vi.mock('aws-amplify/auth', () => ({
  signIn: auth.signIn,
  fetchAuthSession: auth.fetchAuthSession,
  confirmSignIn: vi.fn(),
  resetPassword: vi.fn(),
  confirmResetPassword: vi.fn(),
  signOut: vi.fn(() => Promise.resolve()),
}));

const renderGate = () => render(<AuthGate>{({ displayName }) => <div>Signed in as {displayName}</div>}</AuthGate>);

const startSignInThenOpenForgotPassword = async () => {
  renderGate();
  const emailInput = await screen.findByPlaceholderText('admin@example.com');
  fireEvent.change(emailInput, { target: { value: 'admin@example.com' } });
  const passwordInput = document.querySelector('input[type="password"]') as HTMLInputElement;
  fireEvent.change(passwordInput, { target: { value: 'Temporary-Pass-1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(auth.signIn).toHaveBeenCalledTimes(1);

  // While signIn() is still pending, the user switches to the reset flow.
  fireEvent.click(screen.getByRole('button', { name: 'Forgot password?' }));
  expect(screen.getByRole('button', { name: 'Send reset code' })).toBeTruthy();
};

beforeEach(() => {
  auth.signIn.mockClear();
});

afterEach(() => {
  cleanup();
});

describe('AuthGate sign-in answer arriving after the user opened "Forgot password?"', () => {
  it('a late NEW_PASSWORD_REQUIRED answer does not replace the reset-password form', async () => {
    await startSignInThenOpenForgotPassword();

    await act(async () => {
      auth.finishSignIn({
        isSignedIn: false,
        nextStep: { signInStep: 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED' },
      });
    });

    expect(screen.queryByRole('button', { name: 'Set password & sign in' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send reset code' })).not.toBeNull();
  });
});
