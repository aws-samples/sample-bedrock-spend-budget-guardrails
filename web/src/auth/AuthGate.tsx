import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { NonCancelableCustomEvent } from '@cloudscape-design/components';
import {
  confirmResetPassword,
  confirmSignIn,
  fetchAuthSession,
  getCurrentUser,
  resetPassword,
  signIn,
  signOut as amplifySignOut,
} from 'aws-amplify/auth';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import Container from '@cloudscape-design/components/container';
import Form from '@cloudscape-design/components/form';
import FormField from '@cloudscape-design/components/form-field';
import Header from '@cloudscape-design/components/header';
import Input from '@cloudscape-design/components/input';
import Link from '@cloudscape-design/components/link';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Spinner from '@cloudscape-design/components/spinner';

type Phase =
  | { kind: 'loading' }
  | { kind: 'signed-out' }
  | { kind: 'sign-in' }
  | { kind: 'new-password'; username: string }
  | { kind: 'forgot-start' }
  | { kind: 'forgot-confirm'; username: string }
  | { kind: 'signed-in' };

interface AuthCtx {
  email: string;
  /**
   * Friendly name for the top-nav: standard Cognito `name`, else
   * `given_name [family_name]`, else falls back to the email. Always
   * non-empty when signed in.
   */
  displayName: string;
  signOut: () => void;
}

interface AuthGateProps {
  children: (ctx: AuthCtx) => ReactNode;
  /** Show the passkey sign-in button (`BbgConfig.webAuthnEnabled`, F-12). */
  webAuthnEnabled?: boolean;
}

/**
 * Derive the display name from an ID-token payload. Prefers the standard
 * `name` attribute, then `given_name [family_name]`, then the email. Returns
 * '' if nothing is present (caller falls back to its known email).
 */
export const displayNameFromPayload = (payload: Record<string, unknown> | undefined): string => {
  if (!payload) return '';
  const name = (payload.name as string | undefined)?.trim();
  if (name) return name;
  const given = (payload.given_name as string | undefined)?.trim();
  const family = (payload.family_name as string | undefined)?.trim();
  const composed = [given, family].filter(Boolean).join(' ');
  if (composed) return composed;
  return (payload.email as string | undefined)?.trim() ?? '';
};

/** The one non-error notice shown in the alert slot, after a completed reset (F-14). */
const PASSWORD_RESET_NOTICE = 'Password reset. Sign in with your new password.';

/**
 * How long the new-password form stays up. Cognito keeps the
 * NEW_PASSWORD_REQUIRED challenge session for the app client's
 * AuthSessionValidity (3 minutes by default, and never less); once it has
 * lapsed every confirmSignIn fails, so the form gives way to sign-in a
 * little before that (F-16).
 */
const NEW_PASSWORD_SESSION_MS = 3 * 60 * 1000 - 15 * 1000;

/**
 * The signed-in address: the ID token's email claim when it is set, else
 * `typed` (what the user entered), else the address the session was signed
 * in with (F-11, F-15). Always non-empty for a live session.
 */
const sessionEmail = async (payload: Record<string, unknown> | undefined, typed?: string): Promise<string> => {
  const claim = payload?.email;
  if (typeof claim === 'string' && claim) return claim;
  if (typed) return typed;
  const u = await getCurrentUser();
  return u.signInDetails?.loginId || u.username;
};

/** Amplify refuses a new sign-in while it still holds a session. */
const isAlreadySignedIn = (err: unknown): boolean =>
  (err as Error)?.name === 'UserAlreadyAuthenticatedException';

/** The browser prompt was dismissed or timed out. Amplify wraps the browser's
 *  NotAllowedError in PasskeyAuthenticationCanceled, "...has been canceled." (F-23). */
const isPasskeyCancel = (err: unknown): boolean => {
  const name = (err as Error)?.name ?? '';
  const msg = (err as Error)?.message ?? '';
  return (
    name === 'PasskeyAuthenticationCanceled' ||
    name === 'NotAllowedError' ||
    /NotAllowedError|cancell?ed/.test(msg)
  );
};

