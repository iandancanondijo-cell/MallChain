/**
 * The client half of "nothing is signed on an unverified identity".
 *
 * What these pin down is the two failure modes the module exists to avoid:
 * offering the cipher wall before saying the account cannot transact, and
 * treating "we could not read the verdict" as if it meant "not verified".
 * The server is the authority — see backend/src/middleware/requireKyc.js — so
 * nothing here re-derives a verdict from a status string; the read's `verdict`
 * is what decides (services/kycVerdict.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { kycApi } from './kycApi';
import { store } from '../store/store';
import {
  decideTxGate,
  describeKycRejection,
  gateFromKycRejection,
  invalidateTxGate,
  reportKycRejection,
  txGateBlockListeners,
} from './txGate';

vi.mock('./kycApi', () => ({ kycApi: { getStatus: vi.fn() } }));

const getStatus = vi.mocked(kycApi.getStatus);

function signedInAs(kycLevel: number) {
  store.state.user.authed = true;
  store.state.user.id = 'user-1';
  store.state.user.kycLevel = kycLevel;
}

beforeEach(() => {
  getStatus.mockReset();
  invalidateTxGate();
  store.reset();
  signedInAs(0);
});

describe('the transaction gate', () => {
  it('asks nobody to sign while signed out, and says which door to open', async () => {
    store.reset();
    const gate = await decideTxGate();
    expect(gate).toMatchObject({ state: 'signed_out', allowed: false, blocked: true });
    expect(gate.action?.href).toContain('/auth');
    expect(getStatus).not.toHaveBeenCalled();
  });

  it('settles a verified account without a read, the way the middleware does', async () => {
    signedInAs(2);
    const gate = await decideTxGate();
    expect(gate.allowed).toBe(true);
    expect(getStatus).not.toHaveBeenCalled();
  });

  it('refuses with the server verdict it was given, not one inferred here', async () => {
    getStatus.mockResolvedValue({ ok: true, data: { verdict: 'pending', status: 'submitted' } });
    const gate = await decideTxGate();
    expect(gate).toMatchObject({ state: 'kyc_pending', allowed: false, blocked: true });
    expect(gate.message).toMatch(/with a reviewer/);
    expect(gate.action?.href).toBe('#/kyc');
  });

  it('reuses one read for a double tap instead of racing the API', async () => {
    getStatus.mockResolvedValue({ ok: true, data: { verdict: 'not_submitted' } });
    const [a, b] = await Promise.all([decideTxGate(), decideTxGate()]);
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(a.state).toBe(b.state);
  });

  it('calls an unreadable verdict unreachable, offers a retry, and never caches it', async () => {
    getStatus.mockResolvedValue({ ok: false, code: 503, error: 'kyc_check_unavailable' });
    const gate = await decideTxGate();
    expect(gate).toMatchObject({ state: 'kyc_unreachable', blocked: true });
    // The notice component reads href === '' as "call onRetry".
    expect(gate.action).toEqual({ label: 'Retry', href: '' });
    expect(gate.message).not.toMatch(/verify your identity/i);

    getStatus.mockResolvedValue({ ok: true, data: { verdict: 'verified' } });
    expect((await decideTxGate()).allowed).toBe(true);
    expect(getStatus).toHaveBeenCalledTimes(2);
  });

  it('refreshes past a cached refusal when asked to', async () => {
    getStatus.mockResolvedValue({ ok: true, data: { verdict: 'not_submitted' } });
    expect((await decideTxGate()).allowed).toBe(false);
    getStatus.mockResolvedValue({ ok: true, data: { verdict: 'verified' } });
    expect((await decideTxGate()).allowed).toBe(false, 'the TTL cache must hold');
    expect((await decideTxGate(true)).allowed).toBe(true);
  });
});

describe('a refusal that arrives mid-flow', () => {
  it('renders the server sentence and tells every mounted notice', () => {
    getStatus.mockResolvedValue({ ok: true, data: { verdict: 'verified' } });
    const seen: string[] = [];
    const listen = (gate: { message: string }) => seen.push(gate.message);
    txGateBlockListeners.add(listen);
    try {
      const gate = reportKycRejection({
        verdict: 'rejected',
        message: 'The last identity verification was rejected. Re-submit your documents to transact.',
      });
      expect(gate).toMatchObject({ state: 'kyc_rejected', blocked: true });
      expect(seen).toEqual([gate.message]);
    } finally {
      txGateBlockListeners.delete(listen);
    }
    // The cached "verified" is gone, so the next tap re-reads rather than
    // offering the wall on a verdict the server just contradicted.
    getStatus.mockResolvedValue({ ok: true, data: { verdict: 'rejected' } });
    return expect(decideTxGate().then((g) => g.state)).resolves.toBe('kyc_rejected');
  });

  it('does not let an incomplete refusal body read as approval', () => {
    expect(gateFromKycRejection({ verdict: 'verified' }).blocked).toBe(true);
    expect(gateFromKycRejection(null).state).toBe('kyc_unreachable');
  });

  it('turns the machine code on a plain ApiResult into that sentence', () => {
    const translated = describeKycRejection({
      ok: false,
      code: 403,
      error: 'kyc_verification_required',
      kyc: { verdict: 'not_submitted' },
    });
    expect(translated.error).toMatch(/Verify your identity before transacting/);
    expect(describeKycRejection({ ok: false, code: 400, error: 'bad amount' }).error).toBe('bad amount');
  });
});
