import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import WalletBuy from './WalletBuy';
import WalletWithdraw from './WalletWithdraw';
import { buyApi } from '../../services/buyApi';
import { useLivePrice } from '../../hooks/useLivePrice';
import { toast } from '../../components/ui';

vi.mock('../../store/store', () => ({
  store: {
    getServerLinkedAddress: () => 'mall1nma8m9jl3e5mscr0rrn93hq43thw7ve6xfee4f',
    hasLocalWalletKeys: () => true,
    state: {
      user: { walletAddress: 'mall1nma8m9jl3e5mscr0rrn93hq43thw7ve6xfee4f' },
      wallet: { address: 'mall1nma8m9jl3e5mscr0rrn93hq43thw7ve6xfee4f' },
      balances: { MALL: 100 },
    },
  },
}));

vi.mock('../../components/ui', () => ({
  useStoreVersion: vi.fn(),
  toast: vi.fn(),
  fmtMoney: (value: number) => String(value),
}));

vi.mock('../../services/buyApi', () => ({
  buyApi: {
    getConfig: vi.fn(),
    sellPreview: vi.fn(),
  },
}));

vi.mock('../../hooks/useLivePrice', () => ({
  useLivePrice: vi.fn(),
}));

const getConfig = vi.mocked(buyApi.getConfig);
const livePrice = vi.mocked(useLivePrice);

function config(rates: { buyPriceKes: number; sellPriceKes: number; fallback: boolean; source: string }) {
  return {
    rates,
    configured: { stkPush: true, b2cPayout: true },
    directBuy: { locked: false, thresholdKes: 1000, reserveKes: 2000 },
    chainSettlement: {
      buyCreditRoute: '/api/buy/credit',
      withdrawSellRoute: '/api/buy/sell',
      cashoutReceiverAddress: 'mall1receiver',
    },
  } as never;
}

function configResponse(rates: Parameters<typeof config>[0]) {
  return { ok: true as const, data: config(rates) };
}

function unavailableLivePrice() {
  livePrice.mockReturnValue({
    buyKes: null,
    sellKes: null,
    midKes: null,
    pointPriceKes: 2,
    conversionRate: null,
    loading: false,
    error: false,
    estimating: true,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  unavailableLivePrice();
});

afterEach(() => cleanup());

describe('wallet price provenance', () => {
  test('buy withholds a fallback rate and disables the purchase action', async () => {
    getConfig.mockResolvedValue(configResponse({
      buyPriceKes: 0.62,
      sellPriceKes: 0.58,
      fallback: true,
      source: 'configured-default',
    }));

    render(<WalletBuy navigate={() => {}} />);

    expect(await screen.findByText(/Live buy rate unavailable/)).toBeTruthy();
    expect(screen.getByText('Live rate unavailable')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Buy Mallcoin/ })).toBeDisabled();
    expect(screen.queryByText(/0\.62 KES \/ MALL/)).toBeNull();
  });

  test('buy enables the action only for an explicit on-chain quote', async () => {
    getConfig.mockResolvedValue(configResponse({
      buyPriceKes: 0.72,
      sellPriceKes: 0.7,
      fallback: false,
      source: 'onchain',
    }));

    render(<WalletBuy navigate={() => {}} />);

    expect(await screen.findByText('Rate ≈ 0.72 KES / MALL')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Buy Mallcoin/ })).toBeEnabled();
  });

  test('withdraw withholds a fallback rate and disables cash-out review', async () => {
    getConfig.mockResolvedValue(configResponse({
      buyPriceKes: 0.62,
      sellPriceKes: 0.58,
      fallback: true,
      source: 'configured-default',
    }));

    render(<WalletWithdraw />);

    expect(await screen.findByText(/Live sell rate unavailable/)).toBeTruthy();
    expect(screen.getByText('Live rate unavailable')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Review cash-out/ })).toBeDisabled();
    expect(screen.queryByText(/0\.58 KES \/ MALL/)).toBeNull();
  });

  test('withdraw shows a verified chain rate without inventing one from null', async () => {
    getConfig.mockResolvedValue(configResponse({
      buyPriceKes: 0.72,
      sellPriceKes: 0.7,
      fallback: false,
      source: 'onchain',
    }));

    render(<WalletWithdraw />);

    expect(await screen.findByText(/Rate ≈ 0\.70 KES \/ MALL/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Review cash-out/ })).toBeEnabled();
  });

  // Withdrawals can be entered in either unit; the other side is computed from
  // the SAME verified rate /sell will quote, so the number shown is not a
  // separate guess.
  test('withdraw converts a KES amount to MALL at the verified sell rate', async () => {
    getConfig.mockResolvedValue(configResponse({
      buyPriceKes: 0.8,
      sellPriceKes: 0.8,
      fallback: false,
      source: 'onchain',
    }));

    render(<WalletWithdraw />);

    fireEvent.click(await screen.findByRole('button', { name: 'KES' }));
    const input = screen.getByLabelText(/Amount \(KES\)/) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '400' } });

    expect(screen.getByText(/≈ 500 MALL at 0\.80 KES \/ MALL/)).toBeTruthy();
  });

  // The balance is held in MALL, so a KES figure that crosses it must be
  // refused before any quote is requested — and the refusal explains the
  // conversion rather than quoting a MALL number the user never typed.
  test('a KES amount above the MALL balance is refused before a quote', async () => {
    getConfig.mockResolvedValue(configResponse({
      buyPriceKes: 0.8,
      sellPriceKes: 0.8,
      fallback: false,
      source: 'onchain',
    }));

    render(<WalletWithdraw />);

    fireEvent.click(await screen.findByRole('button', { name: 'KES' }));
    fireEvent.change(screen.getByLabelText(/Amount \(KES\)/), { target: { value: '400' } });
    fireEvent.change(screen.getByPlaceholderText('254712345678'), { target: { value: '254712345678' } });
    fireEvent.click(screen.getByRole('button', { name: /Review cash-out/ }));

    expect(vi.mocked(toast)).toHaveBeenCalledWith(
      expect.stringMatching(/That is 500 MALL — you have 100 MALL/),
      false
    );
    expect(buyApi.sellPreview).not.toHaveBeenCalled();
  });
});
