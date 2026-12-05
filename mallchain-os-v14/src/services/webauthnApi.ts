/**
 * Passkey (WebAuthn) client — real platform authenticator enrollment and
 * sign-in.
 *
 * What crosses the wire and what never does:
 *   - The backend stores a credential id, the *public* key and a use counter.
 *   - The biometric template — fingerprint, face — lives in the device's secure
 *     element (Secure Enclave, TPM, Android Keystore) and is never read by
 *     this code, never sent to the server and never stored anywhere.
 *   - The user's biometric check happens locally as part of the WebAuthn
 *     ceremony; to the server it is an assertion signed by the private key
 *     that also never leaves the device.
 *
 * Enrollment is authenticated (it adds a way into the account). Sign-in is
 * public but uses a discoverable credential, so nobody types an email first
 * and the endpoint cannot reveal which addresses have accounts.
 */
import {
  startRegistration,
  startAuthentication,
  browserSupportsWebAuthn,
} from '@simplewebauthn/browser';
import { api } from './api';
import { type ApiResult } from './api';
import { config } from './config';

export interface PasskeySummary {
  id: string;
  label: string | null;
  deviceType: string | null;
  backedUp: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

interface Envelope<T> { ok: boolean; data?: T; error?: string; code?: string; }

async function unwrap<T>(promise: Promise<ApiResult<Envelope<T>>>): Promise<ApiResult<T>> {
  const result = await promise;
  if (!result.ok) return { ok: false, error: result.error, code: result.code };
  if (result.data && result.data.ok === false) {
    return { ok: false, error: result.data.error || 'Request failed' };
  }
  return { ok: true, data: result.data?.data as T };
}

/** True when this browser exposes the WebAuthn API at all. */
export function passkeysSupported(): boolean {
  try {
    return Boolean(browserSupportsWebAuthn());
  } catch {
    return false;
  }
}

/**
 * Best-effort human name for a new credential. The authenticator does not tell
 * us what it is, so this is a guess from the platform — the person can rename
 * later by removing and re-adding, and the backend caps the label at 60 chars.
 */
function defaultLabel(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'Apple device';
  if (/Android/i.test(ua)) return 'Android device';
  if (/Macintosh/i.test(ua)) return 'This Mac';
  if (/Windows/i.test(ua)) return 'This PC';
  return 'This device';
}

const webauthnApi = {
  async listPasskeys(): Promise<ApiResult<PasskeySummary[]>> {
    return unwrap(api.get('/api/webauthn/credentials'));
  },

  /**
   * Enroll the device the caller is browsing on. Runs the browser ceremony and
   * only records the credential once the server has verified the attestation.
   */
  async registerPasskey(label?: string): Promise<ApiResult<PasskeySummary>> {
    const options = await unwrap<Parameters<typeof startRegistration>[0]['optionsJSON']>(
      api.post('/api/webauthn/register/options', {}),
    );
    if (!options.ok || !options.data) {
      return { ok: false, error: options.error || 'Could not start passkey setup' };
    }

    let response;
    try {
      response = await startRegistration({ optionsJSON: options.data });
    } catch (error) {
      // The browser throws a DOMException with a `name` for the common
      // cancellations; translate that into something a person can act on.
      const name = (error as { name?: string })?.name || '';
      if (name === 'NotAllowedError') return { ok: false, error: 'Passkey setup was cancelled or timed out.' };
      if (name === 'InvalidStateError') return { ok: false, error: 'This device already has a passkey for your account.' };
      return { ok: false, error: 'Your device could not create a passkey.' };
    }

    return unwrap(api.post('/api/webauthn/register/verify', {
      response,
      label: label?.trim() || defaultLabel(),
    }));
  },

  async deletePasskey(id: string): Promise<ApiResult<{ removed: string }>> {
    return unwrap(api.delete(`/api/webauthn/credentials/${encodeURIComponent(id)}`));
  },
};

export type PasskeySignInResult =
  | { ok: true; expiresAt: number; user: Record<string, unknown> }
  | { ok: false; message: string };

/**
 * Sign in with a passkey.
 *
 * Uses a raw fetch rather than the shared `api` wrapper on purpose: the wrapper
 * treats any 401 as "session expired" and clears state / redirects, but a 401
 * here just means the passkey was not recognised — we are already on the sign-in
 * screen and must not be bounced by it. The session cookie the success response
 * sets is the same httpOnly cookie a password login sets.
 */
export async function signInWithPasskey(): Promise<PasskeySignInResult> {
  if (!passkeysSupported()) return { ok: false, message: 'This browser does not support passkeys.' };

  type AuthOptions = Parameters<typeof startAuthentication>[0]['optionsJSON'];
  const base = `${config.apiBaseUrl}/api`;
  let optionsBody: { ok?: boolean; data?: AuthOptions; error?: string };
  try {
    const res = await fetch(`${base}/webauthn/login/options`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      credentials: 'include',
    });
    optionsBody = await res.json();
    if (!res.ok || optionsBody?.ok === false || !optionsBody?.data) {
      return { ok: false, message: optionsBody?.error || 'Passkey sign-in is unavailable right now.' };
    }
  } catch {
    return { ok: false, message: 'Network error. Please try again.' };
  }

  const optionsJSON = optionsBody.data;
  const challenge = optionsJSON.challenge;

  let response;
  try {
    response = await startAuthentication({ optionsJSON });
  } catch (error) {
    const name = (error as { name?: string })?.name || '';
    if (name === 'NotAllowedError') return { ok: false, message: 'Passkey sign-in was cancelled or timed out.' };
    return { ok: false, message: 'That passkey could not be used on this device.' };
  }

  try {
    const res = await fetch(`${base}/webauthn/login/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ response, challenge }),
      credentials: 'include',
    });
    const body = await res.json();
    if (!res.ok || body?.ok === false || !body?.data) {
      return { ok: false, message: body?.error || 'That passkey could not be verified.' };
    }
    return { ok: true, expiresAt: body.data.expiresAt, user: body.data.user };
  } catch {
    return { ok: false, message: 'Network error. Please try again.' };
  }
}

export { webauthnApi };
