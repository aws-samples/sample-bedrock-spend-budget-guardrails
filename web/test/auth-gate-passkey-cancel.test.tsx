import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AuthGate } from '../src/auth/AuthGate';
import { configureAmplify } from '../src/auth/Amplify';
import type { BbgConfig } from '../src/config';
import createWrapper from '@cloudscape-design/components/test-utils/dom';

// When the user dismisses the browser's passkey / security-key prompt, the
// sign-in screen shows the friendly "cancelled" message rather than the raw
// library error. The test runs the real Amplify USER_AUTH + WEB_AUTHN sign-in:
// Cognito is answered by a stubbed `fetch` (InitiateAuth returns a WEB_AUTHN
// challenge) and `navigator.credentials.get` rejects with `NotAllowedError`,
// which is what browsers raise when the user closes the prompt.

const config: BbgConfig = {
  region: 'us-west-2',
  userPoolId: 'us-west-2_TestPool',
  userPoolClientId: 'testclientid0000000000000',
  userPoolDomain: 'test-domain',
  apiBaseUrl: 'https://example.invalid',
  gatewayBaseUrl: '',
  webAuthnEnabled: true,
};

const credentialRequestOptions = {
  challenge: 'dGVzdC1jaGFsbGVuZ2U',
  rpId: 'localhost',
  timeout: 60000,
  userVerification: 'preferred',
  allowCredentials: [{ id: 'Y3JlZC1pZA', type: 'public-key' }],
};

const cognitoTargets: string[] = [];

const cognitoFetch = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const headers = new Headers(init?.headers);
  const target = headers.get('x-amz-target') ?? '';
  cognitoTargets.push(target);
  if (target.endsWith('.InitiateAuth')) {
    return new Response(
      JSON.stringify({
        ChallengeName: 'WEB_AUTHN',
        Session: 'test-session',
        ChallengeParameters: {
          USERNAME: 'admin@example.com',
          CREDENTIAL_REQUEST_OPTIONS: JSON.stringify(credentialRequestOptions),
        },
      }),
      { status: 200, headers: { 'content-type': 'application/x-amz-json-1.1' } },
    );
  }
  return new Response(JSON.stringify({ __type: 'InternalErrorException', message: `unexpected ${target}` }), {
    status: 400,
    headers: { 'content-type': 'application/x-amz-json-1.1' },
  });
};

const userDismissedPrompt = (): Error => {
  const err = new Error(
    'The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sec-assertion-privacy.',
  );
  err.name = 'NotAllowedError';
  return err;
};

describe('AuthGate passkey sign-in', () => {
  const credentialsGet = vi.fn();

  beforeEach(() => {
    cognitoTargets.length = 0;
    window.localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(cognitoFetch));
    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('PublicKeyCredential', function PublicKeyCredential() {});
    credentialsGet.mockRejectedValue(userDismissedPrompt());
    Object.defineProperty(window.navigator, 'credentials', {
      configurable: true,
      value: { get: credentialsGet },
    });
    configureAmplify(config);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it('shows the friendly cancelled message when the user dismisses the passkey prompt', async () => {
    render(<AuthGate>{() => <div>signed in</div>}</AuthGate>);

    const emailInput = await screen.findByPlaceholderText('admin@example.com');
    fireEvent.change(emailInput, { target: { value: 'admin@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: /Sign in with passkey or security key/ }));

    // The real WebAuthn ceremony was started and the user cancelled it.
    await waitFor(() => expect(credentialsGet).toHaveBeenCalledTimes(1));
    expect(cognitoTargets.some((t) => t.endsWith('.InitiateAuth'))).toBe(true);

    // The sign-in attempt has finished and its error alert is on screen.
    await waitFor(() => expect(createWrapper(document.body).findAlert()).not.toBeNull());
    const shown = createWrapper(document.body).findAlert()?.findContent()?.getElement().textContent ?? '';
    expect(shown).toBe('Passkey / security key sign-in cancelled.');
  });
});
