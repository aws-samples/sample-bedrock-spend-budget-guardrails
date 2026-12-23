import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import type { ConfirmSignInOutput } from 'aws-amplify/auth';
import { confirmSignIn, fetchAuthSession, signIn } from 'aws-amplify/auth';
import { AuthGate } from '../src/auth/AuthGate';

// The new-password form gives way to sign-in 2:45 after it opens, a little
// before Cognito's three-minute challenge session lapses. A new password
// submitted just before then can still be accepted by Cognito, in which case
// Amplify holds the user's tokens: the gate lets that user in with the
// session they now have instead of reporting an expired session.

vi.mock('aws-amplify/auth', () => ({
  confirmResetPassword: vi.fn(),
  confirmSignIn: vi.fn(),
  fetchAuthSession: vi.fn(),
  getCurrentUser: vi.fn(),
  resetPassword: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.useRealTimers(); });

const NEW_PASSWORD_FORM_MS = 3 * 60 * 1000 - 15 * 1000;

const alertText = (): string | null | undefined =>
  createWrapper(document.body).findAlert()?.getElement().textContent;

describe('AuthGate new password submitted just before the form times out', () => {
  it('signs the user in when confirmSignIn succeeds after the form has timed out', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    let finishConfirm: ((r: ConfirmSignInOutput) => void) | undefined;
    vi.mocked(confirmSignIn).mockImplementation(
      () => new Promise<ConfirmSignInOutput>((resolve) => { finishConfirm = resolve; }),
    );
    vi.mocked(fetchAuthSession).mockResolvedValue({} as Awaited<ReturnType<typeof fetchAuthSession>>);
    vi.mocked(signIn).mockResolvedValue({
      isSignedIn: false,
      nextStep: { signInStep: 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED' },
    } as Awaited<ReturnType<typeof signIn>>);

    render(<AuthGate>{({ email }) => <div>Signed in as {email}</div>}</AuthGate>);
    await screen.findByText('Sign in');
    const [emailInput, passwordInput] = createWrapper(document.body).findAllInputs();
    emailInput.setInputValue('invited@example.com');
    passwordInput.setInputValue('Temp-password-1');
    fireEvent.click(screen.getByText('Sign in'));
    await screen.findByText('Set password & sign in');

    act(() => { vi.advanceTimersByTime(NEW_PASSWORD_FORM_MS - 2000); });
    createWrapper(document.body).findInput()!.setInputValue('A-new-Password-123');
    fireEvent.click(screen.getByText('Set password & sign in'));
    expect(vi.mocked(confirmSignIn)).toHaveBeenCalledTimes(1);

    // The form's time runs out while confirmSignIn is still in flight.
    act(() => { vi.advanceTimersByTime(5000); });

    // Cognito accepts the new password and Amplify caches the tokens.
    vi.mocked(fetchAuthSession).mockResolvedValue({
      tokens: { idToken: { payload: { email: 'invited@example.com' } } },
    } as unknown as Awaited<ReturnType<typeof fetchAuthSession>>);
    await act(async () => {
      finishConfirm?.({ isSignedIn: true, nextStep: { signInStep: 'DONE' } });
    });

    expect(alertText() ?? '', 'told a signed-in user their session expired').not.toMatch(/expired/i);
    expect(
      await screen.findByText('Signed in as invited@example.com', {}, { timeout: 1000 }),
    ).toBeTruthy();
  });
});
