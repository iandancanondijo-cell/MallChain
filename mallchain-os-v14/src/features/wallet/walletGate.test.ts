import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { toast } from '../../components/ui';
import { store } from '../../store/store';
import {
  canAttachAddress,
  decideWalletGate,
  linkAttemptGuard,
  reportLinkFailure,
  useWalletGate,
} from './walletGate';

vi.mock('../../components/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../components/ui')>();
  return { ...actual, toast: vi.fn() };
});

describe('optional wallet verification', () => {
  it('requires sign-in but never requires KYC to attach a wallet', () => {
    for (const verdict of ['not_submitted', 'draft', 'pending', 'review', 'rejected', 'unknown', 'approved'] as const) {
      const gate = decideWalletGate({ signedIn: true, verdict, kycLevel: 1, accountWallet: 'mall1existing' });
      expect(gate).toMatchObject({ allowed: true, blocked: false, restoreOnly: false });
      expect(canAttachAddress(gate, 'mall1another')).toBe(true);
      expect(linkAttemptGuard(gate, 'mall1another')).toBeNull();
    }
    expect(decideWalletGate({ signedIn: false }).state).toBe('signed_out');
  });

  it('does not make wallet access wait for a verification lookup', () => {
    store.state.user.authed = true;
    const { result } = renderHook(() => useWalletGate());
    expect(result.current.gate.allowed).toBe(true);
  });

  it('reports cancellation silently and other refusals honestly', () => {
    expect(reportLinkFailure('pin_cancelled')).toBeNull();
    expect(reportLinkFailure('kyc_verification_required')).toBe('kyc_verification_required');
    expect(vi.mocked(toast).mock.calls.at(-1)?.[0]).toMatch(/both the current wallet owner/i);
  });
});
