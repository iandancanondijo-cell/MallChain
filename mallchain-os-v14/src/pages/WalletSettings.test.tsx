/**
 * The address code on the wallet settings card.
 *
 * It used to print the bare bech32 string, which a phone camera resolves to
 * text — no browser, no app, nothing to open. The code here has to behave like
 * every other Mallchain code: an absolute public URL whose hash names the send
 * screen with this wallet as the recipient. The raw address stays on the page
 * for the case where the payer wants to paste it into another wallet.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import QRCode from 'qrcode';
import { WalletSettings } from './WalletSettings';
import { store } from '../store/store';
import { linkedWalletsApi } from '../services/linkedWalletsApi';
import { deriveAddressFromMnemonic, validateMnemonicPhrase } from '../services/wallet';

vi.mock('qrcode', () => ({
  default: { toDataURL: vi.fn().mockResolvedValue('data:image/png;base64,FAKEQR') },
}));
vi.mock('../services/mnemonicAccess', () => ({ requestMnemonic: vi.fn() }));
vi.mock('../features/wallet/DisconnectWalletButton', () => ({ DisconnectWalletButton: () => null }));
vi.mock('../features/wallet/ColdWalletPanel', () => ({ ColdWalletPanel: () => null }));
vi.mock('../services/linkedWalletsApi', () => ({
  linkedWalletsApi: { list: vi.fn(), add: vi.fn(), remove: vi.fn() },
}));
vi.mock('../services/wallet', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/wallet')>();
  return {
    ...actual,
    deriveAddressFromMnemonic: vi.fn(),
    validateMnemonicPhrase: vi.fn(),
  };
});

const ADDRESS = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
const SECOND = 'mall1q8m2n9v3k7x5c4d2p6r8t9w3y5z7a4b6c8d9e0f';

describe('WalletSettings address QR', () => {
  beforeEach(() => {
    store.reset();
    store.state.wallet.address = ADDRESS;
    store.commit();
    vi.mocked(QRCode.toDataURL).mockClear();
    vi.mocked(QRCode.toDataURL).mockResolvedValue('data:image/png;base64,FAKEQR');
    vi.mocked(linkedWalletsApi.list).mockReset();
    vi.mocked(linkedWalletsApi.list).mockResolvedValue({
      ok: true,
      data: { primary: { address: ADDRESS, linkedAt: null }, wallets: [], limit: 5 },
    } as never);
    vi.mocked(linkedWalletsApi.add).mockReset();
    vi.mocked(linkedWalletsApi.remove).mockReset();
  });

  test('the code is a public browser link to this wallet, not the address alone', async () => {
    render(<WalletSettings />);

    const img = await screen.findByRole('img', { name: /opens Mallchain in a browser/i });
    expect(img).toHaveAttribute('src', 'data:image/png;base64,FAKEQR');
    expect(QRCode.toDataURL).toHaveBeenCalledWith(`https://mallchain.network/#/wallet/send?to=${ADDRESS}`, {
      width: 140,
      margin: 1,
    });
  });

  test('the wallet address is still printed for a payer using another app', async () => {
    render(<WalletSettings />);
    await screen.findByRole('img');
    expect(screen.getByText(ADDRESS)).toBeInTheDocument();
  });

  test('lists linked wallets and removes one', async () => {
    vi.mocked(linkedWalletsApi.list).mockResolvedValue({
      ok: true,
      data: {
        primary: { address: ADDRESS, linkedAt: null },
        wallets: [{ address: SECOND, label: 'Savings', linkedAt: '2026-12-14T00:00:00.000Z' }],
        limit: 5,
      },
    } as never);
    vi.mocked(linkedWalletsApi.remove).mockResolvedValue({ ok: true, data: { ok: true, address: SECOND } } as never);
    render(<WalletSettings />);

    expect(await screen.findByText('Savings')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(linkedWalletsApi.remove).toHaveBeenCalledWith(SECOND));
  });

  test('imports an additional wallet by signing proof locally', async () => {
    vi.mocked(validateMnemonicPhrase).mockReturnValue({ valid: true } as never);
    vi.mocked(deriveAddressFromMnemonic).mockResolvedValue({ address: SECOND } as never);
    vi.mocked(linkedWalletsApi.add).mockResolvedValue({
      ok: true,
      data: { ok: true, wallet: { address: SECOND, label: 'Savings', linkedAt: null } },
    } as never);
    render(<WalletSettings />);
    await waitFor(() => expect(linkedWalletsApi.list).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('button', { name: '+ Import Wallet' }));
    fireEvent.change(screen.getByPlaceholderText(/24-word recovery phrase/i), { target: { value: 'one two three' } });
    fireEvent.change(screen.getByPlaceholderText(/Savings wallet/i), { target: { value: 'Savings' } });
    fireEvent.click(screen.getByRole('button', { name: 'Link wallet' }));

    await waitFor(() => expect(linkedWalletsApi.add).toHaveBeenCalledWith({
      address: SECOND,
      mnemonic: 'one two three',
      label: 'Savings',
    }));
  });
});
