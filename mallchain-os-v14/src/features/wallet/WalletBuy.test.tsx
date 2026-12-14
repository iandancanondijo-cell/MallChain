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

describe('WalletBuy credit retry', () => {
  beforeEach(() => {
    store.reset();
    vi.clearAllMocks();
    vi.mocked(buyApi.getConfig).mockResolvedValue({ ok: true, data: config });
    store.state.user.authed = true;
    store.state.user.walletAddress = ACCOUNT_WALLET;
    store.state.wallet.address = ACCOUNT_WALLET;
    store.state.wallet.pinEncryptedMnemonic = 'encrypted.mnemonic';
    store.state.wallet.pinHash = '$2b$10$hash';
    store.commit();
  });

  async function startPaidFlow() {
    // ApiResult, not the bare payload: WalletBuy reads reserveRes.data.quoteId
    // and mpesaRes.data.paymentId, so a flat fixture stops the flow at the
    // reserve guard and the poll that triggers the credit never starts.
    vi.mocked(buyApi.reserve).mockResolvedValue({
      ok: true,
      data: {
        ok: true,
        quoteId: 'quote-retry-1',
        mpesaRef: '',
        fiatAmount: 62,
        currency: 'KES',
        providerMode: 'live',
        quote: {
          quoteId: 'quote-retry-1', paymentId: null, walletAddress: ACCOUNT_WALLET, phone: '',
          amountMlcns: 100, amountKes: 62, currency: 'KES', status: 'payment_initiated', reason: null, txHash: null, providerMode: 'live',
        },
      },
    });
    vi.mocked(buyApi.initiateMpesa).mockResolvedValue({
      ok: true,
      data: { ok: true, paymentId: 'pay-retry-1', status: 'payment_initiated', quoteId: 'quote-retry-1', amountKes: 62, amountMlcns: 100 },
    });

    render(<WalletBuy navigate={vi.fn()} />);
    expect(await screen.findByText('Credit to')).toBeInTheDocument();
    const buy = screen.getByRole('button', { name: /Buy Mallcoin/i });
    await waitFor(() => expect(buy).toBeEnabled());
    fireEvent.change(screen.getByPlaceholderText('254712345678'), { target: { value: '254712345678' } });
    fireEvent.click(buy);
  }

  it('a failed credit lands on the retry panel for the SAME quote, never the form', async () => {
    await startPaidFlow();
    vi.mocked(buyApi.getStatus).mockResolvedValue({
      ok: true,
      data: { quoteId: 'quote-retry-1', paymentId: 'pay-retry-1', amountMlcns: 100, amountKes: 62, currency: 'KES', status: 'confirmed', reason: null, txHash: null, providerMode: 'live', walletAddress: null, phone: null },
    });
    vi.mocked(buyApi.credit).mockResolvedValue({ ok: false, error: 'Faucet wallet holds no MLCNS' });

    // POLL_MS is 3000ms, so the first status poll (and thus the credit call)
    // only fires after ~3s — past RTL's default 1s timeout.
    await waitFor(() => expect(buyApi.credit).toHaveBeenCalledWith({ quoteId: 'quote-retry-1' }), { timeout: 6000, interval: 250 });
    expect(await screen.findByText('Payment received — credit pending', {}, { timeout: 6000, interval: 250 })).toBeInTheDocument();
    expect(screen.getByText(/quote-retry-1/)).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('254712345678')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Retry credit/i }));
    await waitFor(() => expect(buyApi.credit).toHaveBeenCalledTimes(2), { timeout: 6000, interval: 250 });
    // The retry must target the same quote — a new reserve would take the payment again.
    expect(buyApi.reserve).toHaveBeenCalledTimes(1);
    expect(buyApi.credit).toHaveBeenLastCalledWith({ quoteId: 'quote-retry-1' });
  }, 15000);

  it('a successful retry reaches the credited state without reserving a new quote', async () => {
    await startPaidFlow();
    const statusRow = (status: string, txHash: string | null) => ({
      ok: true as const,
      data: { quoteId: 'quote-retry-1', paymentId: 'pay-retry-1', amountMlcns: 100, amountKes: 62, currency: 'KES', status, reason: null, txHash, providerMode: 'live', walletAddress: null, phone: null },
    });
    // The first poll has to answer 'confirmed': that is the state that makes the
    // client claim the credit. A fixture that opens on 'credited' would be a
    // payment the backend already credited on its own callback, and the client
    // would correctly never call /credit at all.
    vi.mocked(buyApi.getStatus)
      .mockResolvedValueOnce(statusRow('confirmed', null))
      .mockResolvedValue(statusRow('credited', 'TX1'));
    vi.mocked(buyApi.credit)
      .mockResolvedValueOnce({ ok: false, error: 'boom' })
      .mockResolvedValueOnce({ ok: true, data: { ok: true, success: true, txHash: 'TX1' } });

    await waitFor(() => expect(buyApi.credit).toHaveBeenCalledTimes(1), { timeout: 6000, interval: 250 });
    const retry = await screen.findByRole('button', { name: /Retry credit/i }, {}, { timeout: 6000, interval: 250 });
    fireEvent.click(retry);

    await waitFor(() => expect(screen.getByText('Mallcoin credited')).toBeInTheDocument(), { timeout: 8000, interval: 250 });
    expect(buyApi.credit).toHaveBeenLastCalledWith({ quoteId: 'quote-retry-1' });
    expect(buyApi.reserve).toHaveBeenCalledTimes(1);
  }, 15000);
});
