/**
 * The wallet unlock gate — what a person sees on the wallet routes before this
 * tab has produced the phrase.
 *
 * The regression these pin is the reported one: cancelling the cipher used to
 * change nothing, because the wall only stood between the user and a signature,
 * and every wallet page rendered the address, the balances and the receive QR
 * regardless. Here a cancelled unlock must leave the page exactly as sealed as
 * it started, with no part of the address in the document.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import WalletUnlockGate from './WalletUnlockGate';
import { store } from '../store/store';
import { requestMnemonic } from '../services/mnemonicAccess';
import { __resetWalletUnlock, lockWalletSession } from '../services/walletUnlock';

vi.mock('../services/mnemonicAccess', () => ({
  requestMnemonic: vi.fn(),
  // walletUnlock subscribes to this at module load, so the double has to model
  // it: requestMnemonic is stubbed here and never announces a phrase, which is
  // exactly what keeps these cases from unlocking through the back door.
  mnemonicProducedListeners: new Set<() => void>(),
}));

const ADDRESS = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
const PHRASE = Array(12).fill('abandon').join(' ');
const navigate = vi.fn();

function renderGate() {
  return render(
    <WalletUnlockGate navigate={navigate}>
      <div data-testid="wallet-page">
        <span className="wo-address-text">{store.state.wallet.address}</span>
      </div>
    </WalletUnlockGate>,
  );
}

describe('WalletUnlockGate', () => {
  beforeEach(() => {
    store.reset();
    __resetWalletUnlock();
    vi.mocked(requestMnemonic).mockReset();
    vi.mocked(navigate).mockReset();
    store.state.user.id = 'acct-1';
    store.state.wallet.address = ADDRESS;
    store.state.wallet.pinEncryptedMnemonic = 'encrypted-blob';
    store.state.balances.MALL = 120;
    store.commit();
  });

  test('a device holding keys shows nothing until the cipher is confirmed', () => {
    renderGate();

    expect(screen.queryByTestId('wallet-page')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Unlock with your cipher/ })).toBeInTheDocument();
    // The reported bug was silent exposure, so assert the leak specifically.
    expect(document.body.textContent).not.toContain(ADDRESS);
    expect(document.body.textContent).not.toContain('120');
  });

  test('names the secret this device actually holds instead of promising a cipher', () => {
    store.state.wallet.credentials = { pin: { hash: 'pin-hash', encryptedMnemonic: 'encrypted-blob' } };
    store.state.wallet.activeProtectionMethod = 'pin';
    store.commit();

    renderGate();

    expect(screen.getByRole('button', { name: /Unlock with your PIN/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Unlock with your cipher/ })).not.toBeInTheDocument();
  });

  test('a device enrolled with both secrets is offered both in its own words', () => {
    store.state.wallet.credentials = {
      pin: { hash: 'pin-hash', encryptedMnemonic: 'encrypted-blob' },
      cipher: { hash: 'cipher-hash', encryptedMnemonic: 'encrypted-blob' },
    };
    store.commit();

    renderGate();

    expect(screen.getByRole('button', { name: /Unlock with your PIN or cipher/ })).toBeInTheDocument();
  });

  test('cancelling the cipher leaves the wallet sealed', async () => {
    vi.mocked(requestMnemonic).mockResolvedValue(null);
    renderGate();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Unlock with your cipher/ })); });

    await waitFor(() => expect(requestMnemonic).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('wallet-page')).not.toBeInTheDocument();
    expect(screen.getByText(/Still locked/)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(ADDRESS);
  });

  test('a verified cipher renders the wallet page', async () => {
    vi.mocked(requestMnemonic).mockResolvedValue(PHRASE);
    renderGate();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Unlock with your cipher/ })); });

    await waitFor(() => expect(screen.getByTestId('wallet-page')).toBeInTheDocument());
    expect(screen.getByText(ADDRESS)).toBeInTheDocument();
  });

  test('a read-only device is not gated — there is no local secret to verify', () => {
    store.state.wallet.pinEncryptedMnemonic = '';
    store.state.user.walletAddress = ADDRESS;
    store.state.wallet.address = '';
    store.commit();

    renderGate();

    expect(screen.queryByRole('button', { name: /Unlock with your cipher/ })).not.toBeInTheDocument();
    expect(screen.getByTestId('wallet-page')).toBeInTheDocument();
  });

  test('the unlock is bound to the wallet it opened: another address re-seals it', async () => {
    vi.mocked(requestMnemonic).mockResolvedValue(PHRASE);
    renderGate();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Unlock with your cipher/ })); });
    await waitFor(() => expect(screen.getByTestId('wallet-page')).toBeInTheDocument());

    act(() => { store.state.wallet.address = 'mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6'; store.commit(); });

    await waitFor(() => expect(screen.queryByTestId('wallet-page')).not.toBeInTheDocument());
  });

  test('a different account adopting this device re-seals it', async () => {
    vi.mocked(requestMnemonic).mockResolvedValue(PHRASE);
    renderGate();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Unlock with your cipher/ })); });
    await waitFor(() => expect(screen.getByTestId('wallet-page')).toBeInTheDocument());

    act(() => { store.state.user.id = 'acct-2'; store.commit(); });

    await waitFor(() => expect(screen.queryByTestId('wallet-page')).not.toBeInTheDocument());
  });

  test('"Lock now" seals the wallet again without disconnecting it', async () => {
    vi.mocked(requestMnemonic).mockResolvedValue(PHRASE);
    renderGate();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Unlock with your cipher/ })); });
    await waitFor(() => expect(screen.getByTestId('wallet-page')).toBeInTheDocument());

    act(() => { lockWalletSession(); });

    await waitFor(() => expect(screen.queryByTestId('wallet-page')).not.toBeInTheDocument());
    expect(store.state.wallet.address).toBe(ADDRESS);
    expect(store.state.wallet.pinEncryptedMnemonic).toBe('encrypted-blob');
  });

  test('the connect route stays reachable from the locked panel', () => {
    renderGate();
    fireEvent.click(screen.getByRole('button', { name: /Connect a different wallet/ }));
    expect(navigate).toHaveBeenCalledWith('/wallet/connect');
  });

  // `/wallet/settings` is sealed too, so the seal carries the escape that page
  // used to provide: someone who cannot produce the cipher must still be able to
  // take the keys off a shared device.
  test('the panel offers device removal without the cipher, and names no part of the wallet', async () => {
    renderGate();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Disconnect wallet/ })); });
    expect(screen.getByRole('button', { name: /Yes, disconnect wallet/ })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(ADDRESS);
    expect(store.state.wallet.address).toBe(ADDRESS);
  });
});
