/**
 * Cross-tab sync has one decision in it that can cost a person their session:
 * what to do with a whole-state snapshot another same-origin tab just wrote to
 * OS_KEY. Observed in this workspace: a published copy of the app served under
 * /downloads/node/ shared the origin with the dev server, wrote its own
 * (signed-out) snapshot, and the bell and dashboard of a verified tab fell back
 * to nobody — while /api/auth/me kept reporting the real user. Ordinary state
 * still merges last-write-wins; only a snapshot that disagrees about *who is
 * signed in* is refused.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  store,
  OS_KEY,
  WALLET_DISCONNECT_STORAGE_KEY,
  WALLET_VAULT_STORAGE_KEY,
  type AppState,
} from '../store/store';
import { authService } from './auth';
import { storeSync } from './storeSync';

const VERIFIED_ID = 'tab-a-user';
const WALLET_ADDRESS = 'mall1tabawalletaddressxxxxxxxxxxxxxxxxxxxxxxx';
const DRAFT_KEY = 'mallchain_session_draft_v14:walletCreate';

/** A snapshot as the other tab would serialize it, editable before it ships. */
function snapshot(mutate: (s: AppState) => void): string {
  const copy = JSON.parse(JSON.stringify(store.state)) as AppState;
  mutate(copy);
  return JSON.stringify(copy);
}

function emit(newValue: string | null): void {
  emitKey(OS_KEY, newValue);
}

function emitKey(key: string, newValue: string | null): void {
  window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
}

function seedWallet(): void {
  const wallet = store.state.wallet;
  wallet.address = WALLET_ADDRESS;
  wallet.accountId = WALLET_ADDRESS;
  wallet.chainId = 'mallchain-1';
  wallet.mnemonic = 'plaintext phrase that must be dropped';
  wallet.pinHash = '$2b$10$storedhash';
  wallet.pinEncryptedMnemonic = 'ciphertext.salt.iv';
  wallet.secretMode = 'cipher';
  wallet.linkedOnServer = true;
  wallet.deviceDisconnected = false;
  store.commit();
  localStorage.setItem(WALLET_VAULT_STORAGE_KEY, JSON.stringify([{ address: WALLET_ADDRESS, cipherB64: 'vault-copy' }]));
  sessionStorage.setItem(DRAFT_KEY, JSON.stringify({
    step: 'set-cipher',
    data: { seedWords: ['secret', 'words'], password: 'setup-password' },
    updatedAt: Date.now(),
  }));
}

function expectWalletGone(): void {
  expect(store.state.wallet.address).toBe('');
  expect(store.state.wallet.mnemonic).toBe('');
  expect(store.state.wallet.pinHash).toBe('');
  expect(store.state.wallet.pinEncryptedMnemonic).toBe('');
  expect(store.state.wallet.secretMode).toBe('');
  expect(store.state.wallet.linkedOnServer).toBe(false);
  expect(store.state.wallet.deviceDisconnected).toBe(true);
  expect(store.readPersistedWalletSecrets()).toBeNull();
  expect(localStorage.getItem(WALLET_VAULT_STORAGE_KEY)).toBeNull();
  expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull();
}

