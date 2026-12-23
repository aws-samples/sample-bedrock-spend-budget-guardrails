import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { confirmSignIn, fetchAuthSession, getCurrentUser, signIn } from 'aws-amplify/auth';
import { AuthGate } from '../src/auth/AuthGate';

// The Email field on the sign-in form stays editable while "Sign in" is in
// flight. When the answer is a new-password challenge, Amplify keeps the
// username that signIn() was called with and confirmSignIn() completes the
// challenge for that account, whatever the Email field says by then. The
// shell must then show the account that actually signed in, not the address
// the user typed afterwards, also when the ID token carries no `email` claim.

vi.mock('aws-amplify/auth', () => ({
  confirmResetPassword: vi.fn(),
  confirmSignIn: vi.fn(),
  fetchAuthSession: vi.fn(),
  getCurrentUser: vi.fn(),
  resetPassword: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const SIGNED_IN_EMAIL = 'alice@example.com';
const EDITED_EMAIL = 'bob@example.com';
const SUB = '7f1c2d3e-0000-4000-8000-00000000a11c';

type Session = Awaited<ReturnType<typeof fetchAuthSession>>;
type SignInOutput = Awaited<ReturnType<typeof signIn>>;

const sessionWithoutEmailClaim = (): Session =>
  ({
    tokens: {
      idToken: { payload: { sub: SUB, 'cognito:username': SUB }, toString: () => 'id-token' },
    },
  }) as unknown as Session;

const typePassword = (value: string) => {
  const passwordInput = document.querySelector('input[type="password"]') as HTMLInputElement;
  fireEvent.change(passwordInput, { target: { value } });
};

describe('AuthGate email edited while sign-in is in flight', () => {
  it('shows the account that completed the new-password challenge, not the address typed afterwards', async () => {
    // No session on mount: the gate shows the sign-in form.
    vi.mocked(fetchAuthSession).mockResolvedValueOnce({} as Session);
    // What Amplify reports for the session the challenge produced.
    vi.mocked(getCurrentUser).mockResolvedValue({
      username: SUB,
      userId: SUB,
      signInDetails: { loginId: SIGNED_IN_EMAIL, authFlowType: 'USER_SRP_AUTH' },
    });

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

    const emailInput = await screen.findByPlaceholderText('admin@example.com');
    fireEvent.change(emailInput, { target: { value: SIGNED_IN_EMAIL } });
    typePassword('temporary password');

    let answerSignIn: (r: SignInOutput) => void = () => {};
    vi.mocked(signIn).mockImplementationOnce(
      () => new Promise<SignInOutput>((resolve) => { answerSignIn = resolve; }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(signIn).toHaveBeenCalledTimes(1));
    expect(vi.mocked(signIn).mock.calls[0][0]).toMatchObject({ username: SIGNED_IN_EMAIL });

    // While the request is pending the user corrects the Email field.
    fireEvent.change(screen.getByPlaceholderText('admin@example.com'), {
      target: { value: EDITED_EMAIL },
    });

    answerSignIn({
      isSignedIn: false,
      nextStep: { signInStep: 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED' },
    } as SignInOutput);

    await screen.findByRole('button', { name: 'Set password & sign in' });
    typePassword('a brand new password');

    // confirmSignIn completes the challenge of the user signIn() was called for.
    vi.mocked(confirmSignIn).mockResolvedValueOnce({
      isSignedIn: true,
      nextStep: { signInStep: 'DONE' },
    });
    vi.mocked(fetchAuthSession).mockResolvedValueOnce(sessionWithoutEmailClaim());

    fireEvent.click(screen.getByRole('button', { name: 'Set password & sign in' }));

    const shellEmail = await screen.findByTestId('shell-email');
    const shellName = screen.getByTestId('shell-display-name');
    expect({ email: shellEmail.textContent, displayName: shellName.textContent }).toEqual({
      email: SIGNED_IN_EMAIL,
      displayName: SIGNED_IN_EMAIL,
    });
  });
});
