import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { AuthGate } from '../src/auth/AuthGate';
import { configureAmplify } from '../src/auth/Amplify';
import type { BbgConfig } from '../src/config';

// A reload with a live Cognito session lands the user back in the app, also
// when the ID token carries no `email` claim. Amplify keeps holding that
// session, and refuses every new sign-in with "There is already a signed in
// user.", so the gate must not show the sign-in form for it.
//
// The session is seeded in localStorage exactly where Amplify's token store
// keeps it after a successful signIn(), so the real Amplify library runs
// without any network.

const config: BbgConfig = {
  region: 'us-west-2',
  userPoolId: 'us-west-2_TestPool',
  userPoolClientId: 'testclientid123',
  userPoolDomain: 'bbg-test',
  apiBaseUrl: 'https://example.invalid',
  gatewayBaseUrl: '',
  webAuthnEnabled: true,
};

const USERNAME = '7f1c2d3e-0000-4000-8000-000000000001';
const EMAIL = 'admin@example.com';
const PREFIX = `CognitoIdentityServiceProvider.${config.userPoolClientId}`;

const b64url = (o: unknown): string =>
  btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const jwt = (payload: Record<string, unknown>): string =>
  `${b64url({ alg: 'RS256', kid: 'test' })}.${b64url(payload)}.signature`;

/** Store a valid session as Amplify does after signIn(); the ID token has no `email` claim. */
const seedStoredSessionWithoutEmailClaim = () => {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + 3600;
  const idToken = jwt({
    sub: USERNAME,
    'cognito:username': USERNAME,
    token_use: 'id',
    aud: config.userPoolClientId,
    iat: now,
    exp,
  });
  const accessToken = jwt({
    sub: USERNAME,
    username: USERNAME,
    token_use: 'access',
    client_id: config.userPoolClientId,
    iat: now,
    exp,
  });
  localStorage.setItem(`${PREFIX}.LastAuthUser`, USERNAME);
  localStorage.setItem(`${PREFIX}.${USERNAME}.idToken`, idToken);
  localStorage.setItem(`${PREFIX}.${USERNAME}.accessToken`, accessToken);
  localStorage.setItem(`${PREFIX}.${USERNAME}.refreshToken`, 'refresh-token');
  localStorage.setItem(`${PREFIX}.${USERNAME}.clockDrift`, '0');
};

const renderGate = () =>
  render(<AuthGate>{({ displayName }) => <div>Signed in as {displayName}</div>}</AuthGate>);

beforeEach(() => {
  localStorage.clear();
  // Nothing here may reach Cognito.
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('network disabled in tests'))));
  configureAmplify(config);
  seedStoredSessionWithoutEmailClaim();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('AuthGate resuming a stored session whose ID token has no email claim', () => {
  it('shows the app after a reload, not the sign-in form', async () => {
    renderGate();
    await waitFor(() => expect(screen.queryByText('Checking session…')).toBeNull());
    expect(document.body.textContent).toMatch(/Signed in as \S/);
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  });

  it('shows the address the user signed in with', async () => {
    localStorage.setItem(
      `${PREFIX}.${USERNAME}.signInDetails`,
      JSON.stringify({ loginId: EMAIL, authFlowType: 'USER_SRP_AUTH' }),
    );
    renderGate();
    expect(await screen.findByText(`Signed in as ${EMAIL}`)).toBeTruthy();
  });
});
