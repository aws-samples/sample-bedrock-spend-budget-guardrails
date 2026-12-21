import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { fetchAuthSession } from 'aws-amplify/auth';
import { App } from '../src/App';
import type { BbgConfig } from '../src/config';

// `webAuthnEnabled` is false on deploys whose User Pool has no WebAuthn
// sign-in. The SPA then hides its passkey affordances so operators never
// see a button that errors; this includes the sign-in page.

vi.mock('aws-amplify/auth', () => ({
  confirmResetPassword: vi.fn(),
  confirmSignIn: vi.fn(),
  fetchAuthSession: vi.fn(),
  resetPassword: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const baseConfig: BbgConfig = {
  region: 'us-west-2',
  userPoolId: 'us-west-2_example',
  userPoolClientId: 'exampleclientid',
  userPoolDomain: '',
  apiBaseUrl: 'https://example.invalid',
  gatewayBaseUrl: '',
  webAuthnEnabled: true,
};

const noSession = () =>
  vi.mocked(fetchAuthSession).mockResolvedValue({ tokens: undefined } as Awaited<
    ReturnType<typeof fetchAuthSession>
  >);

describe('sign-in page passkey button', () => {
  it('is hidden when webAuthnEnabled is false', async () => {
    noSession();

    render(<App config={{ ...baseConfig, webAuthnEnabled: false }} />);

    await screen.findByPlaceholderText('admin@example.com');
    expect(screen.queryByText('Sign in with passkey or security key')).toBeNull();
  });

  it('is shown when webAuthnEnabled is true', async () => {
    noSession();

    render(<App config={baseConfig} />);

    await screen.findByPlaceholderText('admin@example.com');
    expect(screen.queryByText('Sign in with passkey or security key')).not.toBeNull();
  });
});
