/**
 * Component-level test for the cash-out review screen — the "enable vivid
 * calculations before accepting" requirement.
 *
 * What this pins down is the part a backend test can't: that the numbers the
 * user is shown come from the server breakdown (including the mlcoin transfer
 * fee charged on TOP of the amount, which used to be invisible until the
 * signed tx failed on-chain), that signing is impossible without an explicit
 * acknowledgment of those numbers, and that a rejection the chain would have
 * produced is surfaced before anything is signed.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import WalletWithdraw from './WalletWithdraw';
import { store } from '../../store/store';
import { buyApi, type SellQuote } from '../../services/buyApi';
import { buildSignedTxBytes } from '../../services/mallcoinTx';
import { requestMnemonic } from '../../services/mnemonicAccess';
import { useLivePrice } from '../../hooks/useLivePrice';

vi.mock('../../services/mallcoinTx', () => ({
  buildSignedTxBytes: vi.fn(),
  MallcoinTxError: class MallcoinTxError extends Error {},
}));
vi.mock('../../services/mnemonicAccess', () => ({ requestMnemonic: vi.fn() }));
vi.mock('../../hooks/useLivePrice', () => ({ useLivePrice: vi.fn(() => ({ sellKes: 0.58 })) }));
vi.mock('../../services/buyApi', () => ({
  buyApi: { getConfig: vi.fn(), sellPreview: vi.fn(), sellQuote: vi.fn(), sell: vi.fn(), getSellStatus: vi.fn(), resign: vi.fn() },
}));

const SELLER = 'mall1fgfc4hdtsdy59jqgswu3d4jpvnx6cn8zxewqa5';
const MNEMONIC = Array(12).fill('abandon').join(' ');

/** Exactly the shape POST /api/buy/sell/quote returns (verified live 2026-11-08). */
function quote(overrides: Partial<SellQuote> = {}): SellQuote {
  return {
    ok: true,
    amount: 1000,
    sellPriceKes: 0.58,
    grossKes: 580,
    transferFeeMlcns: 0.0097,
    transferFeeUnits: '9700',
    transferFeePercent: '0.00097',
    totalMlcnsDebited: 1000.0097,
    gasFeeStake: '≈ 1,000 stake',
    providerFeeKes: 0,
    netKes: 580,
    settlementCurrency: 'KES',
    sellerAddress: SELLER,
    wallet: {
      address: SELLER,
      balanceMlcns: 90000000,
      lockedMlcns: 0,
      availableMlcns: 90000000,
      maxSellableMlcns: 89999127.008469,
      transferable: true,
      unlockTime: null,
    },
    exceedsBalance: false,
    estimatedKes: 580,
    payoutConfigured: true,
    note: '',
    minimum: { ok: true, minimumKes: 350, shortfallKes: null },
    rateLimit: { ok: true, count: 0, limit: 3, nextAvailableAt: null },
    aml: { required: false, thresholdKes: 2500, reviewStatus: 'none', walletLinked: true, ok: true, reviewId: null },
    burn: { burnPercentage: 30, burnAmount: 300, treasuryAmount: 700, source: 'policy' },
    burnPercentage: 30,
    burnAmount: 300,
    treasuryAmount: 700,
    liquidity: { ok: true, reserveKes: 100000, error: null, wouldQueue: false },
    settlement: { mode: 'instant', label: 'Paid out to M-Pesa as soon as the signed transaction lands' },
    breakdown: [
      { key: 'rate', label: 'Sell price', value: '0.58 KES / MLCNS' },
      { key: 'send', label: 'MLCNS you sell', value: '1000.00 MLCNS' },
      { key: 'fee', label: 'On-chain transfer fee', value: '− 0.009700 MLCNS', note: '0.00097% of the amount, charged on top by the mlcoin module' },
      { key: 'debited', label: 'Total taken from your wallet', value: '1000.009700 MLCNS', emphasise: true },
      { key: 'net', label: 'You receive', value: '580.00 KES', emphasise: true },
    ],
    fingerprint: '22b5dcde89ce67ee4e902a33b2347965',
    generatedAt: new Date().toISOString(),
    quoteId: '4b3250b29e7edf050159a9bef47c0f16',
    quoteExpiresInSeconds: 180,
    ...overrides,
  } as SellQuote;
}

function fillFormAndReview() {
  fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '1000' } });
  fireEvent.change(screen.getByPlaceholderText('254712345678'), { target: { value: '254708199147' } });
  fireEvent.click(screen.getByRole('button', { name: /Calculate cash-out/i }));
}

