/**
 * Integration test for 401 authentication flow
 *
 * This test demonstrates the complete flow:
 * 1. User makes an authenticated request (httpOnly session cookie, invisible
 *    to this code — represented here by authService's local session marker)
 * 2. Backend returns 401 (session expired/invalid)
 * 3. Frontend clears the local session marker
 * 4. Frontend redirects to login page
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mock modules
vi.mock('./config', () => ({
  config: {
    apiBaseUrl: 'http://localhost:4000',
    network: 'testnet',
    sessionTtlMin: 120,
  },
  sim: {
    enabled: false,
  },
}));

vi.mock('../store/store', () => ({
  OS_KEY: 'mallchain_os_v1_v14',
  store: {
    state: {
      user: { authed: true },
      balances: {},
      txs: [],
      activity: [],
      mines: { campaigns: [] },
      validators: { rewardsLeaderboard: { validators: [] } },
      explorer: { blocks: [] },
    },
    applyTx: vi.fn(),
    // authService.logout() (called by handle401Error) ends the session —
    // store.resetSession() drops account state but keeps the device wallet.
    reset: vi.fn(),
    resetSession: vi.fn(),
  },
}));

import { api } from './api';
import { authService } from './auth';

describe('401 Authentication Flow Integration Test', () => {
  let originalFetch: typeof global.fetch;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    originalFetch = global.fetch;
    mockFetch = vi.fn();
    global.fetch = mockFetch;

    localStorage.clear();

    delete (window as any).location;
    (window as any).location = { href: '', hash: '' };

    // CSRF token fetching goes through authService — stub it so mutating
    // requests in this file don't consume mockFetch's queued responses.
    vi.spyOn(authService, 'getCsrfToken').mockResolvedValue('test-csrf-token');
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('should complete full 401 flow: detect -> clear session -> redirect', async () => {
    // SETUP: User has a (soon to be rejected) session
    authService.setSession(Math.floor(Date.now() / 1000) + 3600);
    expect(authService.isAuthenticated()).toBe(true);

    // SCENARIO: User tries to access protected resource
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ error: 'Invalid or expired token' }),
    });

    // ACTION: Make authenticated request
    const result = await api.get('/api/wallets/mall1abc123/balances');

    // VERIFICATION 1: Request carried credentials, not an Authorization header
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/wallets'),
      expect.objectContaining({
        credentials: 'include',
        headers: expect.not.objectContaining({ Authorization: expect.any(String) }),
      })
    );

    // VERIFICATION 2: Session marker was cleared
    expect(authService.isAuthenticated()).toBe(false);

    // VERIFICATION 3: User was redirected to login
    // handle401Error() delays the redirect by 1s (to let the toast show),
    // so wait for it rather than asserting immediately.
    await new Promise(resolve => setTimeout(resolve, 1100));
    expect(window.location.hash).toBe('#/landing');

    // VERIFICATION 4: Error response was returned
    expect(result).toEqual({
      ok: false,
      code: 401,
      error: 'Session expired. Please log in again.',
    });
  });

  // Session policy (2026-11), end to end: requireAuth answers
  // {error:'session_expired', cooldownMinutes} at the same moment it writes the
  // account's 15-minute Redis lockout
  // (backend/src/middleware/sessionCooldown.js). api.ts has to carry that body
  // through to handle401Error, because it — not the local clock — is the only
  // thing allowed to arm the client countdown.
  it('mirrors the cooldown when the 401 body says session_expired', async () => {
    localStorage.clear();
    authService.setSession(Math.floor(Date.now() / 1000) + 3600);

    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ error: 'session_expired', cooldownMinutes: 15 }),
    });

    await api.get('/api/notifications');

    const until = authService.getCooldownUntil();
    expect(until).not.toBeNull();
    expect(((until as number) - Date.now()) / 60_000).toBeGreaterThan(14);

    // …and lands on the sign-in page, where CooldownCard counts it down.
    // (window.location is a plain stub in this file, so it holds the assigned
    // value verbatim — a real browser would render this as '#/auth'.)
    await new Promise(resolve => setTimeout(resolve, 1100));
    expect(window.location.hash).toBe('/auth');
  });

  // The machine-readable half of the same contract: requireAuth now answers
  // `{error:'session_expired', code:'session_expired'}` (and
  // handleExpiredToken adds cooldownMinutes). A client that read only the
  // message would stop mirroring the countdown the moment the prose moved; a
  // client that reads only the code stops mirroring it the moment the backend
  // it is talking to is an older build. Both fields describe one fact, so both
  // are honoured — and neither is guessed.
  it('mirrors the cooldown from the code even when the message is reworded', async () => {
    localStorage.clear();
    authService.setSession(Math.floor(Date.now() / 1000) + 3600);

    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({
        error: 'Your session ended after 30 minutes of inactivity',
        code: 'session_expired',
        cooldownMinutes: 15,
      }),
    });

    await api.get('/api/notifications');

    const until = authService.getCooldownUntil();
    expect(until).not.toBeNull();
    expect(((until as number) - Date.now()) / 60_000).toBeGreaterThan(14);
    await new Promise(resolve => setTimeout(resolve, 1100));
  });

  it('arms no countdown for another 401 code, whatever its message says', async () => {
    localStorage.clear();
    authService.setSession(Math.floor(Date.now() / 1000) + 3600);

    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ error: 'session_expired', code: 'token_revoked' }),
    });

    await api.get('/api/notifications');

    // The code wins here too: requireAuth revoked this token, and it started no
    // cooldown. Mirroring one from the prose would replace the login form with
    // a 15-minute countdown for a lockout the user is not under.
    expect(authService.getCooldownUntil()).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 1100));
  });

  it('does not lock the sign-in form out after a 401 that is not session_expired', async () => {
    localStorage.clear();
    authService.setSession(Math.floor(Date.now() / 1000) + 3600);

    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ error: 'Account is banned' }),
    });

    await api.get('/api/notifications');

    expect(authService.getCooldownUntil()).toBeNull();

    await new Promise(resolve => setTimeout(resolve, 1100));
  });

  // A 401 is not automatically "session expired". Domain handlers answer 401
  // to refuse the caller's proof while the session is healthy — a mistyped
  // email verification code being the reported case. Those must reach the
  // caller with the server's sentence and must NOT clear the session or
  // redirect, or the user is kicked to /auth mid-flow.
  it('does not end the session for a wrong email verification code', async () => {
    localStorage.clear();
    authService.setSession(Math.floor(Date.now() / 1000) + 3600);
    (window as any).location.hash = '#/settings';

    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({
        error: 'That code is not correct.',
        details: { code: 'invalid_code', attemptsRemaining: 4 },
      }),
    });

    const result = await api.post('/api/email-management/verify-current-email', {
      verificationCode: '000000',
    });

    expect(authService.isAuthenticated()).toBe(true);
    expect(result).toEqual({
      ok: false,
      code: 401,
      error: 'That code is not correct.',
      serverCode: 'invalid_code',
      details: { code: 'invalid_code', attemptsRemaining: 4 },
    });

    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(window.location.hash).toBe('#/settings');
  });

  it('does not end the session for a prose-only domain refusal', async () => {
    localStorage.clear();
    authService.setSession(Math.floor(Date.now() / 1000) + 3600);

    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ error: 'Current password is incorrect' }),
    });

    const result = await api.post('/api/settings/change-password', { currentPassword: 'x' });

    expect(authService.isAuthenticated()).toBe(true);
    expect(result.error).toBe('Current password is incorrect');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(authService.isAuthenticated()).toBe(true);
  });

  it('still ends the session for a genuine token failure', async () => {
    localStorage.clear();
    authService.setSession(Math.floor(Date.now() / 1000) + 3600);

    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ error: 'invalid token', code: 'invalid_token' }),
    });

    await api.get('/api/notifications');

    expect(authService.isAuthenticated()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(window.location.hash).toBe('#/landing');
  });

  it('should handle 401 in transaction flow', async () => {    // SETUP: User has a session but it's rejected by the time the request lands
    authService.setSession(Math.floor(Date.now() / 1000) + 3600);

    // SCENARIO: User submits transaction but the session is rejected between UI and backend
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ error: 'Token expired' }),
    });

    // ACTION: Submit transaction
    const tx = {
      type: 'transfer',
      amount: 100,
      asset: 'MALL',
      kind: 'debit' as const,
      note: 'Payment',
    };
    const result = await api.mutate(tx);

    // VERIFICATION: Session cleared and redirect happened
    expect(authService.isAuthenticated()).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 1100));
    expect(window.location.hash).toBe('#/landing');
    expect(result.ok).toBe(false);
    expect(result.code).toBe(401);
  }, 10000);

  it('should handle 401 on any HTTP method (GET, POST, etc.)', async () => {
    authService.setSession(Math.floor(Date.now() / 1000) + 3600);

    // Test POST request
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({}),
    });

    await api.post('/api/auth/logout', {});

    expect(authService.isAuthenticated()).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 1100));
    expect(window.location.hash).toBe('#/landing');

    // Reset for next test
    authService.setSession(Math.floor(Date.now() / 1000) + 3600);
    (window as any).location.hash = '';

    // Test GET request
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({}),
    });

    await api.get('/api/notifications');

    expect(authService.isAuthenticated()).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 1100));
    expect(window.location.hash).toBe('#/landing');
  }, 10000);

  it('should allow subsequent login after 401 redirect', async () => {
    // SCENARIO: Complete flow from 401 to re-login

    // Step 1: User gets 401
    authService.setSession(Math.floor(Date.now() / 1000) + 3600);
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({}),
    });
    await api.get('/api/data');

    expect(authService.isAuthenticated()).toBe(false);

    // Step 2: User logs in again (simulated) — the JWT itself would be set
    // as an httpOnly cookie by this same response; the JSON body only ever
    // carries the non-secret expiresAt hint.
    const newExpiresAt = Math.floor(Date.now() / 1000) + 7200;
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        expiresAt: newExpiresAt,
        user: { id: 'user123', username: 'testuser' },
      }),
    });

    const loginResult = await api.post('/api/auth/login', {
      username: 'testuser',
      password: 'password123',
    });

    expect(loginResult.ok).toBe(true);

    // Step 3: Record the new session marker (this would be done by the login component)
    authService.setSession((loginResult.data as any).expiresAt);
    expect(authService.isAuthenticated()).toBe(true);

    // Step 4: Make new authenticated request
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ balances: { MALL: 1000 } }),
    });

    const retryResult = await api.get('/api/balances');

    expect(retryResult.ok).toBe(true);
    expect(mockFetch).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ credentials: 'include' })
    );
  });

  it('should handle race condition: multiple concurrent requests all get 401', async () => {
    // SCENARIO: User has multiple tabs/components making requests, session expires
    authService.setSession(Math.floor(Date.now() / 1000) + 3600);

    // All requests return 401
    mockFetch.mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({}),
    });

    // Make concurrent requests (simulating multiple components)
    const results = await Promise.all([
      api.get('/api/balances'),
      api.get('/api/notifications'),
      api.get('/api/activity'),
    ]);

    // All should handle 401
    results.forEach((result) => {
      expect(result.ok).toBe(false);
      expect(result.code).toBe(401);
    });

    // Session should be cleared (only once, but multiple attempts are safe)
    expect(authService.isAuthenticated()).toBe(false);

    // Redirect happened
    await new Promise(resolve => setTimeout(resolve, 1100));
    expect(window.location.hash).toBe('#/landing');
  }, 10000);
});