export const AuthGate = ({ children, webAuthnEnabled = true }: AuthGateProps) => {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [submitting, setSubmitting] = useState(false);

  // The navigation links stay clickable while a request is in flight, so each
  // handler checks after an await that the user is still on the screen the
  // answer belongs to, and drops it otherwise (F-17).
  const phaseRef = useRef(phase);
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);
  const isOn = (...kinds: Phase['kind'][]) => kinds.includes(phaseRef.current.kind);
  // A new password sent before the form's time ran out can still be accepted:
  // Cognito keeps the challenge until 3:00, so its answer decides, not the timer.
  // When the time runs out during that confirm, `expired` records it, and a
  // failed answer then leaves the form the way the timer would have.
  const confirming = useRef(false);
  const expired = useRef(false);
  const expireNewPassword = () => {
    setPassword('');
    setError('Your sign-in session expired. Sign in again with your temporary password.');
    setPhase({ kind: 'sign-in' });
  };

  /** Enter the app with the session Amplify now holds. */
  const enter = async (typed?: string) => {
    const s = await fetchAuthSession();
    const payload = s.tokens?.idToken?.payload as Record<string, unknown> | undefined;
    if (!payload) throw new Error('No session after sign-in.');
    const e = await sessionEmail(payload, typed);
    setEmail(e);
    setDisplayName(displayNameFromPayload(payload) || e);
    setPhase({ kind: 'signed-in' });
    setPassword('');
  };

  /** A sign-in refused because a session already exists (for example the
   *  session check at mount failed on the network but Amplify kept the
   *  tokens): adopt that session (F-13). False when there is none to adopt. */
  const resumeExistingSession = async (): Promise<boolean> => {
    try {
      await enter();
      return true;
    } catch {
      return false;
    }
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const s = await fetchAuthSession();
        const payload = s.tokens?.idToken?.payload as Record<string, unknown> | undefined;
        // A live session never lands on the sign-in form, also when its ID
        // token has no email claim: Amplify refuses every sign-in while it
        // holds one, and the form has no way to sign out (F-11).
        if (payload) {
          const idEmail = await sessionEmail(payload);
          if (!cancelled) {
            setEmail(idEmail);
            setDisplayName(displayNameFromPayload(payload) || idEmail);
            setPhase({ kind: 'signed-in' });
          }
          return;
        }
      } catch {
        // fall through
      }
      if (!cancelled) setPhase({ kind: 'sign-in' });
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (phase.kind !== 'new-password') return;
    expired.current = false;
    const timer = setTimeout(() => {
      expired.current = true;
      if (!confirming.current) expireNewPassword();
    }, NEW_PASSWORD_SESSION_MS);
    return () => clearTimeout(timer);
  }, [phase.kind]);

  const onSignOut = async () => {
    try {
      await amplifySignOut();
    } catch {
      // ignore
    }
    setEmail('');
    setDisplayName('');
    setPassword('');
    setCode('');
    setError(undefined);
    setPhase({ kind: 'sign-in' });
  };

  /** A sign-in answer dropped because the user moved on (F-17) may still have
   *  signed in: Amplify stores the tokens before it answers, so sign that
   *  session out rather than leave it behind the user's form (F-11). */
  const dropSignedIn = async (isSignedIn: boolean) => {
    if (!isSignedIn) return;
    try {
      await amplifySignOut();
    } catch {
      // ignore
    }
  };

  const handleSignIn = async () => {
    setSubmitting(true);
    setError(undefined);
    try {
      const r = await signIn({ username: email, password });
      if (!isOn('sign-in')) {
        await dropSignedIn(r.isSignedIn);
        return;
      }
      if (r.isSignedIn) {
        await enter(email);
        return;
      }
      const next = r.nextStep.signInStep;
      if (next === 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED') {
        setPhase({ kind: 'new-password', username: email });
        setPassword('');
        return;
      }
      setError(`Unsupported sign-in challenge: ${next}`);
    } catch (err) {
      if (!isOn('sign-in')) return;
      if (isAlreadySignedIn(err) && (await resumeExistingSession())) return;
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  /**
   * First-factor WebAuthn sign-in. Cognito returns an `allowCredentials`
   * list containing every WebAuthn credential the user has registered
   * (platform passkey, hardware security key like a YubiKey, etc.); the
   * browser then drives the picker (`navigator.credentials.get`) and
   * lets the user choose which authenticator to use.
   *
   * Note on Chrome/Mac: when a platform passkey is registered the system
   * sheet may show Touch ID by default — click "Other devices" / "Use a
   * different passkey" to pick a USB security key.
   */
  const handlePasskeySignIn = async () => {
    setSubmitting(true);
    setError(undefined);
    try {
      const r = await signIn({
        username: email,
        options: { authFlowType: 'USER_AUTH', preferredChallenge: 'WEB_AUTHN' },
      });
      if (!isOn('sign-in')) {
        await dropSignedIn(r.isSignedIn);
        return;
      }
      if (r.isSignedIn) {
        await enter(email);
        return;
      }
      setError(`Unexpected sign-in step: ${r.nextStep.signInStep}`);
    } catch (err) {
      if (!isOn('sign-in')) return;
      if (isAlreadySignedIn(err) && (await resumeExistingSession())) return;
      setError(isPasskeyCancel(err) ? 'Passkey / security key sign-in cancelled.' : ((err as Error).message ?? ''));
    } finally {
      setSubmitting(false);
    }
  };

  const handleNewPassword = async () => {
    if (phase.kind !== 'new-password') return;
    confirming.current = true;
    setSubmitting(true);
    setError(undefined);
    try {
      const r = await confirmSignIn({ challengeResponse: password });
      if (!isOn('new-password')) return;
      if (r.isSignedIn) {
        // The account the challenge is for, not what the Email field holds now.
        await enter(phase.username);
        return;
      }
      // The challenge cannot go on from here: back to sign-in, not a dead end (F-16).
      setError(`Unexpected sign-in step after new password: ${r.nextStep.signInStep}`);
      setPassword('');
      setPhase({ kind: 'sign-in' });
    } catch (err) {
      if (!isOn('new-password')) return;
      if (expired.current) expireNewPassword();
      else setError((err as Error).message);
    } finally {
      confirming.current = false;
      setSubmitting(false);
    }
  };

  const handleForgotStart = async () => {
    setSubmitting(true);
    setError(undefined);
    try {
      await resetPassword({ username: email });
      if (!isOn('forgot-start')) return;
      setPhase({ kind: 'forgot-confirm', username: email });
      // The "New password" field shares `password` with sign-in: start it empty.
      setPassword('');
    } catch (err) {
      if (isOn('forgot-start')) setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleForgotConfirm = async () => {
    if (phase.kind !== 'forgot-confirm') return;
    setSubmitting(true);
    setError(undefined);
    try {
      await confirmResetPassword({
        username: phase.username,
        confirmationCode: code,
        newPassword: password,
      });
      // The reset happened even if the user has gone back to sign-in: say so there.
      if (!isOn('forgot-confirm', 'sign-in')) return;
      setPhase({ kind: 'sign-in' });
      setError(PASSWORD_RESET_NOTICE);
      setCode('');
      setPassword('');
    } catch (err) {
      if (isOn('forgot-confirm')) setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  if (phase.kind === 'loading') {
    return (
      <Box textAlign="center" padding="xxxl">
        <SpaceBetween size="m">
          <Spinner size="big" />
          <Box>Checking session…</Box>
        </SpaceBetween>
      </Box>
    );
  }

  if (phase.kind === 'signed-in') {
    return <>{children({ email, displayName: displayName || email, signOut: () => void onSignOut() })}</>;
  }

  // All sign-in / reset variants share the same centered Cloudscape card.
  return (
    <Box padding="xxl">
      <div style={{ maxWidth: 480, margin: '40px auto' }}>
        <Container
          header={
            <Header
              variant="h1"
              description="Real-time per-IAM-principal × per-model Bedrock spend metering and budget enforcement."
            >
              Bedrock Budget Guard
            </Header>
          }
        >
          {error && (
            <Box margin={{ bottom: 'm' }}>
              <Alert
                type={error === PASSWORD_RESET_NOTICE ? 'success' : 'error'}
                dismissible
                onDismiss={() => setError(undefined)}
              >
                {error}
              </Alert>
            </Box>
          )}

          {phase.kind === 'sign-in' && (
            <Form
              actions={
                <SpaceBetween size="xs" direction="horizontal">
                  <Button
                    variant="link"
                    onClick={() => {
                      setPhase({ kind: 'forgot-start' });
                      setError(undefined);
                    }}
                  >
                    Forgot password?
                  </Button>
                  <Button
                    variant="primary"
                    onClick={() => void handleSignIn()}
                    loading={submitting}
                    disabled={!email || !password}
                  >
                    Sign in
                  </Button>
                </SpaceBetween>
              }
            >
              <SpaceBetween size="m">
                <FormField label="Email">
                  <Input
                    value={email}
                    onChange={(e: NonCancelableCustomEvent<{ value: string }>) => setEmail(e.detail.value)}
                    placeholder="admin@example.com"
                    autoFocus
                  />
                </FormField>
                <FormField label="Password">
                  <Input
                    type="password"
                    value={password}
                    onChange={(e: NonCancelableCustomEvent<{ value: string }>) => setPassword(e.detail.value)}
                  />
                </FormField>
                {webAuthnEnabled && (
                  <Box textAlign="center">
                    <Button
                      variant="normal"
                      iconName="key"
                      onClick={() => void handlePasskeySignIn()}
                      disabled={!email || submitting}
                    >
                      Sign in with passkey or security key
                    </Button>
                    <Box variant="small" color="text-status-inactive" margin={{ top: 'xs' }}>
                      The browser will pick the authenticator. To use a hardware key (e.g. YubiKey)
                      when a passkey is also registered, click "Use a different passkey" or
                      "Other devices" in the system prompt.
                    </Box>
                  </Box>
                )}
              </SpaceBetween>
            </Form>
          )}

          {phase.kind === 'new-password' && (
            <Form
              actions={
                <SpaceBetween size="xs" direction="horizontal">
                  <Button
                    variant="link"
                    onClick={() => {
                      setPhase({ kind: 'sign-in' });
                      setPassword('');
                      setError(undefined);
                    }}
                    disabled={submitting}
                  >
                    Back to sign-in
                  </Button>
                  <Button
                    variant="primary"
                    onClick={() => void handleNewPassword()}
                    loading={submitting}
                    disabled={password.length < 12}
                  >
                    Set password & sign in
                  </Button>
                </SpaceBetween>
              }
            >
              <SpaceBetween size="m">
                <Alert type="info">
                  This is your first sign-in. Choose a permanent password of at least 12 characters with
                  upper, lower, digit and symbol.
                </Alert>
                <FormField label="New password">
                  <Input
                    type="password"
                    value={password}
                    onChange={(e: NonCancelableCustomEvent<{ value: string }>) => setPassword(e.detail.value)}
                    autoFocus
                  />
                </FormField>
              </SpaceBetween>
            </Form>
          )}

          {phase.kind === 'forgot-start' && (
            <Form
              actions={
                <SpaceBetween size="xs" direction="horizontal">
                  <Button
                    variant="link"
                    onClick={() => {
                      setPhase({ kind: 'sign-in' });
                      setError(undefined);
                    }}
                  >
                    Back to sign-in
                  </Button>
                  <Button
                    variant="primary"
                    onClick={() => void handleForgotStart()}
                    loading={submitting}
                    disabled={!email}
                  >
                    Send reset code
                  </Button>
                </SpaceBetween>
              }
            >
              <SpaceBetween size="m">
                <FormField label="Email">
                  <Input
                    value={email}
                    onChange={(e: NonCancelableCustomEvent<{ value: string }>) => setEmail(e.detail.value)}
                    placeholder="you@example.com"
                    autoFocus
                  />
                </FormField>
              </SpaceBetween>
            </Form>
          )}

          {phase.kind === 'forgot-confirm' && (
            <Form
              actions={
                <SpaceBetween size="xs" direction="horizontal">
                  <Button
                    variant="link"
                    onClick={() => {
                      setPhase({ kind: 'sign-in' });
                      setPassword('');
                      setCode('');
                      setError(undefined);
                    }}
                  >
                    Cancel
                  </Button>
                  <Button
                    variant="primary"
                    onClick={() => void handleForgotConfirm()}
                    loading={submitting}
                    disabled={!code || password.length < 12}
                  >
                    Reset password
                  </Button>
                </SpaceBetween>
              }
            >
              <SpaceBetween size="m">
                <Alert type="info">A reset code was emailed to {phase.username}.</Alert>
                <FormField label="Reset code">
                  <Input value={code} onChange={(e: NonCancelableCustomEvent<{ value: string }>) => setCode(e.detail.value)} autoFocus />
                </FormField>
                <FormField label="New password">
                  <Input
                    type="password"
                    value={password}
                    onChange={(e: NonCancelableCustomEvent<{ value: string }>) => setPassword(e.detail.value)}
                  />
                </FormField>
              </SpaceBetween>
            </Form>
          )}

          {phase.kind === 'signed-out' && (
            <Box>
              You're signed out.{' '}
              <Link onFollow={() => setPhase({ kind: 'sign-in' })}>Sign back in</Link>.
            </Box>
          )}
        </Container>
      </div>
    </Box>
  );
};