describe('WalletWithdraw — review before accepting', () => {
  beforeEach(() => {
    store.reset();
    vi.restoreAllMocks();
    store.state.wallet.address = SELLER;
    store.state.wallet.pinEncryptedMnemonic = 'encrypted-blob';
    store.state.balances.MALL = 90000000;
    store.commit();

    vi.mocked(useLivePrice).mockReturnValue({ sellKes: 0.58 } as never);
    vi.mocked(requestMnemonic).mockResolvedValue(MNEMONIC);
    vi.mocked(buildSignedTxBytes).mockResolvedValue('QUFUWQ==');
    vi.mocked(buyApi.getConfig).mockResolvedValue({
      ok: true,
      data: {
        ok: true, provider: 'safaricom', providerMode: 'live',
        configured: { stkPush: true, b2cPayout: true },
        rates: { buyPriceKes: 0.62, sellPriceKes: 0.58 },
        directBuy: { locked: false, thresholdKes: 500000, reserveKes: 62 },
        chainSettlement: { buyCreditRoute: '', withdrawSellRoute: '', cashoutReceiverAddress: 'mall1cashout' },
      },
    } as never);
    vi.mocked(buyApi.sellPreview).mockResolvedValue({ ok: true, data: quote() } as never);
    vi.mocked(buyApi.sellQuote).mockResolvedValue({ ok: true, data: quote() } as never);
    vi.mocked(buyApi.sell).mockResolvedValue({ ok: true, data: { saleId: 's1', withdrawalId: 'w1' } } as never);
  });

  test('shows the server arithmetic including the fee charged on top of the amount', async () => {
    render(<WalletWithdraw />);
    await waitFor(() => expect(buyApi.getConfig).toHaveBeenCalled());
    fillFormAndReview();

    await waitFor(() => expect(screen.getByText('Total taken from your wallet')).toBeInTheDocument());
    // The rows are rendered verbatim from the breakdown, fee included.
    expect(screen.getByText('− 0.009700 MLCNS')).toBeInTheDocument();
    // …and the debit/net figures also appear in the acknowledgment sentence,
    // so each is on screen twice by design.
    expect(screen.getAllByText('1000.009700 MLCNS').length).toBeGreaterThan(0);
    expect(screen.getAllByText('580.00 KES').length).toBeGreaterThan(0);
    expect(buyApi.sellQuote).toHaveBeenCalledWith(1000, SELLER);
    // Fresh numbers must present as valid immediately, not as an expired quote
    // (which would render "Recalculate" instead of the sign button).
    expect(await screen.findByRole('button', { name: /Sign & submit cash-out/i })).toBeInTheDocument();
  });

  test('cannot sign until the calculation has been acknowledged', async () => {
    render(<WalletWithdraw />);
    await waitFor(() => expect(buyApi.getConfig).toHaveBeenCalled());
    fillFormAndReview();

    const sign = await screen.findByRole('button', { name: /Sign & submit cash-out/i });
    expect(sign).toBeDisabled();
    expect(buildSignedTxBytes).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(sign).toBeEnabled());
    fireEvent.click(sign);

    await waitFor(() => expect(buildSignedTxBytes).toHaveBeenCalled());
    // The submission carries the quote the numbers on screen came from.
    expect(buyApi.sell).toHaveBeenCalledWith(expect.objectContaining({ amount: 1000, quoteId: '4b3250b29e7edf050159a9bef47c0f16' }));
  });

  test('a wallet the chain would refuse never reaches signing', async () => {
    vi.mocked(buyApi.sellQuote).mockResolvedValue({
      ok: false,
      code: 409,
      serverCode: 'wallet_locked',
      error: 'This wallet still holds vesting-locked MLCNS…',
      details: { ...quote().wallet!, lockedMlcns: 160000000, transferable: false },
    } as never);

    render(<WalletWithdraw />);
    await waitFor(() => expect(buyApi.getConfig).toHaveBeenCalled());
    fillFormAndReview();

    expect(await screen.findByText(/refuses every transfer out of a locked wallet/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Sign & submit cash-out/i })).not.toBeInTheDocument();
    expect(buildSignedTxBytes).not.toHaveBeenCalled();
  });

  test('Max fills the largest amount the chain can actually move', async () => {
    render(<WalletWithdraw />);
    await waitFor(() => expect(buyApi.sellPreview).toHaveBeenCalled());

    const input = screen.getByPlaceholderText('0.00') as HTMLInputElement;
    fireEvent.click(screen.getByRole('button', { name: /^Max$/ }));
    await waitFor(() => expect(input.value).toBe(String(quote().wallet!.maxSellableMlcns)));
  });

  test('an over-balance amount is rejected with the real maximum, not a silent on-chain failure', async () => {
    vi.mocked(buyApi.sellQuote).mockResolvedValueOnce({
      ok: false,
      code: 400,
      serverCode: 'exceeds_available_balance',
      error: 'That amount plus its transfer fee is more than this wallet can send. The largest cash-out right now is 77136.358512 MLCNS.',
      details: { ...quote().wallet!, balanceMlcns: 77137.106734, maxSellableMlcns: 77136.358512 },
    } as never);

    render(<WalletWithdraw />);
    await waitFor(() => expect(buyApi.getConfig).toHaveBeenCalled());
    fillFormAndReview();

    const msg = await screen.findByText(/largest cash-out right now/i);
    expect(msg).toBeInTheDocument();
    expect(msg.textContent).toContain('77136.358512');
    expect(screen.queryByRole('button', { name: /Sign & submit/i })).not.toBeInTheDocument();
  });

  test('a stale quote at submit time is recomputed and must be acknowledged again', async () => {
    vi.mocked(buyApi.sell)
      .mockResolvedValueOnce({ ok: false, code: 409, serverCode: 'quote_stale', error: 'The on-chain price or pool state moved since you reviewed this cash-out.' } as never)
      .mockResolvedValueOnce({ ok: true, data: { saleId: 's2', withdrawalId: 'w2' } } as never);
    // The re-quote returns fresh numbers under a new id.
    vi.mocked(buyApi.sellQuote).mockResolvedValue({ ok: true, data: quote({ fingerprint: 'ffff', quoteId: 'newnewnewnewnewnewnewnewnewnew1' }) } as never);

    render(<WalletWithdraw />);
    await waitFor(() => expect(buyApi.getConfig).toHaveBeenCalled());
    fillFormAndReview();

    const sign = await screen.findByRole('button', { name: /Sign & submit cash-out/i });
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(sign).toBeEnabled());
    fireEvent.click(sign);

    // Acknowledgment is cleared by the fresh numbers, so signing needs a new tick.
    await waitFor(() => expect(screen.getByRole('checkbox')).not.toBeChecked());
    expect(sign).toBeDisabled();
    expect(vi.mocked(buyApi.sellQuote)).toHaveBeenCalledTimes(2);
  });
});
