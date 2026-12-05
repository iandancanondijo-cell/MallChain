import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DisconnectWalletButton } from './DisconnectWalletButton';
import { toastBus, type ToastItem } from '../../components/ui';
import {
  store,
  OS_KEY,
  WALLET_DISCONNECT_STORAGE_KEY,
  WALLET_VAULT_STORAGE_KEY,
  type AppState,
} from '../../store/store';

const ACCOUNT_ID = 'disconnect-ui-account';
const WALLET_ADDRESS = 'mall1disconnectuiaddressxxxxxxxxxxxxxxxxxxxx';
const DRAFT_KEY = 'mallchain_session_draft_v14:walletCreate';

const toasts: ToastItem[] = [];
const hearToast = (item: ToastItem) => { toasts.push(item); };
let restoreStorage: (() => void) | undefined;

function seedWallet(): void {
  store.state.user.authed = true;
  store.state.user.id = ACCOUNT_ID;
  store.state.user.name = 'Ada';
  store.state.balances.MALL = 123;
  store.state.prefs.currency = 'KES';
  const wallet = store.state.wallet;
  wallet.address = WALLET_ADDRESS;
  wallet.accountId = WALLET_ADDRESS;
  wallet.chainId = 'mallchain-1';
  wallet.mnemonic = 'plaintext phrase that must be dropped';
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

function openConfirmation(): void {
  fireEvent.click(screen.getByRole('button', { name: /Disconnect wallet/i }));
}

function confirmDisconnect(): void {
  fireEvent.click(screen.getByRole('button', { name: /Yes, disconnect wallet/i }));
}

function expectKeysGone(): void {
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

describe('DisconnectWalletButton', () => {
  beforeEach(() => {
    restoreStorage?.();
    restoreStorage = undefined;
    localStorage.clear();
    sessionStorage.clear();
    store.reset();
    toasts.length = 0;
    toastBus.listeners.add(hearToast);
    window.location.hash = '#/wallet/settings';
    seedWallet();
  });

  afterEach(() => {
    cleanup();
    toastBus.listeners.delete(hearToast);
    restoreStorage?.();
    restoreStorage = undefined;
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    store.reset();
  });

  it('requires confirmation and leaves the wallet untouched when cancelled', () => {
    render(<DisconnectWalletButton />);
    openConfirmation();

    expect(screen.getByRole('dialog', { name: /Disconnect wallet from this device/i })).toBeInTheDocument();
    expect(screen.getByText(/Your funds remain on-chain/i)).toBeInTheDocument();
    expect(screen.getByText(/recovery phrase to reconnect/i)).toBeInTheDocument();
    expect(screen.getByText(/server-side link between your account and wallet address is not removed/i)).toBeInTheDocument();
    expect(screen.getByText(/Other tabs on this device will also drop their local wallet keys/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Keep wallet/i }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(store.state.wallet.address).toBe(WALLET_ADDRESS);
    expect(store.state.wallet.pinEncryptedMnemonic).toBe('ciphertext.salt.iv');
    expect(localStorage.getItem(WALLET_VAULT_STORAGE_KEY)).not.toBeNull();
    expect(sessionStorage.getItem(DRAFT_KEY)).not.toBeNull();
    expect(toasts).toHaveLength(0);
    expect(window.location.hash).toBe('#/wallet/settings');
  });

  it('removes every local key copy, preserves the signed-in account, and routes to reconnect', async () => {
    render(<DisconnectWalletButton />);
    openConfirmation();
    confirmDisconnect();

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expectKeysGone();
    expect(store.state.user.authed).toBe(true);
    expect(store.state.user.id).toBe(ACCOUNT_ID);
    expect(store.state.balances.MALL).toBe(123);
    expect(store.state.prefs.currency).toBe('KES');
    expect(localStorage.getItem(WALLET_DISCONNECT_STORAGE_KEY)).toBe(ACCOUNT_ID);
    const persisted = JSON.parse(localStorage.getItem(OS_KEY)!) as AppState;
    expect(persisted.wallet.deviceDisconnected).toBe(true);
    expect(persisted.wallet.address).toBe('');
    expect(persisted.user.authed).toBe(true);
    expect(persisted.user.id).toBe(ACCOUNT_ID);
    expect(toasts).toHaveLength(1);
    expect(toasts[0].text).toMatch(/Wallet disconnected from this device/i);
    expect(toasts[0].ok).toBe(true);
    expect(window.location.hash).toBe('#/wallet/connect');
  });

  it('keeps the failure visible, never claims success, and allows cleanup to be retried', async () => {
    const realRemove = localStorage.removeItem.bind(localStorage);
    const removeItem = vi.spyOn(localStorage, 'removeItem').mockImplementation((key: string) => {
      if (key === WALLET_VAULT_STORAGE_KEY) throw new DOMException('Storage denied', 'SecurityError');
      realRemove(key);
    });
    restoreStorage = () => removeItem.mockRestore();

    render(<DisconnectWalletButton />);
    openConfirmation();
    confirmDisconnect();

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not confirm that every local copy was removed/i);
    expect(screen.getByRole('alert')).toHaveTextContent(/SecurityError/i);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Yes, disconnect wallet/i })).toBeEnabled();
    expect(store.state.wallet.address).toBe('');
    expect(store.state.wallet.deviceDisconnected).toBe(true);
    expect(store.state.user.authed).toBe(true);
    expect(localStorage.getItem(WALLET_VAULT_STORAGE_KEY)).not.toBeNull();
    expect(toasts).toHaveLength(0);
    expect(window.location.hash).toBe('#/wallet/settings');

    restoreStorage();
    restoreStorage = undefined;
    confirmDisconnect();

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expectKeysGone();
    expect(toasts).toHaveLength(1);
    expect(toasts[0].ok).toBe(true);
    expect(window.location.hash).toBe('#/wallet/connect');
  });

  it('does not offer a disconnect action when this device has no wallet address', () => {
    store.state.wallet.address = '';
    store.state.wallet.pinEncryptedMnemonic = '';
    store.commit();

    render(<DisconnectWalletButton />);

    expect(screen.queryByRole('button', { name: /Disconnect wallet/i })).not.toBeInTheDocument();
  });
});
