/**
 * One cipher answer per sign-in, not one per page.
 *
 * The reported bug: sign in and the app asks for the cipher to link the wallet
 * to the account (services/auth.ts linkWallet). Enter it — the wallet is now
 * "connected". Walk down to Wallet Overview and the same secret is demanded
 * again by WalletUnlockGate. Both paths call requestMnemonic(); only the gate's
 * own button recorded the unlock, so the proof the sign-in flow had just
 * obtained counted for nothing.
 *
 * These run the real mnemonicAccess + walletUnlock against a stand-in cipher
 * wall, because stubbing requestMnemonic is exactly what hid the bug: the
 * production defect lives in what happens *after* the phrase is produced.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import WalletUnlockGate from '../components/WalletUnlockGate';
import { store } from '../store/store';
import { mnemonicRequestBus, requestMnemonic, type MnemonicRequest } from './mnemonicAccess';
import { __resetWalletUnlock, isWalletUnlocked } from './walletUnlock';

const ADDRESS = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
const OTHER = 'mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6';
const PHRASE = Array(12).fill('abandon').join(' ');

/** Stands in for <CipherChallengeHost/>: answers the wall without a UI. */
function mountCipherWall(answer: string | null): () => void {
  const host = (req: MnemonicRequest) => req.resolve(answer);
  mnemonicRequestBus.listeners.add(host);
  return () => mnemonicRequestBus.listeners.delete(host);
}

function renderGate() {
  return render(
    <WalletUnlockGate navigate={vi.fn()}>
      <div data-testid="wallet-page">
        <span className="wo-address-text">{store.state.wallet.address}</span>
      </div>
    </WalletUnlockGate>,
  );
}

/** What services/auth.ts linkWallet does at sign-in: prove the phrase. */
async function signInProducesPhrase(): Promise<void> {
  await act(async () => {
    // The same purpose auth.ts declares. A sign-in link is not a transaction: the
    // server gates it with its own narrower rule, so an owner who has not verified
    // must still be able to restore their own address — and the transaction gate
    // this file is not about stays out of the way.
    await requestMnemonic({ purpose: 'wallet_link' });
  });
}

describe('the wallet opens once for the sign-in cipher', () => {
  let unmountWall: (() => void) | null = null;

  beforeEach(() => {
    store.reset();
    __resetWalletUnlock();
    store.state.user.id = 'acct-1';
    store.state.wallet.address = ADDRESS;
    store.state.wallet.pinEncryptedMnemonic = 'encrypted-blob';
    store.commit();
  });

  afterEach(() => {
    unmountWall?.();
    unmountWall = null;
  });

  test('a cipher entered at sign-in opens the wallet — no second prompt on Overview', async () => {
    unmountWall = mountCipherWall(PHRASE);
    renderGate();
    expect(screen.queryByTestId('wallet-page')).not.toBeInTheDocument();

    await signInProducesPhrase();

    await waitFor(() => expect(screen.getByTestId('wallet-page')).toBeInTheDocument());
    expect(screen.getByText(ADDRESS)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Unlock with your cipher/ })).not.toBeInTheDocument();
  });

  test('a cancelled cipher at sign-in still leaves the wallet sealed', async () => {
    unmountWall = mountCipherWall(null);
    renderGate();

    await signInProducesPhrase();

    expect(screen.queryByTestId('wallet-page')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Unlock with your cipher/ })).toBeInTheDocument();
    expect(isWalletUnlocked()).toBe(false);
  });

  // The whole point is fewer prompts, so a later cancelled request must not
  // undo a proof this tab already made.
  test('a later cancelled action does not re-seal what the sign-in cipher opened', async () => {
    unmountWall = mountCipherWall(PHRASE);
    renderGate();
    await signInProducesPhrase();
    await waitFor(() => expect(screen.getByTestId('wallet-page')).toBeInTheDocument());

    unmountWall();
    unmountWall = mountCipherWall(null);
    await signInProducesPhrase();

    expect(screen.getByTestId('wallet-page')).toBeInTheDocument();
  });

  // Widening the unlock must not outlive the binding it was recorded against.
  test('the sign-in unlock is still bound to its account: another account re-seals', async () => {
    unmountWall = mountCipherWall(PHRASE);
    renderGate();
    await signInProducesPhrase();
    await waitFor(() => expect(screen.getByTestId('wallet-page')).toBeInTheDocument());

    act(() => {
      store.state.user.id = 'acct-2';
      store.commit();
    });

    await waitFor(() => expect(screen.queryByTestId('wallet-page')).not.toBeInTheDocument());
    expect(isWalletUnlocked()).toBe(false);
  });

  test('a swapped wallet re-seals even when the phrase was produced without the gate', async () => {
    unmountWall = mountCipherWall(PHRASE);
    renderGate();
    await signInProducesPhrase();
    await waitFor(() => expect(screen.getByTestId('wallet-page')).toBeInTheDocument());

    act(() => {
      store.state.wallet.address = OTHER;
      store.commit();
    });

    await waitFor(() => expect(screen.queryByTestId('wallet-page')).not.toBeInTheDocument());
  });
});
