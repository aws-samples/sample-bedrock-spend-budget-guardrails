import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AuthGate } from '../src/auth/AuthGate';
import { configureAmplify } from '../src/auth/Amplify';
import type { BbgConfig } from '../src/config';

// A page load whose session check fails only because the network is briefly
// down shows the sign-in form, but Amplify keeps the stored tokens on a
// transient refresh failure. Once the network is back, a sign-in click finds
// that session ("There is already a signed in user.") and must take the user
// into the app with it.

const config: BbgConfig = {
  region: 'us-west-2', userPoolId: 'us-west-2_TestPool', userPoolClientId: 'testclient',
  userPoolDomain: 'bbg-test', apiBaseUrl: 'https://example.invalid', gatewayBaseUrl: '',
  webAuthnEnabled: true,
};
const user = 'alice';
const userEmail = 'alice@example.com';

const b64url = (o: object): string =>
  btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const jwt = (payload: Record<string, unknown>): string =>
  `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url(payload)}.sig`;
const claims = (expOffsetSec: number) => {
  const now = Math.floor(Date.now() / 1000);
  return { sub: 'sub-alice', 'cognito:username': user, email: userEmail, iat: now, exp: now + expOffsetSec };
};

let networkUp = false;
const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
  if (!networkUp) throw new TypeError('Failed to fetch');
  const target = new Headers(init?.headers).get('x-amz-target') ?? '';
  if (target.endsWith('GetTokensFromRefreshToken')) {
    return new Response(JSON.stringify({
      AuthenticationResult: {
        AccessToken: jwt(claims(3600)), IdToken: jwt(claims(3600)), ExpiresIn: 3600, TokenType: 'Bearer',
      },
    }), { status: 200, headers: { 'content-type': 'application/x-amz-json-1.1' } });
  }
  return new Response(JSON.stringify({ __type: 'InvalidParameterException', message: `unexpected ${target}` }),
    { status: 400, headers: { 'content-type': 'application/x-amz-json-1.1' } });
});

beforeEach(() => {
  localStorage.clear();
  // A session from an earlier visit whose access and ID tokens have expired
  // but whose refresh token is still good.
  const prefix = `CognitoIdentityServiceProvider.${config.userPoolClientId}`;
  localStorage.setItem(`${prefix}.LastAuthUser`, user);
  localStorage.setItem(`${prefix}.${user}.accessToken`, jwt(claims(-60)));
  localStorage.setItem(`${prefix}.${user}.idToken`, jwt(claims(-60)));
  localStorage.setItem(`${prefix}.${user}.refreshToken`, 'refresh-token');
  localStorage.setItem(`${prefix}.${user}.clockDrift`, '0');
  networkUp = false;
  vi.stubGlobal('fetch', fetchMock);
  configureAmplify(config);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); fetchMock.mockClear(); localStorage.clear(); });

// Mounts the gate with the network down and waits for the sign-in form, then
// brings the network back and fills in the email.
const mountWhileOffline = async () => {
  render(<AuthGate>{({ email }) => <div>Signed in as {email}</div>}</AuthGate>);
  await screen.findByRole('button', { name: 'Sign in with passkey or security key' }, { timeout: 10_000 });
  expect(fetchMock).toHaveBeenCalled();
  networkUp = true;
  fireEvent.change(screen.getByPlaceholderText('admin@example.com'), { target: { value: userEmail } });
};

const expectSignedIn = async () => {
  await screen.findByText(/Signed in as|There is already a signed in user\./, undefined, { timeout: 10_000 });
  expect(screen.queryByText('There is already a signed in user.')).toBeNull();
  expect(screen.getByText(`Signed in as ${userEmail}`)).toBeTruthy();
};

it('passkey sign-in after a network-failed session check opens the existing session', async () => {
  await mountWhileOffline();
  const passkey = screen.getByRole('button', { name: 'Sign in with passkey or security key' });
  await waitFor(() => expect(passkey.hasAttribute('disabled')).toBe(false));
  fireEvent.click(passkey);
  await expectSignedIn();
}, 30_000);

it('password sign-in after a network-failed session check opens the existing session', async () => {
  await mountWhileOffline();
  const passwordInput = document.querySelector('input[type="password"]');
  expect(passwordInput).not.toBeNull();
  fireEvent.change(passwordInput as Element, { target: { value: 'any-password' } });
  const signIn = screen.getByRole('button', { name: 'Sign in' });
  await waitFor(() => expect(signIn.hasAttribute('disabled')).toBe(false));
  fireEvent.click(signIn);
  await expectSignedIn();
}, 30_000);
