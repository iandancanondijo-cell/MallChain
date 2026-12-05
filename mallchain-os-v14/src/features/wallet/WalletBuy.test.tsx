import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import WalletBuy from './WalletBuy';
import { store } from '../../store/store';
import { buyApi, type BuyConfig } from '../../services/buyApi';

vi.mock('../../services/buyApi', () => ({
  buyApi: {
    getConfig: vi.fn(),
    reserve: vi.fn(),
    initiateMpesa: vi.fn(),
    getStatus: vi.fn(),
    credit: vi.fn(),
  },
}));

vi.mock('../../hooks/useLivePrice', () => ({
  useLivePrice: () => ({ buyKes: 0.62, loading: false, error: false, estimating: false }),
}));

const ACCOUNT_WALLET = 'mall1accountwalletaddressxxxxxxxxxxxxxxxxx';

const config: BuyConfig = {
  ok: true,
  provider: 'mpesa',
  providerMode: 'live',
  configured: { stkPush: true, b2cPayout: false },
  rates: { buyPriceKes: 0.62, sellPriceKes: 0.58, fallback: false, source: 'onchain' },
  directBuy: { locked: false, thresholdKes: 100000, reserveKes: 1000 },
  chainSettlement: {
    buyCreditRoute: 'buy',
    withdrawSellRoute: 'sell',
    cashoutReceiverAddress: null,
  },
};

describe('WalletBuy wallet gating', () => {
  beforeEach(() => {
    store.reset();
    vi.clearAllMocks();
    vi.mocked(buyApi.getConfig).mockResolvedValue({ ok: true, data: config });
    vi.mocked(buyApi.reserve).mockResolvedValue({ ok: false, error: 'stop after destination assertion' });
  });

  it('requires an account-linked wallet before showing the payment form', async () => {
    const navigate = vi.fn();
    await act(async () => {
      render(<WalletBuy navigate={navigate} />);
    });

    expect(screen.getByText('No account wallet linked')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('254712345678')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Connect a wallet' }));
    expect(navigate).toHaveBeenCalledWith('/wallet/connect');
    expect(buyApi.reserve).not.toHaveBeenCalled();
  });

  it('refuses to fund a wallet this device cannot sign for', async () => {
    store.state.user.authed = true;
    store.state.user.walletAddress = ACCOUNT_WALLET;
    store.state.wallet.address = '';
    store.commit();

    const navigate = vi.fn();
    render(<WalletBuy navigate={navigate} />);

    expect(await screen.findByText('Read-only on this device')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('254712345678')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Connect this device' }));
    expect(navigate).toHaveBeenCalledWith('/wallet/connect');
    expect(buyApi.reserve).not.toHaveBeenCalled();
  });

  it('credits the account-linked wallet when this device holds its keys', async () => {
    store.state.user.authed = true;
    store.state.user.walletAddress = ACCOUNT_WALLET;
    store.state.wallet.address = ACCOUNT_WALLET;
    store.state.wallet.pinEncryptedMnemonic = 'encrypted.mnemonic';
    store.state.wallet.pinHash = '$2b$10$hash';
    store.commit();

    render(<WalletBuy navigate={vi.fn()} />);

    expect(await screen.findByText('Credit to')).toBeInTheDocument();
    expect(screen.getByTitle(ACCOUNT_WALLET)).toHaveTextContent('mall1accou…xxxxxx');
    const buy = screen.getByRole('button', { name: /Buy Mallcoin/i });
    await waitFor(() => expect(buy).toBeEnabled());
    fireEvent.change(screen.getByPlaceholderText('254712345678'), { target: { value: '254712345678' } });
    fireEvent.click(buy);

    await waitFor(() => expect(buyApi.reserve).toHaveBeenCalledWith(expect.objectContaining({
      walletAddress: ACCOUNT_WALLET,
      phone: '254712345678',
      amount: 100,
    })));
    expect(buyApi.initiateMpesa).not.toHaveBeenCalled();
  });
});
