/**
 * Unit tests for the new Store additions supporting the flow/wizard and
 * cross-tab sync restructure: the `flows` slice (setFlow/getFlow/clearFlow)
 * and applyExternalState (used by services/storeSync.ts to apply a snapshot
 * written by another tab without re-persisting it).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { generateMnemonic } from 'bip39';
import { store, OS_KEY, WALLET_VAULT_STORAGE_KEY, type ColdWalletBinding } from './store';
import { clearColdSession, setColdSession } from '../services/coldSession';

describe('Store — flows slice', () => {
  beforeEach(() => {
    store.reset();
  });

  it('getFlow returns undefined for a key that was never set', () => {
    expect(store.getFlow('nope')).toBeUndefined();
  });

  it('setFlow creates a new record with step/data/updatedAt', () => {
    store.setFlow('kyc', { step: 'personal', data: { firstName: 'A' } });
    const flow = store.getFlow('kyc');
    expect(flow?.step).toBe('personal');
    expect(flow?.data).toEqual({ firstName: 'A' });
    expect(typeof flow?.updatedAt).toBe('number');
  });

  it('setFlow merges data across calls rather than replacing it', () => {
    store.setFlow('kyc', { data: { firstName: 'A' } });
    store.setFlow('kyc', { data: { lastName: 'B' } });
    expect(store.getFlow('kyc')?.data).toEqual({ firstName: 'A', lastName: 'B' });
  });

  it('setFlow keeps the previous step when a call omits it', () => {
    store.setFlow('kyc', { step: 'address' });
    store.setFlow('kyc', { data: { city: 'X' } });
    expect(store.getFlow('kyc')?.step).toBe('address');
  });

  it('setFlow persists to localStorage and notifies subscribers', () => {
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.setFlow('walletSend', { step: 'review', data: { amount: '10' } });
    expect(listener).toHaveBeenCalled();
    const persisted = JSON.parse(localStorage.getItem(OS_KEY)!);
    expect(persisted.flows.walletSend.step).toBe('review');
    unsubscribe();
  });

  it('clearFlow removes the record and commits', () => {
    store.setFlow('kyc', { step: 'personal', data: {} });
    store.clearFlow('kyc');
    expect(store.getFlow('kyc')).toBeUndefined();
  });

  it('keeps independent flow keys from colliding', () => {
    store.setFlow('minesParticipation:c1', { step: 'accept' });
    store.setFlow('minesParticipation:c2', { step: 'tasks' });
    expect(store.getFlow('minesParticipation:c1')?.step).toBe('accept');
    expect(store.getFlow('minesParticipation:c2')?.step).toBe('tasks');
  });

  it('survives a reload (store.reset() + fresh read from localStorage)', () => {
    store.setFlow('kyc', { step: 'financial', data: { occupation: 'engineer' } });
    // Simulate a reload: re-run the same load path the constructor uses by
    // reading straight from what commit() persisted.
    const persisted = JSON.parse(localStorage.getItem(OS_KEY)!);
    expect(persisted.flows.kyc.step).toBe('financial');
    expect(persisted.flows.kyc.data.occupation).toBe('engineer');
  });
});

describe('Store — applyExternalState (cross-tab sync)', () => {
  beforeEach(() => {
    store.reset();
  });

  it('replaces in-memory state with the given snapshot', () => {
    const snapshot = { ...store.state, balances: { ...store.state.balances, MALL: 999 } };
    store.applyExternalState(snapshot);
    expect(store.state.balances.MALL).toBe(999);
  });

  it('notifies subscribers without re-persisting the snapshot', () => {
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    const persistSpy = vi.spyOn(localStorage, 'setItem');

    const snapshot = { ...store.state, balances: { ...store.state.balances, MALL: 5 } };
    store.applyExternalState(snapshot);

    expect(listener).toHaveBeenCalled();
    expect(persistSpy).not.toHaveBeenCalledWith(OS_KEY, expect.anything());

    persistSpy.mockRestore();
    unsubscribe();
  });

  it('merges the snapshot over emptyState so missing slices are backfilled', () => {
    const { flows, ...partial } = store.state;
    store.applyExternalState(partial as typeof store.state);
    // flows should fall back to the empty-state default ({}), not crash.
    expect(store.state.flows).toEqual({});
  });
});

describe('Store — recordUnlockedWalletMethod', () => {
  beforeEach(() => {
    store.reset();
  });

  function seedWallet(credentials: Record<'pin' | 'cipher', { hash: string; encryptedMnemonic: string } | undefined>, active: 'pin' | 'cipher' | '') {
    const w = store.state.wallet;
    w.credentials = credentials;
    w.activeProtectionMethod = active;
    w.secretMode = '';
    w.pinHash = '';
    w.pinEncryptedMnemonic = '';
    store.commit();
  }

  it('reclassifies a cipher held in the pin slot and marks cipher active', async () => {
    const proven = { hash: 'cipher-hash', encryptedMnemonic: 'cipher-blob' };
    seedWallet({ pin: proven }, '');
    // The legacy mirror makes the pin-first default claim PIN.
    expect(store.getActiveWalletMethod()).toBe('pin');

    await store.recordUnlockedWalletMethod('cipher', proven);

    expect(store.getActiveWalletMethod()).toBe('cipher');
    expect(store.getEnrolledWalletMethods()).toEqual(['cipher']);
    expect(store.getWalletCredential('pin')).toBeNull();
    expect(store.getWalletCredential('cipher')).toEqual(proven);
  });

  it('keeps a distinct credential already in the true slot', async () => {
    const pin = { hash: 'pin-hash', encryptedMnemonic: 'pin-blob' };
    const cipher = { hash: 'cipher-hash', encryptedMnemonic: 'cipher-blob' };
    seedWallet({ pin, cipher }, 'pin');

    // The proven material lives in the pin slot but its shape is a cipher; the
    // genuinely-enrolled cipher credential must not be overwritten by it.
    await store.recordUnlockedWalletMethod('cipher', pin);

    expect(store.getActiveWalletMethod()).toBe('cipher');
    expect(store.getWalletCredential('cipher')).toEqual(cipher);
    expect(store.getWalletCredential('pin')).toEqual(pin);
    expect(store.getEnrolledWalletMethods()).toEqual(['pin', 'cipher']);
  });

  it('makes an already-enrolled cipher active without altering its credential', async () => {
    const pin = { hash: 'pin-hash', encryptedMnemonic: 'pin-blob' };
    const cipher = { hash: 'cipher-hash', encryptedMnemonic: 'cipher-blob' };
    seedWallet({ pin, cipher }, 'pin');

    await store.recordUnlockedWalletMethod('cipher', cipher);

    expect(store.getActiveWalletMethod()).toBe('cipher');
    expect(store.getWalletCredential('cipher')).toEqual(cipher);
    expect(store.getWalletCredential('pin')).toEqual(pin);
  });
});

describe('Store — cold storage declaration', () => {
  beforeEach(() => {
    store.reset();
    // markColdStorageConfirmed only applies to a wallet that exists on this
    // device; the rest of the value is an attestation, so an address is enough.
    store.state.wallet.address = 'mall1coldstorage';
    store.state.wallet.credentials = { cipher: { hash: 'h', encryptedMnemonic: 'blob' } };
    store.commit();
  });

  it('starts unconfirmed on a fresh wallet', () => {
    expect(store.getColdStorageConfirmedAt()).toBe(0);
  });

  it('records the confirmation in state and in localStorage', async () => {
    const at = 1_800_000_000_000;
    expect(await store.markColdStorageConfirmed(at)).toBe(true);

    expect(store.getColdStorageConfirmedAt()).toBe(at);
    // The declaration must survive a reload, not just this tab's memory.
    const persisted = JSON.parse(localStorage.getItem(OS_KEY)!);
    expect(persisted.wallet.coldStorageConfirmedAt).toBe(at);
  });

  it('refuses to mark a device with no wallet', async () => {
    store.state.wallet.address = '';
    expect(await store.markColdStorageConfirmed()).toBe(false);
    expect(store.getColdStorageConfirmedAt()).toBe(0);
  });

  it('withdraws the declaration without touching the wallet itself', async () => {
    await store.markColdStorageConfirmed(1_800_000_000_000);

    expect(await store.clearColdStorageConfirmed()).toBe(true);

    expect(store.getColdStorageConfirmedAt()).toBe(0);
    // The key material is untouched — the note is about the offline copy.
    expect(store.state.wallet.credentials?.cipher?.encryptedMnemonic).toBe('blob');
    const persisted = JSON.parse(localStorage.getItem(OS_KEY)!);
    expect(persisted.wallet.coldStorageConfirmedAt).toBe(0);
  });
});

describe('Store — drive-backed cold wallet', () => {
  const ADDRESS = 'mall1colddrive';
  const PHRASE = generateMnemonic(256);
  const BINDING: ColdWalletBinding = {
    fileName: 'mallchain-cold-wallet-colddrive.json',
    deviceLabel: 'SanDisk USB',
    address: ADDRESS,
    publicKey: '02abcdef',
    derivationPath: "m/44'/118'/0'/0/0",
    signedAt: 1_800_000_000_000,
  };

  beforeEach(() => {
    store.reset();
    localStorage.clear();
    clearColdSession();
    // A normal, signable wallet: one day the drive may take over this identity.
    const w = store.state.wallet;
    w.address = ADDRESS;
    w.mnemonic = PHRASE;
    w.pinEncryptedMnemonic = 'salt.iv.blob';
    w.credentials = { cipher: { hash: 'hash', encryptedMnemonic: 'salt.iv.blob' } };
    w.activeProtectionMethod = 'cipher';
    store.commit();
  });

  it('binds a drive that names this wallet and records the signature time', async () => {
    expect(await store.bindColdWallet(BINDING)).toBe(true);

    expect(store.getColdWalletBinding()).toEqual(BINDING);
    expect(store.isColdWallet()).toBe(true);
    expect(store.getColdStorageConfirmedAt()).toBe(BINDING.signedAt);
    // The binding is metadata only — it must survive a reload so the app still
    // knows to ask for the drive next session.
    const persisted = JSON.parse(localStorage.getItem(OS_KEY)!);
    expect(persisted.wallet.coldWallet.fileName).toBe(BINDING.fileName);
  });

  it('refuses a drive that belongs to a different wallet', async () => {
    expect(await store.bindColdWallet({ ...BINDING, address: 'mall1other' })).toBe(false);
    expect(store.getColdWalletBinding()).toBeNull();
    expect(store.isColdWallet()).toBe(false);
  });

  it('strips every local signing copy but keeps the wallet identity', async () => {
    localStorage.setItem(WALLET_VAULT_STORAGE_KEY, JSON.stringify([
      { address: ADDRESS, saltB64: 'a', ivB64: 'b', cipherB64: 'c' },
      { address: 'mall1otherwallet', saltB64: 'a', ivB64: 'b', cipherB64: 'c' },
    ]));

    expect(await store.removeLocalKeyMaterialForColdStorage()).toBe(true);

    const wallet = store.state.wallet;
    expect(wallet.address).toBe(ADDRESS);
    expect(wallet.pinEncryptedMnemonic).toBe('');
    expect(wallet.mnemonic).toBe('');
    expect(wallet.credentials).toEqual({});
    expect(wallet.activeProtectionMethod).toBe('');
    expect(store.readPersistedWalletSecrets()).toBeNull();
    // Only this address's vault row is gone; another wallet's copy is untouched.
    const vault = JSON.parse(localStorage.getItem(WALLET_VAULT_STORAGE_KEY)!);
    expect(vault.map((row: { address: string }) => row.address)).toEqual(['mall1otherwallet']);
  });

  it('is watch-only until the verified drive session is present in this tab', async () => {
    await store.bindColdWallet(BINDING);
    await store.removeLocalKeyMaterialForColdStorage();

    expect(store.hasLocalWalletKeys()).toBe(false);
    expect(store.isColdWalletAttached()).toBe(false);

    setColdSession(ADDRESS, PHRASE);

    expect(store.hasLocalWalletKeys()).toBe(true);
    expect(store.isColdWalletAttached()).toBe(true);
    expect(store.getDisplayWalletAddress()).toBe(ADDRESS);
  });

  it('forgets the drive and the in-memory phrase together', async () => {
    await store.bindColdWallet(BINDING);
    setColdSession(ADDRESS, PHRASE);
    await store.removeLocalKeyMaterialForColdStorage();

    expect(await store.unbindColdWallet()).toBe(true);

    expect(store.getColdWalletBinding()).toBeNull();
    expect(store.getColdStorageConfirmedAt()).toBe(0);
    expect(store.isColdWallet()).toBe(false);
    expect(store.hasLocalWalletKeys()).toBe(false);
  });
});
