import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import WalletFlow from './WalletFlow';
import { store } from '../../store/store';
import { authService } from '../../services/auth';
import { captureWalletCredentialRollback, saveWalletCredential } from './credentialSave';
import { clearSessionDraft } from '../../services/sessionDraft';

const PHRASE = 'scheme menu ridge verify spoon insane unable crouch craft danger file myth yoke browse van obvious purse ridge fog cruise zebra rhythm hat crouch';
const ADDRESS = 'mallchain1qwalletwalletwalletwalletwalletxk3';
const owner = {
  id: 'owner-1', email: 'owner@example.test', name: 'Ada Lovelace',
  firstName: 'Ada', lastName: 'Lovelace', verified: true, kycStatus: 'verified',
};

vi.mock('framer-motion', async () => {
  const React = await import('react');
  return {
    motion: {
      div: React.forwardRef<HTMLDivElement, Record<string, unknown>>((props, ref) => {
        const { initial: _initial, animate: _animate, exit: _exit, transition: _transition, ...rest } = props;
        return React.createElement('div', { ...rest, ref });
      }),
    },
    AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
  };
});

vi.mock('./walletGate', () => ({
  useWalletGate: () => ({ gate: { state: 'allowed', allowed: true, blocked: false, message: '', action: null }, refresh: vi.fn() }),
  invalidateWalletGate: vi.fn(),
}));

vi.mock('../../services/auth', () => ({
  authService: {
    requestWalletLinkAuthorization: vi.fn(),
    verifyWalletLinkAuthorization: vi.fn(),
    linkWallet: vi.fn(),
  },
}));

const rollbackCredential = vi.fn(async () => true);

vi.mock('./credentialSave', () => ({
  saveWalletCredential: vi.fn(),
  captureWalletCredentialRollback: vi.fn(() => rollbackCredential),
}));

vi.mock('../../services/wallet', () => ({
  validateMnemonicPhrase: () => ({ valid: true }),
  generateNewMnemonic: () => 'scheme menu ridge verify spoon insane unable crouch craft danger file myth yoke browse van obvious purse ridge fog cruise zebra rhythm hat crouch',
  deriveAddressFromMnemonic: vi.fn().mockResolvedValue({ address: 'mallchain1qwalletwalletwalletwalletwalletxk3' }),
}));

vi.mock('../../components/CipherWall', () => ({
  CipherWall: () => null,
  CipherSetup: ({ onSubmit, busy }: { onSubmit: (secret: string) => void; busy: boolean }) => (
    <button disabled={busy} onClick={() => onSubmit('riverstone19')}>Engrave test cipher</button>
  ),
}));

vi.mock('../../components/ui', () => ({
  useStoreVersion: vi.fn(),
  toast: vi.fn(),
}));

async function importPhrase() {
  render(<WalletFlow navigate={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: /Connect existing wallet/i }));
  fireEvent.click(screen.getByRole('button', { name: /Enter a recovery phrase or key/i }));
  fireEvent.change(screen.getByLabelText(/Recovery phrase/i), { target: { value: PHRASE } });
  fireEvent.change(screen.getByLabelText(/New password for this device/i), { target: { value: 'test-password' } });
  fireEvent.click(screen.getByRole('button', { name: /^Import wallet$/i }));
  await screen.findByRole('heading', { name: /This wallet belongs to another account/i });
}

