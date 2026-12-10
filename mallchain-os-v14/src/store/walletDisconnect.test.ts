import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  store,
  OS_KEY,
  WALLET_DISCONNECT_STORAGE_KEY,
  WALLET_VAULT_STORAGE_KEY,
  type AppState,
} from './store';

const ACCOUNT_ID = 'wallet-disconnect-account';
const WALLET_ADDRESS = 'mall1devicewalletaddressxxxxxxxxxxxxxxxxxx';
const DRAFT_KEY = 'mallchain_session_draft_v14:walletCreate';

function seedWallet() {
  store.state.user.authed = true;
  store.state.user.id = ACCOUNT_ID;
  store.state.user.name = 'Ada';
  store.state.balances.MALL = 123;
  store.state.prefs.currency = 'KES';
  const wallet = store.state.wallet;
  wallet.address = WALLET_ADDRESS;
  wallet.accountId = WALLET_ADDRESS;
  wallet.chainId = 'mallchain-1';
  wallet.mnemonic = 'legacy plaintext phrase that must be dropped';
  wallet.createdAt = 1_700_000_000_000;
  wallet.requests = [{ id: 'request-1', amount: 5, note: 'tea', status: 'pending', ts: 1 }];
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

function copyState(): AppState {
  return JSON.parse(JSON.stringify(store.state)) as AppState;
}

function expectWalletGone(state: AppState = store.state) {
  expect(state.wallet).toEqual({
    address: '',
    accountId: '',
    ownerId: '',
    chainId: '',
    mnemonic: '',
    createdAt: 0,
    requests: [],
    pinHash: '',
    pinEncryptedMnemonic: '',
    secretMode: '',
    credentials: {},
    protectionVersion: 0,
    activeProtectionMethod: '',
    coldStorageConfirmedAt: 0,
    coldWallet: null,
    linkedOnServer: false,
    deviceDisconnected: true,
  });
}

describe('Store — device-local wallet disconnect', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    store.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.reset();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('removes every wallet field and local key artifact while preserving the account', () => {
    seedWallet();
    const user = { ...store.state.user };
    const balances = { ...store.state.balances };
    const prefs = { ...store.state.prefs };

    expect(store.disconnectWallet()).toBe(true);

    expectWalletGone();
    expect(store.state.user).toEqual(user);
    expect(store.state.user.authed).toBe(true);
    expect(store.state.balances).toEqual(balances);
    expect(store.state.prefs).toEqual(prefs);
    expect(localStorage.getItem(WALLET_DISCONNECT_STORAGE_KEY)).toBe(ACCOUNT_ID);
    expect(localStorage.getItem(WALLET_VAULT_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(store.readPersistedWalletSecrets()).toBeNull();

    const persisted = JSON.parse(localStorage.getItem(OS_KEY)!) as AppState;
    expectWalletGone(persisted);
    expect(persisted.user.id).toBe(ACCOUNT_ID);
    expect(persisted.user.authed).toBe(true);
  });

  it('enforces the tombstone on reload even when an older connected OS_KEY won the race', async () => {
    seedWallet();
    // Simulate the stale tab's last write: connected keys on disk, but the
    // account-scoped tombstone has already landed.
    localStorage.setItem(WALLET_DISCONNECT_STORAGE_KEY, ACCOUNT_ID);
    localStorage.setItem(WALLET_VAULT_STORAGE_KEY, 'stale vault');
    sessionStorage.setItem(DRAFT_KEY, 'stale mnemonic draft');

    vi.resetModules();
    const { store: reloaded } = await import('./store');

    expectWalletGone(reloaded.state);
    expect(reloaded.state.user.id).toBe(ACCOUNT_ID);
    expect(reloaded.readPersistedWalletSecrets()).toBeNull();
    expect(localStorage.getItem(WALLET_VAULT_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull();
    expectWalletGone(JSON.parse(localStorage.getItem(OS_KEY)!));
  });

  it('lets ordinary balances sync from a stale tab but never restores its wallet', () => {
    seedWallet();
    const staleConnected = copyState();
    staleConnected.balances.MALL = 999;
    expect(store.disconnectWallet()).toBe(true);

    store.applyExternalState(staleConnected);

    expect(store.state.balances.MALL).toBe(999);
    expectWalletGone();
    expect(store.readPersistedWalletSecrets()).toBeNull();
    expect(localStorage.getItem(WALLET_DISCONNECT_STORAGE_KEY)).toBe(ACCOUNT_ID);
  });

  it('treats an incoming disconnected snapshot as authoritative and writes its tombstone', () => {
    seedWallet();
    const disconnected = copyState();
    disconnected.wallet.deviceDisconnected = true;
    disconnected.balances.MALL = 44;

    store.applyExternalState(disconnected);

    expect(store.state.balances.MALL).toBe(44);
    expectWalletGone();
    expect(localStorage.getItem(WALLET_DISCONNECT_STORAGE_KEY)).toBe(ACCOUNT_ID);
    expect(localStorage.getItem(WALLET_VAULT_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull();
  });

  it('does not accept a pre-policy snapshot as proof of reconnection', () => {
    seedWallet();
    expect(store.disconnectWallet()).toBe(true);
    localStorage.removeItem(WALLET_DISCONNECT_STORAGE_KEY);
    const legacyConnected = copyState();
    legacyConnected.wallet.address = WALLET_ADDRESS;
    legacyConnected.wallet.pinEncryptedMnemonic = 'stale.ciphertext';
    delete (legacyConnected.wallet as Partial<AppState['wallet']>).deviceDisconnected;

    store.applyExternalState(legacyConnected);

    expectWalletGone();
    expect(store.readPersistedWalletSecrets()).toBeNull();
  });

  it('lifts the policy only through an explicit connection attempt', () => {
    seedWallet();
    expect(store.disconnectWallet()).toBe(true);

    expect(store.beginWalletConnection()).toBe(true);
    expect(localStorage.getItem(WALLET_DISCONNECT_STORAGE_KEY)).toBeNull();
    expect(store.state.wallet.deviceDisconnected).toBe(false);

    store.state.wallet.address = WALLET_ADDRESS;
    store.state.wallet.pinEncryptedMnemonic = 'new.ciphertext';
    store.state.wallet.pinHash = '$2b$10$newhash';
    expect(store.commit()).toBe(true);
    expect(store.readPersistedWalletSecrets()?.pinEncryptedMnemonic).toBe('new.ciphertext');
  });

  it('fails closed when the browser refuses to remove the tombstone for reconnection', () => {
    seedWallet();
    expect(store.disconnectWallet()).toBe(true);
    const realRemove = localStorage.removeItem.bind(localStorage);
    const removeItem = vi.spyOn(localStorage, 'removeItem').mockImplementation((key: string) => {
      if (key === WALLET_DISCONNECT_STORAGE_KEY) throw new DOMException('Storage denied', 'SecurityError');
      realRemove(key);
    });

    expect(store.beginWalletConnection()).toBe(false);
    expect(store.state.wallet.deviceDisconnected).toBe(true);
    store.state.wallet.address = WALLET_ADDRESS;
    store.state.wallet.pinEncryptedMnemonic = 'must.not.survive';
    expect(store.commit()).toBe(true);
    removeItem.mockRestore();
    expectWalletGone();
    expect(store.readPersistedWalletSecrets()).toBeNull();
  });

  it('reports a failed OS_KEY write and still protects the reload with the tombstone', async () => {
    seedWallet();
    const realSet = localStorage.setItem.bind(localStorage);
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation((key: string, value: string) => {
      if (key === OS_KEY) throw new DOMException('Quota exceeded', 'QuotaExceededError');
      realSet(key, value);
    });

    expect(store.disconnectWallet()).toBe(false);
    expect(store.storageError).toContain('QuotaExceededError');
    setItem.mockRestore();
    expectWalletGone();
    expect(localStorage.getItem(WALLET_DISCONNECT_STORAGE_KEY)).toBe(ACCOUNT_ID);

    vi.resetModules();
    const { store: reloaded } = await import('./store');
    expectWalletGone(reloaded.state);
  });

  it('reports a failed tombstone write instead of claiming a durable disconnect', () => {
    seedWallet();
    const realSet = localStorage.setItem.bind(localStorage);
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation((key: string, value: string) => {
      if (key === WALLET_DISCONNECT_STORAGE_KEY) throw new DOMException('Storage denied', 'SecurityError');
      realSet(key, value);
    });

    expect(store.disconnectWallet()).toBe(false);
    expect(store.storageError).toContain('SecurityError');
    setItem.mockRestore();
    expectWalletGone();
    expectWalletGone(JSON.parse(localStorage.getItem(OS_KEY)!));
  });

  it('reports a vault or setup-draft cleanup failure and retries it on the next load', async () => {
    seedWallet();
    const realRemove = localStorage.removeItem.bind(localStorage);
    const removeItem = vi.spyOn(localStorage, 'removeItem').mockImplementation((key: string) => {
      if (key === WALLET_VAULT_STORAGE_KEY) throw new DOMException('Storage denied', 'SecurityError');
      realRemove(key);
    });

    expect(store.disconnectWallet()).toBe(false);
    expect(store.storageError).toContain('SecurityError');
    expect(localStorage.getItem(WALLET_VAULT_STORAGE_KEY)).not.toBeNull();
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull();
    removeItem.mockRestore();

    vi.resetModules();
    const { store: reloaded } = await import('./store');
    expectWalletGone(reloaded.state);
    expect(localStorage.getItem(WALLET_VAULT_STORAGE_KEY)).toBeNull();
  });

  it('uses the same complete cleanup after three failed cipher verifications', () => {
    seedWallet();
    const notification = vi.spyOn(store, 'pushNotification').mockImplementation(() => {});

    expect(store.disconnectWalletAfterFailedVerifications()).toBe(true);

    expectWalletGone();
    expect(localStorage.getItem(WALLET_DISCONNECT_STORAGE_KEY)).toBe(ACCOUNT_ID);
    expect(localStorage.getItem(WALLET_VAULT_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(notification).toHaveBeenCalledWith(
      'Wallet disconnected after 3 failed verifications',
      expect.stringContaining('funds are safe on-chain'),
      'system',
      'security',
    );
  });

  it('clears the tombstone and mnemonic draft on a full logout/reset', () => {
    seedWallet();
    expect(store.disconnectWallet()).toBe(true);
    sessionStorage.setItem(DRAFT_KEY, 'another setup draft');

    store.reset();

    expect(localStorage.getItem(WALLET_DISCONNECT_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(WALLET_VAULT_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(store.state.wallet.deviceDisconnected).toBe(false);
    expect(store.state.wallet.address).toBe('');
  });
});

describe('Store — account wallet versus device signing capability', () => {
  const ACCOUNT_WALLET = 'mall1accountwalletaddressxxxxxxxxxxxxxxxxx';

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    store.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.reset();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('shows an account-linked wallet read-only without inventing local keys', () => {
    store.state.user.authed = true;
    store.state.user.id = ACCOUNT_ID;
    store.state.user.walletAddress = ACCOUNT_WALLET;
    store.commit();

    expect(store.hasLocalWalletKeys()).toBe(false);
    expect(store.getServerLinkedAddress()).toBe(ACCOUNT_WALLET);
    expect(store.getDisplayWalletAddress()).toBe(ACCOUNT_WALLET);
    expect(store.isLocalWalletLinked()).toBe(false);
    expect(store.state.wallet.address).toBe('');
  });

  it('recognizes a local encrypted wallet only when its keys are present', () => {
    store.state.user.authed = true;
    store.state.user.id = ACCOUNT_ID;
    store.state.user.walletAddress = ACCOUNT_WALLET;
    store.state.wallet.address = ACCOUNT_WALLET;
    store.state.wallet.pinEncryptedMnemonic = 'encrypted.mnemonic';
    store.state.wallet.pinHash = '$2b$10$hash';
    store.commit();

    expect(store.hasLocalWalletKeys()).toBe(true);
    expect(store.getDisplayWalletAddress()).toBe(ACCOUNT_WALLET);
    expect(store.isLocalWalletLinked()).toBe(true);
  });

  it('does not call a different local wallet the account-linked wallet', () => {
    store.state.user.authed = true;
    store.state.user.id = ACCOUNT_ID;
    store.state.user.walletAddress = ACCOUNT_WALLET;
    store.state.wallet.address = WALLET_ADDRESS;
    store.state.wallet.pinEncryptedMnemonic = 'encrypted.mnemonic';
    store.commit();

    expect(store.hasLocalWalletKeys()).toBe(true);
    expect(store.getDisplayWalletAddress()).toBe(WALLET_ADDRESS);
    expect(store.isLocalWalletLinked()).toBe(false);
    expect(store.getServerLinkedAddress()).toBe(ACCOUNT_WALLET);
  });

  it('migrates the old address-only /me seed into account state and clears false local capability', async () => {
    const legacy = copyState();
    legacy.user.authed = true;
    legacy.user.id = ACCOUNT_ID;
    legacy.user.walletAddress = null;
    legacy.wallet.address = ACCOUNT_WALLET;
    legacy.wallet.accountId = ACCOUNT_WALLET;
    legacy.wallet.linkedOnServer = true;
    legacy.wallet.deviceDisconnected = false;
    legacy.wallet.pinEncryptedMnemonic = '';
    legacy.wallet.pinHash = '';
    legacy.wallet.mnemonic = '';
    localStorage.setItem('session', JSON.stringify({ authedUntil: Math.floor(Date.now() / 1000) + 3600 }));
    localStorage.setItem(OS_KEY, JSON.stringify(legacy));

    vi.resetModules();
    const { store: reloaded } = await import('./store');

    expect(reloaded.state.user.walletAddress).toBe(ACCOUNT_WALLET);
    expect(reloaded.state.wallet.address).toBe('');
    expect(reloaded.hasLocalWalletKeys()).toBe(false);
    expect(reloaded.getDisplayWalletAddress()).toBe(ACCOUNT_WALLET);
  });
});

describe('Store — device wallet survives a session end', () => {
  const ADDRESS_BOOK_KEY = 'mallchain_address_book';

  function expectWalletDropped(state: AppState = store.state) {
    expect(state.wallet.address).toBe('');
    expect(state.wallet.ownerId).toBe('');
    expect(state.wallet.pinEncryptedMnemonic).toBe('');
    expect(state.wallet.credentials).toEqual({});
    expect(state.wallet.deviceDisconnected).toBe(false);
  }

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    store.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    store.reset();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('keeps the encrypted wallet, bound to its owner, and clears the account session', () => {
    seedWallet();
    expect(store.state.wallet.ownerId).toBe(ACCOUNT_ID);
    const prefs = { ...store.state.prefs };

    store.resetSession();

    expect(store.state.user.authed).toBe(false);
    expect(store.state.user.id).toBe('');
    expect(store.state.balances.MALL).toBe(0);
    expect(store.state.prefs).toEqual(prefs);
    expect(store.state.wallet.address).toBe(WALLET_ADDRESS);
    expect(store.state.wallet.ownerId).toBe(ACCOUNT_ID);
    expect(store.state.wallet.pinEncryptedMnemonic).toBe('ciphertext.salt.iv');
    expect(store.hasLocalWalletKeys()).toBe(true);

    const persisted = JSON.parse(localStorage.getItem(OS_KEY)!) as AppState;
    expect(persisted.user.id).toBe('');
    expect(persisted.wallet.address).toBe(WALLET_ADDRESS);
    expect(persisted.wallet.ownerId).toBe(ACCOUNT_ID);
    expect(persisted.wallet.pinEncryptedMnemonic).toBe('ciphertext.salt.iv');
  });

  it('survives a reload after sign-out with the encrypted key material intact', async () => {
    seedWallet();
    store.resetSession();

    vi.resetModules();
    const { store: reloaded } = await import('./store');

    expect(reloaded.state.user.authed).toBe(false);
    expect(reloaded.state.wallet.address).toBe(WALLET_ADDRESS);
    expect(reloaded.state.wallet.ownerId).toBe(ACCOUNT_ID);
    expect(reloaded.hasLocalWalletKeys()).toBe(true);
  });

  it('does not keep a wallet this device deliberately disconnected', () => {
    seedWallet();
    expect(store.disconnectWallet()).toBe(true);

    store.resetSession();

    expect(store.state.wallet.address).toBe('');
    expect(store.hasLocalWalletKeys()).toBe(false);
    expect(store.readPersistedWalletSecrets()).toBeNull();
    // The tombstone survives so a later sign-in cannot resurrect the wallet.
    expect(localStorage.getItem(WALLET_DISCONNECT_STORAGE_KEY)).toBe(ACCOUNT_ID);
  });

  it('hands the kept wallet back to the same account on the next sign-in', () => {
    seedWallet();
    store.resetSession();

    store.state.user.authed = true;
    store.state.user.id = ACCOUNT_ID;
    store.adoptAccount(ACCOUNT_ID);
    store.commit();

    expect(store.state.wallet.ownerId).toBe(ACCOUNT_ID);
    expect(store.state.wallet.address).toBe(WALLET_ADDRESS);
    expect(store.hasLocalWalletKeys()).toBe(true);
    expect(store.readPersistedWalletSecrets()?.pinEncryptedMnemonic).toBe('ciphertext.salt.iv');
  });

  it('drops the kept wallet when a different account signs in on this browser', () => {
    seedWallet();
    store.resetSession();

    store.adoptAccount('some-other-account');
    store.commit();

    expectWalletDropped();
    expect(store.hasLocalWalletKeys()).toBe(false);
    expect(localStorage.getItem(WALLET_VAULT_STORAGE_KEY)).toBeNull();
  });

  it('stamps ownership on a legacy wallet and on the next persist', () => {
    store.state.user.authed = true;
    store.state.user.id = ACCOUNT_ID;
    const wallet = store.state.wallet;
    wallet.address = WALLET_ADDRESS;
    wallet.pinEncryptedMnemonic = 'ciphertext.salt.iv';
    wallet.pinHash = '$2b$10$storedhash';
    expect(wallet.ownerId).toBe('');

    store.commit();
    expect(store.state.wallet.ownerId).toBe(ACCOUNT_ID);

    store.state.wallet.ownerId = '';
    store.adoptAccount(ACCOUNT_ID);
    expect(store.state.wallet.ownerId).toBe(ACCOUNT_ID);
    expect(store.state.wallet.address).toBe(WALLET_ADDRESS);
  });

  it('never lets a cross-tab snapshot attach another account to this wallet', () => {
    seedWallet();
    const foreign = copyState();
    foreign.user.id = 'other-tab-account';
    foreign.balances.MALL = 77;

    store.applyExternalState(foreign);

    expect(store.state.balances.MALL).toBe(77);
    expectWalletDropped();
    expect(store.hasLocalWalletKeys()).toBe(false);
  });

  it('clears the account address book on sign-out but keeps device preferences', () => {
    seedWallet();
    localStorage.setItem(ADDRESS_BOOK_KEY, JSON.stringify([{ id: 'a', label: 'Ada', address: WALLET_ADDRESS }]));

    store.resetSession();

    expect(localStorage.getItem(ADDRESS_BOOK_KEY)).toBeNull();
    expect(store.state.prefs.currency).toBe('KES');
  });
});
