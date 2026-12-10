/**
 * Passkey client contract.
 *
 * These tests defend the parts that are easy to get subtly wrong:
 *  - every server answer is unwrapped from the {ok, data} envelope exactly once,
 *    so a payload is never read as an envelope;
 *  - a cancelled browser prompt is reported as "cancelled", not an empty error;
 *  - sign-in uses a raw fetch (so a 401 does not trip the global session-expiry
 *    redirect) and reports the server's own message on refusal.
 *
 * What is intentionally NOT asserted: any biometric data. The client never has
 * access to a template, so there is nothing here to check for one.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const get = vi.hoisted(() => vi.fn());
const post = vi.hoisted(() => vi.fn());
const del = vi.hoisted(() => vi.fn());
const startRegistration = vi.hoisted(() => vi.fn());
const startAuthentication = vi.hoisted(() => vi.fn());
const browserSupportsWebAuthn = vi.hoisted(() => vi.fn());

vi.mock('./api', () => ({ api: { get, post, delete: del } }));
vi.mock('@simplewebauthn/browser', () => ({
  startRegistration,
  startAuthentication,
  browserSupportsWebAuthn,
}));

import {
  webauthnApi,
  signInWithPasskey,
  passkeysSupported,
} from './webauthnApi';

const SUMMARY = {
  id: 'cred-1',
  label: 'This device',
  deviceType: 'singleDevice',
  backedUp: false,
  createdAt: '2026-11-30T00:00:00.000Z',
  lastUsedAt: null,
};

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  del.mockReset();
  startRegistration.mockReset();
  startAuthentication.mockReset();
  browserSupportsWebAuthn.mockReset();
  browserSupportsWebAuthn.mockReturnValue(true);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('passkeysSupported', () => {
  it('reflects the browser capability instead of guessing', () => {
    browserSupportsWebAuthn.mockReturnValue(false);
    expect(passkeysSupported()).toBe(false);
    browserSupportsWebAuthn.mockReturnValue(true);
    expect(passkeysSupported()).toBe(true);
  });

  it('treats a throwing capability probe as unsupported', () => {
    browserSupportsWebAuthn.mockImplementation(() => { throw new Error('boom'); });
    expect(passkeysSupported()).toBe(false);
  });
});

describe('webauthnApi.listPasskeys', () => {
  it('unwraps the envelope once', async () => {
    get.mockResolvedValue({ ok: true, data: { ok: true, data: [SUMMARY] } });
    const res = await webauthnApi.listPasskeys();
    expect(get).toHaveBeenCalledWith('/api/webauthn/credentials');
    expect(res).toEqual({ ok: true, data: [SUMMARY] });
  });

  it('surfaces a server-side failure without throwing', async () => {
    get.mockResolvedValue({ ok: true, data: { ok: false, error: 'Passkeys could not be read right now.' } });
    const res = await webauthnApi.listPasskeys();
    expect(res.ok).toBe(false);
    expect(res.error).toBe('Passkeys could not be read right now.');
  });
});

describe('webauthnApi.registerPasskey', () => {
  it('runs the ceremony then records the credential', async () => {
    post.mockResolvedValueOnce({ ok: true, data: { ok: true, data: { challenge: 'c1', rp: { id: 'localhost' } } } });
    startRegistration.mockResolvedValue({ id: 'cred-1', rawId: 'cred-1', response: {}, type: 'public-key' });
    post.mockResolvedValueOnce({ ok: true, data: { ok: true, data: SUMMARY } });

    const res = await webauthnApi.registerPasskey('  Work laptop  ');

    expect(startRegistration).toHaveBeenCalledWith({ optionsJSON: { challenge: 'c1', rp: { id: 'localhost' } } });
    expect(post).toHaveBeenNthCalledWith(2, '/api/webauthn/register/verify', {
      response: { id: 'cred-1', rawId: 'cred-1', response: {}, type: 'public-key' },
      label: 'Work laptop',
    });
    expect(res).toEqual({ ok: true, data: SUMMARY });
  });

  it('reports a cancelled prompt without calling verify', async () => {
    post.mockResolvedValueOnce({ ok: true, data: { ok: true, data: { challenge: 'c1' } } });
    const cancelled = new Error('cancelled');
    cancelled.name = 'NotAllowedError';
    startRegistration.mockRejectedValue(cancelled);

    const res = await webauthnApi.registerPasskey();
    expect(res).toEqual({ ok: false, error: 'Passkey setup was cancelled or timed out.' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('does not start the ceremony when the server will not issue options', async () => {
    post.mockResolvedValueOnce({ ok: false, error: 'Passkey enrollment is temporarily unavailable.' });
    const res = await webauthnApi.registerPasskey();
    expect(res.ok).toBe(false);
    expect(startRegistration).not.toHaveBeenCalled();
  });
});

describe('signInWithPasskey', () => {
  it('signs in through raw fetch and returns the session hint', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, data: { challenge: 'auth-c1', rpId: 'localhost' } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, data: { expiresAt: 1234, user: { id: 'u1' } } }),
      });
    vi.stubGlobal('fetch', fetchMock);
    startAuthentication.mockResolvedValue({ id: 'cred-1', response: {} });

    const res = await signInWithPasskey();

    expect(res).toEqual({ ok: true, expiresAt: 1234, user: { id: 'u1' } });
    expect(startAuthentication).toHaveBeenCalledWith({ optionsJSON: { challenge: 'auth-c1', rpId: 'localhost' } });
    // The verify request carries both the signed response and its challenge.
    const verifyInit = fetchMock.mock.calls[1][1];
    expect(JSON.parse(verifyInit.body)).toEqual({ response: { id: 'cred-1', response: {} }, challenge: 'auth-c1' });
  });

  it('returns the server message when the passkey is not recognised (no redirect)', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, data: { challenge: 'auth-c1' } }),
      })
      .mockResolvedValueOnce({
        ok: false,
        json: async () => ({ ok: false, error: 'That passkey is not recognised for any account.', code: 'passkey_not_recognised' }),
      });
    vi.stubGlobal('fetch', fetchMock);
    startAuthentication.mockResolvedValue({ id: 'cred-x', response: {} });

    const res = await signInWithPasskey();
    expect(res).toEqual({ ok: false, message: 'That passkey is not recognised for any account.' });
  });

  it('refuses early on a browser without WebAuthn', async () => {
    browserSupportsWebAuthn.mockReturnValue(false);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const res = await signInWithPasskey();
    expect(res).toEqual({ ok: false, message: 'This browser does not support passkeys.' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