describe('WalletFlow security and owner authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    clearSessionDraft('walletCreate');
    store.reset();
    vi.mocked(authService.requestWalletLinkAuthorization).mockResolvedValue({
      ok: true, authorizationRequired: true, challengeId: 'challenge-1', owner, expiresAt: '2026-12-07T12:15:00.000Z',
    });
    vi.mocked(authService.verifyWalletLinkAuthorization).mockResolvedValue({ ok: true, approvalToken: 'approval-1' });
    vi.mocked(authService.linkWallet).mockResolvedValue({ ok: true });
    vi.mocked(saveWalletCredential).mockResolvedValue({ ok: true });
  });

  it('shows the owner identity and code challenge before offering security setup', async () => {
    render(<WalletFlow navigate={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Connect existing wallet/i }));
    fireEvent.click(screen.getByRole('button', { name: /Enter a recovery phrase or key/i }));
    fireEvent.change(screen.getByLabelText(/Recovery phrase/i), { target: { value: PHRASE } });
    fireEvent.change(screen.getByLabelText(/New password for this device/i), { target: { value: 'test-password' } });
    fireEvent.click(screen.getByRole('button', { name: /^Import wallet$/i }));

    await screen.findByText('Ada Lovelace');
    expect(screen.getByText('owner@example.test')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: /Choose how to unlock your wallet/i })).toBeNull();
    expect(saveWalletCredential).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/Owner email code/i), { target: { value: 'ab12cd34' } });
    expect((screen.getByLabelText(/Owner email code/i) as HTMLInputElement).value).toBe('AB12CD34');
    fireEvent.click(screen.getByRole('button', { name: /Verify owner code/i }));
    await screen.findByRole('heading', { name: /Choose how to unlock your wallet/i });
    expect(authService.verifyWalletLinkAuthorization).toHaveBeenCalledWith('challenge-1', 'AB12CD34');
  });

  it('uses the chosen PIN and passes the owner approval to the final link', async () => {
    await importPhrase();
    fireEvent.change(screen.getByLabelText(/Owner email code/i), { target: { value: 'AB12CD34' } });
    fireEvent.click(screen.getByRole('button', { name: /Verify owner code/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Use a PIN/i }));
    fireEvent.change(screen.getByLabelText(/^New PIN$/i), { target: { value: '13579246' } });
    fireEvent.change(screen.getByLabelText(/^Confirm PIN$/i), { target: { value: '13579246' } });
    fireEvent.click(screen.getByRole('button', { name: /Save PIN and connect wallet/i }));

    await screen.findByRole('heading', { name: 'Wallet connected' });
    expect(saveWalletCredential).toHaveBeenCalledWith(PHRASE, '13579246', { method: 'pin' });
    expect(authService.linkWallet).toHaveBeenCalledWith(ADDRESS, {
      mnemonic: PHRASE, challengeId: 'challenge-1', approvalToken: 'approval-1',
    });
    expect(store.state.wallet.address).toBe(ADDRESS);
  });

  it('keeps cipher as a choice and saves it under the cipher method', async () => {
    await importPhrase();
    fireEvent.change(screen.getByLabelText(/Owner email code/i), { target: { value: 'AB12CD34' } });
    fireEvent.click(screen.getByRole('button', { name: /Verify owner code/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Use a cipher/i }));
    fireEvent.click(screen.getByRole('button', { name: /Engrave test cipher/i }));

    await screen.findByRole('heading', { name: 'Wallet connected' });
    expect(saveWalletCredential).toHaveBeenCalledWith(PHRASE, 'riverstone19', { method: 'cipher' });
  });

  it('rolls back the local credential and offers a fresh authorization when linking fails', async () => {
    vi.mocked(authService.linkWallet).mockResolvedValue({ ok: false, reason: 'wallet_link_authorization_invalid' });
    vi.mocked(saveWalletCredential).mockImplementation(async () => {
      store.state.wallet.credentials = { pin: { hash: 'unlinked-hash', encryptedMnemonic: 'unlinked-ciphertext' } };
      store.state.wallet.mnemonic = PHRASE;
      return { ok: true };
    });
    await importPhrase();
    fireEvent.change(screen.getByLabelText(/Owner email code/i), { target: { value: 'AB12CD34' } });
    fireEvent.click(screen.getByRole('button', { name: /Verify owner code/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Use a PIN/i }));
    fireEvent.change(screen.getByLabelText(/^New PIN$/i), { target: { value: '13579246' } });
    fireEvent.change(screen.getByLabelText(/^Confirm PIN$/i), { target: { value: '13579246' } });
    fireEvent.click(screen.getByRole('button', { name: /Save PIN and connect wallet/i }));

    await screen.findByText(/unfinished local credential was removed/i);
    expect(rollbackCredential).toHaveBeenCalledTimes(1);
    expect(store.state.wallet.address).toBe('');
    expect(screen.getByRole('button', { name: /Retry wallet connection/i })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Retry wallet connection/i }));
    await waitFor(() => expect(authService.requestWalletLinkAuthorization).toHaveBeenCalledTimes(2));
  });

  it('identifies an unverified owner and does not save a credential or link', async () => {
    vi.mocked(authService.requestWalletLinkAuthorization).mockResolvedValue({
      ok: false, reason: 'wallet_owner_verification_required', owner: { ...owner, verified: false },
    });
    render(<WalletFlow navigate={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Connect existing wallet/i }));
    fireEvent.click(screen.getByRole('button', { name: /Enter a recovery phrase or key/i }));
    fireEvent.change(screen.getByLabelText(/Recovery phrase/i), { target: { value: PHRASE } });
    fireEvent.change(screen.getByLabelText(/New password for this device/i), { target: { value: 'test-password' } });
    fireEvent.click(screen.getByRole('button', { name: /^Import wallet$/i }));

    await screen.findByText(/Both that account and this account must be verified/i);
    expect(screen.getByText('owner@example.test')).toBeTruthy();
    expect(authService.verifyWalletLinkAuthorization).not.toHaveBeenCalled();
    expect(saveWalletCredential).not.toHaveBeenCalled();
    expect(authService.linkWallet).not.toHaveBeenCalled();
    await waitFor(() => expect(store.state.wallet.address).toBe(''));
  });
});
