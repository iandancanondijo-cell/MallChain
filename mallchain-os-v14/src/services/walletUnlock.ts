/**
 * Wallet session unlock — the cipher as an *access* decision, not only a
 * signing step.
 *
 * Until now the cipher wall was consulted at the moment a transaction was
 * authorized, which left the surface itself open: on a device that holds a
 * wallet, `/wallet`, `/wallet/send`, `/wallet/receive` and the history pages
 * rendered the full address, live balances and a shareable payment QR to
 * anybody who walked up to the browser, and cancelling the cipher changed
 * nothing about what was on screen. This module makes the unlock result mean
 * something: a wallet surface renders only after this browser tab has
 * produced the phrase with a verified cipher.
 *
 * What it is deliberately not:
 * - Not persisted. The unlock lives in this tab's memory, so a reload, a new
 *   tab, or a shared device left unlocked still starts locked. Nothing about
 *   it can be read back off disk.
 * - Not a replacement for the per-action prompt. Signing still calls
 *   `requestMnemonic()` on its own; seeing the wallet never silently authorizes
 *   a transfer.
 * - Not a server boundary. Balances are chain state, readable by address from
 *   any node. What is protected here is what a person standing at *this device*
 *   can read and do without the secret: the address in full, the history, the
 *   receive QR, and a filled-in send form.
 */
import { useSyncExternalStore } from 'react';
import { store } from '../store/store';
import { mnemonicProducedListeners, requestMnemonic } from './mnemonicAccess';

interface UnlockedSession {
  /** The wallet this tab was allowed to open. */
  address: string;
  /** The account that owns it, so a second sign-in on this device re-locks. */
  ownerId: string;
}

let session: UnlockedSession | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((fn) => fn());
}

/** The wallet this device would show, and the account it belongs to. */
function currentBinding(): UnlockedSession | null {
  const address = store.getDisplayWalletAddress();
  if (!address) return null;
  return { address, ownerId: store.state.user.id };
}

/** Pure: does the live unlock still describe the wallet on screen right now? */
function matchesSession(): boolean {
  if (!session) return false;
  const binding = currentBinding();
  return !!binding && binding.address === session.address && binding.ownerId === session.ownerId;
}

/**
 * True only while *this* tab has unlocked the wallet it is currently showing.
 * Reading the answer also expires it: an address swap, a different account
 * adopting the device, or a disconnect makes the previous unlock meaningless.
 */
export function isWalletUnlocked(): boolean {
  if (!session) return false;
  if (matchesSession()) return true;
  session = null;
  notify();
  return false;
}

/**
 * Ask the cipher wall to open this device's wallet. Resolves false when the
 * person cancels, the secret is wrong, the account is locked, or this browser
 * holds no key material — in every one of those cases the wallet stays exactly
 * as hidden as it was, which is the point of the gate.
 */
export async function unlockWalletSession(): Promise<boolean> {
  if (isWalletUnlocked()) return true;
  // `view`: opening the wallet surface shows balances and what was received,
  // which stays reachable on an unverified account — the identity rule is on
  // spending, and each spending action gates itself.
  const mnemonic = await requestMnemonic({ purpose: 'view' });
  if (!mnemonic) return false;
  const binding = currentBinding();
  if (!binding) return false;
  session = binding;
  notify();
  return true;
}

/** End the unlock immediately ("Lock now") without signing anyone out. */
export function lockWalletSession(): void {
  if (!session) return;
  session = null;
  notify();
}

export function subscribeWalletUnlock(fn: () => void): () => void {
  listeners.add(fn);
  // A wallet swapped out from under the tab changes the answer without an
  // explicit unlock/lock, so store writes are part of the subscription too.
  const unsubscribeStore = store.subscribe(fn);
  return () => { listeners.delete(fn); unsubscribeStore(); };
}

/** React view of the unlock, safe to call from any component. */
export function useWalletUnlocked(): boolean {
  return useSyncExternalStore(subscribeWalletUnlock, matchesSession, () => false);
}

/**
 * One cipher answer per tab, not one per page. Producing the phrase anywhere in
 * this tab — the sign-in wallet link, a send, a stake, a cold-drive attach — is
 * the same confirmation this gate asks for, so it opens the wallet surface for
 * the rest of the tab instead of making the person prove the identical secret a
 * second time on /wallet. Still memory-only: a reload, a new tab, a swapped
 * wallet or account, a disconnect, or "Lock now" all start over, and signing
 * still asks for the cipher on its own.
 *
 * Registered against the mnemonic module rather than called from it: the two
 * would otherwise import each other. It deliberately outlives
 * __resetWalletUnlock(), which only clears this module's subscribers.
 */
mnemonicProducedListeners.add(() => {
  if (matchesSession()) return;
  const binding = currentBinding();
  if (!binding) return;
  session = binding;
  notify();
});

/** @internal test seam — clears the tab's unlock without touching the store. */
export function __resetWalletUnlock(): void {
  session = null;
  listeners.clear();
}