describe('storeSync — snapshots from another tab', () => {
  beforeEach(() => {
    localStorage.clear();
    store.reset();
    // A live session marker is what lets initialize() keep user.authed true;
    // without it the periodic sync signs this tab out before the event lands.
    authService.setSession(Math.floor(Date.now() / 1000) + 3600);
    store.state.user.authed = true;
    store.state.user.id = VERIFIED_ID;
    store.commit();
    storeSync.initialize();
  });

  afterEach(() => {
    storeSync.cleanup();
    store.reset();
    localStorage.clear();
  });

  it('takes balances and wallet from a tab signed in as the same account', () => {
    const before = store.state.balances.MALL;
    emit(snapshot((s) => {
      s.balances.MALL = before + 500;
      s.wallet.address = 'mall1sameaccountaddressxxxxxxxxxxxxxxxxxxxxx';
    }));

    expect(store.state.balances.MALL).toBe(before + 500);
    expect(store.state.wallet.address).toBe('mall1sameaccountaddressxxxxxxxxxxxxxxxxxxxxx');
    expect(store.state.user.id).toBe(VERIFIED_ID);
  });

  it('refuses a snapshot from a tab signed in as a different account', () => {
    const address = 'mall1thisaccountsaddressxxxxxxxxxxxxxxxxxxxx';
    store.state.wallet.address = address;
    store.commit();

    emit(snapshot((s) => {
      s.user.id = 'tab-b-user';
      s.user.authed = true;
      s.balances.MALL = 999_999;
      s.wallet.address = 'mall1tabbaddressxxxxxxxxxxxxxxxxxxxxxxxxxxx';
    }));

    expect(store.state.user.id).toBe(VERIFIED_ID);
    expect(store.state.balances.MALL).not.toBe(999_999);
    expect(store.state.wallet.address).toBe(address);
  });

  it('still mirrors a logout from another tab', () => {
    // A signed-out snapshot is not another account, it is the same person
    // finishing their session somewhere else.
    emit(snapshot((s) => {
      s.user.id = '';
      s.user.authed = false;
    }));

    expect(store.state.user.id).toBe('');
    expect(store.state.user.authed).toBe(false);
  });

  it('lets a tab with no verified identity adopt the account it is told about', () => {
    // The usual case for a second tab that opened before anyone signed in:
    // the other tab is the source of truth, so its snapshot applies whole.
    store.state.user.authed = false;
    store.state.user.id = '';
    store.commit();

    emit(snapshot((s) => {
      s.user.id = 'first-account';
      s.user.authed = true;
      s.balances.MALL = 42;
    }));

    expect(store.state.user.id).toBe('first-account');
    expect(store.state.balances.MALL).toBe(42);
  });

  it('clears local state when another tab removes the document entirely', () => {
    store.state.balances.MALL = 12;
    store.commit();

    emit(null);

    expect(store.state.user.id).toBe('');
    expect(store.state.balances.MALL).toBe(0);
  });

  describe('wallet-disconnect policy (multi-tab)', () => {
    it('drops a wallet that was already in memory when a tombstone is found at startup', () => {
      seedWallet();
      // This tab was open with keys before another tab disconnected. Its next
      // StoreSync initialization must enforce the marker even without an event.
      localStorage.setItem(WALLET_DISCONNECT_STORAGE_KEY, VERIFIED_ID);
      storeSync.cleanup();

      storeSync.initialize();

      expectWalletGone();
      expect(store.state.user.authed).toBe(true);
      expect(store.state.user.id).toBe(VERIFIED_ID);
    });

    it('drops local keys immediately when another tab writes the account tombstone', () => {
      seedWallet();
      localStorage.setItem(WALLET_DISCONNECT_STORAGE_KEY, VERIFIED_ID);

      emitKey(WALLET_DISCONNECT_STORAGE_KEY, VERIFIED_ID);

      expectWalletGone();
      expect(store.state.user.authed).toBe(true);
      expect(store.state.user.id).toBe(VERIFIED_ID);
      expect(localStorage.getItem(WALLET_DISCONNECT_STORAGE_KEY)).toBe(VERIFIED_ID);
    });

    it('ignores another account’s tombstone instead of deleting this tab’s wallet', () => {
      seedWallet();

      localStorage.setItem(WALLET_DISCONNECT_STORAGE_KEY, 'different-account');
      emitKey(WALLET_DISCONNECT_STORAGE_KEY, 'different-account');

      expect(store.state.wallet.address).toBe(WALLET_ADDRESS);
      expect(store.state.wallet.pinEncryptedMnemonic).toBe('ciphertext.salt.iv');
      expect(store.readPersistedWalletSecrets()?.pinEncryptedMnemonic).toBe('ciphertext.salt.iv');
      expect(localStorage.getItem(WALLET_VAULT_STORAGE_KEY)).not.toBeNull();
    });

    it('accepts a stale tab’s balances after disconnect but never its connected wallet snapshot', () => {
      seedWallet();
      const staleConnected = snapshot((s) => {
        s.balances.MALL = 777;
        s.wallet.address = WALLET_ADDRESS;
        s.wallet.pinEncryptedMnemonic = 'stale.ciphertext';
        s.wallet.deviceDisconnected = false;
      });

      localStorage.setItem(WALLET_DISCONNECT_STORAGE_KEY, VERIFIED_ID);
      emitKey(WALLET_DISCONNECT_STORAGE_KEY, VERIFIED_ID);
      emit(staleConnected);

      expect(store.state.balances.MALL).toBe(777);
      expectWalletGone();
      expect(localStorage.getItem(WALLET_DISCONNECT_STORAGE_KEY)).toBe(VERIFIED_ID);
    });

    it('does not restore keys when the tombstone is removed, but accepts a later explicit connected snapshot', () => {
      seedWallet();
      const connected = snapshot((s) => {
        s.balances.MALL = 88;
        s.wallet.address = WALLET_ADDRESS;
        s.wallet.pinEncryptedMnemonic = 'reconnected.ciphertext';
        s.wallet.pinHash = '$2b$10$reconnectedhash';
        s.wallet.deviceDisconnected = false;
      });

      localStorage.setItem(WALLET_DISCONNECT_STORAGE_KEY, VERIFIED_ID);
      emitKey(WALLET_DISCONNECT_STORAGE_KEY, VERIFIED_ID);
      localStorage.removeItem(WALLET_DISCONNECT_STORAGE_KEY);
      emitKey(WALLET_DISCONNECT_STORAGE_KEY, null);

      expectWalletGone();

      // A real storage event means the other tab already committed this value.
      // Dispatch alone does not mutate localStorage in the test browser.
      localStorage.setItem(OS_KEY, connected);
      emit(connected);

      expect(store.state.balances.MALL).toBe(88);
      expect(store.state.wallet.address).toBe(WALLET_ADDRESS);
      expect(store.state.wallet.pinEncryptedMnemonic).toBe('reconnected.ciphertext');
      expect(store.state.wallet.deviceDisconnected).toBe(false);
      expect(store.readPersistedWalletSecrets()?.pinEncryptedMnemonic).toBe('reconnected.ciphertext');
    });

    it('writes a tombstone when a disconnected whole-state snapshot arrives without a separate marker event', () => {
      seedWallet();
      const disconnected = snapshot((s) => {
        s.balances.MALL = 66;
        s.wallet.deviceDisconnected = true;
      });

      emit(disconnected);

      expect(store.state.balances.MALL).toBe(66);
      expectWalletGone();
      expect(localStorage.getItem(WALLET_DISCONNECT_STORAGE_KEY)).toBe(VERIFIED_ID);
    });
  });
});
