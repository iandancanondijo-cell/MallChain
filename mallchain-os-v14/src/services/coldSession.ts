/**
 * In-memory only. The plaintext recovery phrase for a cold-storage wallet lives
 * here for the current tab session after the drive file has been verified and
 * decrypted — never in localStorage, IndexedDB or the OS keychain.
 *
 * That is what makes "unplug the drive and the wallet goes with it" true: there
 * is nothing of the wallet left on the machine to unlock. A reload, a closed
 * tab, an explicit detach, or a sign-out all drop this value, and the person
 * must re-connect the drive (verify the signed manifest, re-enter the cipher)
 * before anything can sign again.
 *
 * Kept dependency-free so both the store (for gating) and mnemonicAccess (for
 * signing) can read it without import cycles.
 */

export interface ColdSession {
  address: string;
  mnemonic: string;
}

let attached: ColdSession | null = null;

export function setColdSession(address: string, mnemonic: string): void {
  attached = { address, mnemonic };
}

export function clearColdSession(): void {
  attached = null;
}

export function isColdSessionAttachedFor(address: string): boolean {
  return !!attached && !!address && attached.address === address;
}

export function getColdSessionMnemonic(address?: string): string | null {
  if (!attached) return null;
  if (address && attached.address !== address) return null;
  return attached.mnemonic;
}
