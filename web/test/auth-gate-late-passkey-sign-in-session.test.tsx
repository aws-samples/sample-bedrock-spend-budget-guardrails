import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { fetchAuthSession } from 'aws-amplify/auth';
import { AuthGate } from '../src/auth/AuthGate';
import { configureAmplify } from '../src/auth/Amplify';
import type { BbgConfig } from '../src/config';

// "Forgot password?" stays clickable while a passkey sign-in is in flight. When
// the user opens the reset-password form in that window and the passkey
// sign-in then succeeds, Amplify has already stored the new session. The gate
// keeps the user on the form they opened and does not leave that session
// behind it: Amplify would refuse every later sign-in with "There is already a
// signed in user.", and a reload would land the user in the app.
//
// The test runs the real Amplify USER_AUTH + WEB_AUTHN sign-in. Cognito is
// answered by a stubbed `fetch` (InitiateAuth returns a WEB_AUTHN challenge,
// RespondToAuthChallenge returns tokens), and `navigator.credentials.get` is
// held open until the test settles it, standing in for the user choosing an
// authenticator in the browser's passkey prompt.

const config: BbgConfig = {
  region: 'us-west-2',
  userPoolId: 'us-west-2_TestPool',
  userPoolClientId: 'testclientid0000000000000',
  userPoolDomain: 'test-domain',
  apiBaseUrl: 'https://example.invalid',
  gatewayBaseUrl: '',
  webAuthnEnabled: true,
};

const USERNAME = '7f1c2d3e-0000-4000-8000-000000000002';
const EMAIL = 'admin@example.com';

const b64url = (o: unknown): string =>
  btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const jwt = (payload: Record<string, unknown>): string =>
  `${b64url({ alg: 'RS256', kid: 'test' })}.${b64url(payload)}.signature`;

const authenticationResult = () => {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + 3600;
  return {
    IdToken: jwt({
      sub: USERNAME,
      'cognito:username': USERNAME,
      email: EMAIL,
      token_use: 'id',
      aud: config.userPoolClientId,
      iat: now,
      exp,
    }),
    AccessToken: jwt({
      sub: USERNAME,
      username: USERNAME,
      token_use: 'access',
      client_id: config.userPoolClientId,
      iat: now,
      exp,
    }),
    RefreshToken: 'refresh-token',
    ExpiresIn: 3600,
    TokenType: 'Bearer',
  };
};

const credentialRequestOptions = {
  challenge: 'dGVzdC1jaGFsbGVuZ2U',
  rpId: 'localhost',
  timeout: 60000,
  userVerification: 'preferred',
  allowCredentials: [{ id: 'Y3JlZC1pZA', type: 'public-key' }],
};

const cognitoTargets: string[] = [];

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/x-amz-json-1.1' } });

const cognitoFetch = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const target = new Headers(init?.headers).get('x-amz-target') ?? '';
  cognitoTargets.push(target);
  if (target.endsWith('.InitiateAuth')) {
    return json({
      ChallengeName: 'WEB_AUTHN',
      Session: 'test-session',
      ChallengeParameters: {
        USERNAME: EMAIL,
        CREDENTIAL_REQUEST_OPTIONS: JSON.stringify(credentialRequestOptions),
      },
    });
  }
  if (target.endsWith('.RespondToAuthChallenge')) {
    return json({ ChallengeParameters: {}, AuthenticationResult: authenticationResult() });
  }
  return json({ __type: 'InternalErrorException', message: `unexpected ${target}` }, 400);
};

const bytes = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer as ArrayBuffer;

class TestAuthenticatorAssertionResponse {
  clientDataJSON = bytes('{"type":"webauthn.get"}');
  authenticatorData = bytes('authenticator-data');
  signature = bytes('signature');
  userHandle = bytes(USERNAME);
}

class TestPublicKeyCredential {
  id = 'Y3JlZC1pZA';
  rawId = bytes('cred-id');
  type = 'public-key';
  authenticatorAttachment = 'cross-platform';
  response = new TestAuthenticatorAssertionResponse();
  getClientExtensionResults() {
    return {};
  }
}

describe('AuthGate passkey sign-in finishing after the user opened "Forgot password?"', () => {
  let chooseAuthenticator: ((c: TestPublicKeyCredential) => void) | undefined;
  const credentialsGet = vi.fn(
    () =>
      new Promise<TestPublicKeyCredential>((resolve) => {
        chooseAuthenticator = resolve;
      }),
  );

  beforeEach(() => {
    cognitoTargets.length = 0;
    chooseAuthenticator = undefined;
    window.localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(cognitoFetch));
    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('PublicKeyCredential', TestPublicKeyCredential);
    vi.stubGlobal('AuthenticatorAssertionResponse', TestAuthenticatorAssertionResponse);
    Object.defineProperty(window.navigator, 'credentials', {
      configurable: true,
      value: { get: credentialsGet },
    });
    configureAmplify(config);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    credentialsGet.mockClear();
    window.localStorage.clear();
  });

  it('does not leave a signed-in session behind the reset-password form', async () => {
    render(<AuthGate>{({ displayName }) => <div>Signed in as {displayName}</div>}</AuthGate>);

    const emailInput = await screen.findByPlaceholderText('admin@example.com');
    fireEvent.change(emailInput, { target: { value: EMAIL } });
    fireEvent.click(screen.getByRole('button', { name: /Sign in with passkey or security key/ }));

    // The browser's passkey prompt is open.
    await waitFor(() => expect(credentialsGet).toHaveBeenCalledTimes(1));

    // Meanwhile the user switches to the reset-password flow.
    fireEvent.click(screen.getByRole('button', { name: 'Forgot password?' }));
    expect(screen.getByRole('button', { name: 'Send reset code' })).toBeTruthy();

    // The user then completes the passkey prompt; Cognito issues tokens.
    await act(async () => {
      chooseAuthenticator?.(new TestPublicKeyCredential());
    });
    await waitFor(() => expect(cognitoTargets.some((t) => t.endsWith('.RespondToAuthChallenge'))).toBe(true));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    // The user stays on the form they opened, and no session is kept behind it.
    expect(screen.getByRole('button', { name: 'Send reset code' })).toBeTruthy();
    const session = await fetchAuthSession();
    expect(session.tokens?.idToken?.payload.email, 'Amplify session held behind the reset-password form').toBeUndefined();
  });
});
