import type { WalletSecrets } from '../store/store';

/**
 * Native wallet credentials are loaded before the store module is evaluated.
 * This module intentionally has no runtime dependency on the store, so it can
 * be used by main.tsx without accidentally constructing a localStorage-backed
 * store first.
 */
export interface SecureWalletEnvelope {
  version: 1;
  address: string;
  accountId: string;
  secrets: WalletSecrets;
}

export interface SecureWalletBootstrap {
  mode: 'secure';
  envelope: SecureWalletEnvelope | null;
}

let staged: SecureWalletBootstrap | null = null;

export function stageSecureWalletBootstrap(value: SecureWalletBootstrap | null): void {
  staged = value;
}

export function getSecureWalletBootstrap(): SecureWalletBootstrap | null {
  return staged;
}

export function isSecureWalletMode(): boolean {
  return staged?.mode === 'secure';
}
