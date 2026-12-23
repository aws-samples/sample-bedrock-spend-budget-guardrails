import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { fetchAuthSession, resetPassword } from 'aws-amplify/auth';
import { AuthGate } from '../src/auth/AuthGate';

// Cancelling the reset-confirm form returns to an empty sign-in form: a new
// password typed on the reset form and then abandoned does not appear in the
// sign-in Password input, and "Sign in" stays disabled until the user types
// a password there.

vi.mock('aws-amplify/auth', () => ({
  confirmResetPassword: vi.fn(),
  confirmSignIn: vi.fn(),
  fetchAuthSession: vi.fn(),
  resetPassword: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe('AuthGate reset-confirm Cancel', () => {
  it('clears the abandoned new password from the sign-in form', async () => {
    vi.mocked(fetchAuthSession).mockResolvedValue({} as Awaited<ReturnType<typeof fetchAuthSession>>);
    vi.mocked(resetPassword).mockResolvedValue({} as Awaited<ReturnType<typeof resetPassword>>);
    render(<AuthGate>{() => <div>app</div>}</AuthGate>);
    await screen.findByText('Forgot password?');

    fireEvent.click(screen.getByText('Forgot password?'));
    createWrapper(document.body).findInput()!.setInputValue('user@example.com');
    fireEvent.click(screen.getByText('Send reset code'));
    await screen.findByText('Reset code');

    const [, newPasswordInput] = createWrapper(document.body).findAllInputs();
    newPasswordInput.setInputValue('abandoned-new-password');
    fireEvent.click(screen.getByText('Cancel'));
    await screen.findByText('Forgot password?');

    const [, signInPasswordInput] = createWrapper(document.body).findAllInputs();
    expect(signInPasswordInput.getInputValue()).toBe('');
    const signInButton = createWrapper(document.body)
      .findAllButtons()
      .find((b) => b.getElement().textContent === 'Sign in')!;
    expect(signInButton.isDisabled()).toBe(true);
  });
});
