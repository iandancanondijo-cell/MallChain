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
import { render, screen } from '@testing-library/react';
import QRCode from 'qrcode';
import { WalletSettings } from './WalletSettings';
import { store } from '../store/store';

vi.mock('qrcode', () => ({
  default: { toDataURL: vi.fn().mockResolvedValue('data:image/png;base64,FAKEQR') },
}));
vi.mock('../services/mnemonicAccess', () => ({ requestMnemonic: vi.fn() }));
vi.mock('../features/wallet/DisconnectWalletButton', () => ({ DisconnectWalletButton: () => null }));
vi.mock('../features/wallet/ColdWalletPanel', () => ({ ColdWalletPanel: () => null }));

const ADDRESS = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';

describe('WalletSettings address QR', () => {
  beforeEach(() => {
    store.reset();
    store.state.wallet.address = ADDRESS;
    store.commit();
    vi.mocked(QRCode.toDataURL).mockClear();
    vi.mocked(QRCode.toDataURL).mockResolvedValue('data:image/png;base64,FAKEQR');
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
});
