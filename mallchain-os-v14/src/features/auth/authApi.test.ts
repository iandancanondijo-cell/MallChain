/**
 * Pins two halves of password sign-in: the second factor, and where a finished
 * sign-in lands. The account can enable 2FA in Settings, but the routed login
 * page (AuthPage) is the only sign-in form people actually reach — if authApi
 * dropped `requires2fa` or the otp field, every 2FA account would be
 * permanently locked out on a computer with no passkey. The landing matters
 * because a scanned payment QR points at a guarded route: whoever had to sign
 * in on the way there must arrive at the payment, not at a dashboard. These
 * tests cover the round trip without touching a real backend.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { authApi } from './authApi';
import { clearAllRateLimits } from '../../services/rateLimit';
import { rememberAppIntent, clearAppIntent } from '../../services/appLinks';
import { store } from '../../store/store';

// signUp retries the signup-code email through the shared client; the outcome of
// that call is not what these landing tests are about.
vi.mock('../../services/api', () => ({
  api: { post: vi.fn().mockResolvedValue({ ok: true }), get: vi.fn() },
}));

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function sentBody(fetchMock: ReturnType<typeof vi.fn>, call = 0): Record<string, unknown> {
  return JSON.parse((fetchMock.mock.calls[call][1] as RequestInit).body as string);
}

describe('authApi.signIn — two-factor step', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    clearAllRateLimits();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports requires2fa instead of a failed password sign-in', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { requires2fa: true }));

    const result = await authApi.signIn({ email: 'twofactor@example.com', password: 'secret', remember: true });

    expect(result).toEqual({ ok: false, requires2fa: true });
    const body = sentBody(fetchMock);
    expect(body.email).toBe('twofactor@example.com');
    // The first request deliberately carries no code.
    expect(body.otp).toBeUndefined();
  });

  it('forwards the authenticator or backup code on the retry', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { requires2fa: true }));

    await authApi.signIn({
      email: 'twofactor@example.com',
      password: 'secret',
      remember: true,
      otp: '  abcd1234  ',
    });

    // Both code shapes travel the same field, and paste-whitespace is not sent.
    expect(sentBody(fetchMock).otp).toBe('abcd1234');
  });

  it('surfaces a rejected second factor as its own message', async () => {
    fetchMock.mockResolvedValue(jsonResponse(400, { error: 'invalid 2FA code' }));

    const result = await authApi.signIn({
      email: 'twofactor@example.com',
      password: 'secret',
      remember: true,
      otp: '000000',
    });

    expect(result.ok).toBe(false);
    expect(result.requires2fa).toBeUndefined();
    expect(result.message).toBe('invalid 2FA code');
    // No /me probe: a rejected login must not look half-successful.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('authApi — where a finished sign-in lands', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const ADDRESS = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
  // Named away from a key-shaped literal: an opaque scan code is what this is, and the
  // value only has to survive a round trip through the URL.
  const SCAN = 'scan-code-under-test';

  /** Answers both calls a successful password sign-in makes. */
  function stubAccount(user: Record<string, unknown>) {
    const expiresAt = Math.floor(Date.now() / 1000) + 1800;
    fetchMock.mockImplementation(async (url: unknown) => {
      const path = String(url);
      if (path.endsWith('/auth/login')) return jsonResponse(200, { user, expiresAt });
      if (path.endsWith('/auth/me')) return jsonResponse(200, { user, expiresAt });
      throw new Error(`unexpected fetch: ${path}`);
    });
  }

  beforeEach(() => {
    localStorage.clear();
    clearAppIntent();
    clearAllRateLimits();
    window.location.hash = '';
    store.state.user.id = '';
    store.state.user.role = 'user';
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    clearAppIntent();
  });

  it('takes a signed-out account to the dashboard', async () => {
    stubAccount({ id: 'u-1', email: 'buyer@example.com', role: 'user', kycLevel: 2 });

    const result = await authApi.signIn({ email: 'buyer@example.com', password: 'secret', remember: true });

    expect(result.ok).toBe(true);
    expect(window.location.hash).toBe('#/');
  });

  it('routes a panel account to the admin windows', async () => {
    stubAccount({ id: 'u-2', email: 'ops@example.com', role: 'admin', kycLevel: 2 });

    await authApi.signIn({ email: 'ops@example.com', password: 'secret', remember: true });

    expect(window.location.hash).toBe('#/admin');
  });

  it('finishes the journey a scanned QR started instead of the home page', async () => {
    // The bounce off /wallet/send is what put this person on the login form, so
    // dropping them on the dashboard would lose the payment they came for.
    rememberAppIntent(`/wallet/send?to=${ADDRESS}&amount=12.5&scan=${SCAN}`);
    stubAccount({ id: 'u-3', email: 'scanner@example.com', role: 'user', kycLevel: 2 });

    await authApi.signIn({ email: 'scanner@example.com', password: 'secret', remember: true });

    expect(window.location.hash).toBe(`#/wallet/send?to=${ADDRESS}&amount=12.5&scan=${SCAN}`);
  });

  it('still resumes the scanned destination for a panel account', async () => {
    // An admin signing in mid-payment owes the QR the same arrival; the panel is
    // one click away, the payment link is not re-scannable once spent.
    rememberAppIntent(`/wallet/send?to=${ADDRESS}&scan=${SCAN}`);
    stubAccount({ id: 'u-4', email: 'ops2@example.com', role: 'superadmin', kycLevel: 2 });

    await authApi.signIn({ email: 'ops2@example.com', password: 'secret', remember: true });

    expect(window.location.hash).toBe(`#/wallet/send?to=${ADDRESS}&scan=${SCAN}`);
  });

  it('survives the device wipe that a different account signing in causes', async () => {
    // completeSignIn() calls store.reset() here. If that ever clears session
    // storage, the person scanning a payment link would land on the dashboard.
    store.state.user.id = 'someone-else-on-this-device';
    rememberAppIntent(`/wallet/send?to=${ADDRESS}&scan=${SCAN}`);
    stubAccount({ id: 'u-5', email: 'second@example.com', role: 'user', kycLevel: 2 });

    await authApi.signIn({ email: 'second@example.com', password: 'secret', remember: true });

    expect(store.state.user.id).toBe('u-5');
    expect(window.location.hash).toBe(`#/wallet/send?to=${ADDRESS}&scan=${SCAN}`);
  });

  it('lands a new registration on the payment its scanned link arrived for', async () => {
    // Someone who is not yet an account holder reaches sign-up from the bounce
    // off the guarded send page; registration is the step that was in the way,
    // so it must hand the payment back rather than drop them on a dashboard
    // with no wallet connected.
    rememberAppIntent(`/wallet/send?to=${ADDRESS}&scan=${SCAN}`);
    fetchMock.mockImplementation(async (url: unknown) => {
      const path = String(url);
      if (path.endsWith('/auth/register')) {
        return jsonResponse(200, { user: { id: 'u-6', email: 'fresh@example.com', role: 'user', kycLevel: 1 }, expiresAt: Math.floor(Date.now() / 1000) + 1800 });
      }
      throw new Error(`unexpected fetch: ${path}`);
    });

    const result = await authApi.signUp({ email: 'fresh@example.com', password: 'secret', referral: 'MALL-AB12CD34' });

    expect(result.ok).toBe(true);
    expect(window.location.hash).toBe(`#/wallet/send?to=${ADDRESS}&scan=${SCAN}`);
  });
});
