/**
 * Pins the second-factor half of password sign-in. The account can enable 2FA
 * in Settings, but the routed login page (AuthPage) is the only sign-in form
 * people actually reach — if authApi dropped `requires2fa` or the otp field,
 * every 2FA account would be permanently locked out on a computer with no
 * passkey. These tests cover the round trip without touching a real backend.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { authApi } from './authApi';
import { clearAllRateLimits } from '../../services/rateLimit';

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
