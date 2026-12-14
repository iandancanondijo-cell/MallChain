import { useCallback } from 'react';
import { toast } from '../../components/ui';
import { store } from '../../store/store';
import { invalidateTxGate } from '../../services/txGate';

export type KycVerdict = 'approved' | 'pending' | 'review' | 'rejected' | 'not_submitted' | 'draft' | 'unknown';
export type WalletGateState = 'checking' | 'allowed' | 'signed_out' | 'kyc_required' | 'kyc_pending' | 'kyc_rejected' | 'kyc_unreachable';

export interface WalletGate {
  state: WalletGateState;
  allowed: boolean;
  blocked: boolean;
  message: string;
  action: { label: string; href: string } | null;
  restoreOnly: boolean;
  restoreAddress: string | null;
}

const ALLOWED: WalletGate = {
  state: 'allowed', allowed: true, blocked: false, message: '', action: null, restoreOnly: false, restoreAddress: null,
};

const SIGNED_OUT: WalletGate = {
  state: 'signed_out', allowed: false, blocked: true,
  message: 'Sign in to connect a wallet.', action: { label: 'Sign in', href: '#/auth?mode=login' },
  restoreOnly: false, restoreAddress: null,
};

export function decideWalletGate(input: { signedIn: boolean; verdict?: KycVerdict; kycLevel?: number; accountWallet?: string | null }): WalletGate {
  return input.signedIn ? ALLOWED : SIGNED_OUT;
}

export function canAttachAddress(gate: WalletGate, _address: string | null | undefined): boolean {
  return gate.allowed;
}

export function linkAttemptGuard(gate: WalletGate, _address: string | null | undefined): string | null {
  return gate.allowed ? null : gate.message;
}

/**
 * The wallet-attach door is deliberately open (see decideWalletGate), so this
 * stub has no cache of its own to drop — but every call site reaches it for the
 * same reason: the account's verification verdict may have just changed. The
 * transaction gate does cache, and its own consumers should not have to remember
 * to invalidate a second thing, so the cascade lives here.
 */
export function invalidateWalletGate(): void {
  invalidateTxGate();
}

export function reportLinkFailure(reason?: string): string | null {
  if (!reason || reason === 'pin_cancelled') return null;
  if (reason === 'kyc_verification_required') {
    toast('Verify both the current wallet owner and this account before linking this wallet to another account.', false);
  } else {
    toast(reason, false);
  }
  return reason;
}

export function useWalletGate(): { gate: WalletGate; refresh: () => void } {
  const refresh = useCallback(() => {}, []);
  return { gate: store.state.user.authed ? ALLOWED : SIGNED_OUT, refresh };
}
