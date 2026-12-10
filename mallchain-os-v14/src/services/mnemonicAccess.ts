/**
 * On-demand, cipher-gated mnemonic access.
 *
 * Mirrors ui.tsx's toast-bus pattern: requestMnemonic() emits a request that
 * <CipherChallengeHost/> (mounted once in App.tsx) picks up, shows the Crypt
 * Cipher Wall, verifies the tapped glyph sequence (or a legacy digit PIN)
 * server-side, decrypts store.state.wallet.pinEncryptedMnemonic, and resolves
 * the caller's promise with the plaintext phrase — which the caller must use
 * immediately and let go out of scope, never store it. Replaces every
 * direct `st.wallet.mnemonic` read across the app's signing surfaces (Send,
 * Stake, Vote, Marketplace, Mallpoints, Validator apply): the plaintext
 * mnemonic is no longer persisted at all (see store.ts / CipherChallenge.tsx's
 * legacy-cipher enrollment), so this is the only way to get it back.
 * It is also the migration gate: a pre-secret-gating account whose phrase is
 * still plaintext on this device gets the "choose your cipher" wall here, at
 * the wallet action, instead of having the rest of the app interrupted.
 */

import { getColdSessionMnemonic } from './coldSession';

export interface MnemonicRequest {
  resolve: (mnemonic: string | null) => void;
}

export const mnemonicRequestBus = {
  listeners: new Set<(req: MnemonicRequest) => void>(),
};

/**
 * Fired once for every phrase this tab actually produced, however it was asked
 * for. services/walletUnlock.ts listens here so that one cipher answer opens
 * the wallet surface for the rest of the tab: the sign-in wallet link asks for
 * the phrase, and then /wallet asking for the same secret again is asking
 * twice. This module stays the low-level one — importing the unlock back here
 * would make the two depend on each other.
 */
export const mnemonicProducedListeners = new Set<() => void>();

function notePhraseProduced(): void {
  mnemonicProducedListeners.forEach((fn) => fn());
}

/** Resolves with the decrypted mnemonic, or null if the user cancels. */
export function requestMnemonic(): Promise<string | null> {
  // A cold wallet that has been attached this session already put its phrase
  // in memory after verifying the drive's signature and decrypting it with the
  // cipher. There is no local ciphertext to challenge, and re-asking would be
  // asking the person to re-prove what the drive just proved. Detach/reload
  // clears this, and the wallet becomes watch-only again.
  const coldMnemonic = getColdSessionMnemonic();
  if (coldMnemonic) {
    notePhraseProduced();
    return Promise.resolve(coldMnemonic);
  }

  return new Promise((resolve) => {
    if (mnemonicRequestBus.listeners.size === 0) {
      // No <CipherChallengeHost/> mounted (shouldn't happen outside tests) —
      // fail safe rather than hang forever.
      resolve(null);
      return;
    }
    // First answer wins: several hosts could be listening, and only one
    // resolution may settle this caller (and announce the phrase).
    let settled = false;
    const answer = (mnemonic: string | null): void => {
      if (settled) return;
      settled = true;
      if (mnemonic) notePhraseProduced();
      resolve(mnemonic);
    };
    mnemonicRequestBus.listeners.forEach((fn) => fn({ resolve: answer }));
  });
}
