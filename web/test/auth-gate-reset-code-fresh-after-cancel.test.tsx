import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import createWrapper from '@cloudscape-design/components/test-utils/dom';
import { fetchAuthSession, resetPassword } from 'aws-amplify/auth';
import { AuthGate } from '../src/auth/AuthGate';

// Each "Send reset code" emails a new code and supersedes the previous one.
// A user who typed a code, cancelled the reset, and then requested another
// code must find the "Reset code" field empty, not filled with the old code
// that Cognito no longer accepts.

vi.mock('aws-amplify/auth', () => ({
  confirmResetPassword: vi.fn(),
  confirmSignIn: vi.fn(),
  fetchAuthSession: vi.fn(),
  resetPassword: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const requestResetCode = async () => {
  fireEvent.click(screen.getByText('Forgot password?'));
  createWrapper(document.body).findInput()!.setInputValue('user@example.com');
  fireEvent.click(screen.getByText('Send reset code'));
  await screen.findByText('Reset code');
};

describe('AuthGate password reset', () => {
  it('shows an empty reset code field after a cancelled reset is started again', async () => {
    vi.mocked(fetchAuthSession).mockResolvedValue({} as Awaited<ReturnType<typeof fetchAuthSession>>);
    vi.mocked(resetPassword).mockResolvedValue({} as Awaited<ReturnType<typeof resetPassword>>);
    render(<AuthGate>{() => <div>app</div>}</AuthGate>);
    await screen.findByText('Forgot password?');

    await requestResetCode();
    const [firstCodeInput] = createWrapper(document.body).findAllInputs();
    firstCodeInput.setInputValue('111111');

    fireEvent.click(screen.getByText('Cancel'));
    await screen.findByText('Forgot password?');

    await requestResetCode();
    expect(resetPassword).toHaveBeenCalledTimes(2);
    const [secondCodeInput] = createWrapper(document.body).findAllInputs();
    expect(secondCodeInput.getInputValue()).toBe('');
  });
});
