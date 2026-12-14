import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import WalletSwap from './WalletSwap';
import { swapApi } from '../../services/swapApi';
import { sendMallcoinTransfer } from '../../services/mallcoinTx';
import { getParams, listPools, type DexPool } from '../../services/dexApi';
import { requestMnemonic } from '../../services/mnemonicAccess';

const ADDRESS = 'mall1nma8m9jl3e5mscr0rrn93hq43thw7ve6xfee4f';
const POOL = 'mall1faucet0000000000000000000000000000000pool';

vi.mock('../../store/store', () => ({
  store: {
    // Literal, not ADDRESS: vi.mock is hoisted above the const declarations.
    state: {
      wallet: { address: 'mall1nma8m9jl3e5mscr0rrn93hq43thw7ve6xfee4f' },
      balances: { MALL: 10, MLPTS: 40 },
      // The swap spends, so the page consults the transaction gate on mount.
      // kycLevel 2 is the state requireKyc.js and decideTxGate both short-circuit
      // on, which settles the gate without a network read in this file.
      user: { id: 'swap-test-user', authed: true, kycLevel: 2 },
    },
    commit: vi.fn(),
  },
}));

vi.mock('../../components/ui', () => ({
  useStoreVersion: vi.fn(),
  toast: vi.fn(),
  // The real fmtNum rounds to 2dp below 1000; mirroring that here keeps the
  // assertions about rendered figures honest without dragging in the UI kit.
  fmtNum: (n: number) => String(Math.round(n * 100) / 100),
}));

vi.mock('../../components/Tooltip', () => ({ Tooltip: () => null }));
vi.mock('../../services/mnemonicAccess', () => ({ requestMnemonic: vi.fn() }));
vi.mock('../../services/walletApi', () => ({
  walletApi: { getBalance: vi.fn(async () => ({ ok: true, data: { MALL: 0, MLPTS: 43 } })) },
}));
vi.mock('../../services/swapApi', () => ({
  swapApi: { getStatus: vi.fn(), quote: vi.fn(), settle: vi.fn(), records: vi.fn() },
}));
vi.mock('../../services/mallcoinTx', () => ({
  sendMallcoinTransfer: vi.fn(),
  MallcoinTxError: class extends Error {},
}));
vi.mock('../../services/dexApi', () => ({
  listPools: vi.fn(),
  getPool: vi.fn(),
  estimateSwap: vi.fn(),
  getParams: vi.fn(),
}));

const getStatus = vi.mocked(swapApi.getStatus);
const quote = vi.mocked(swapApi.quote);
const settle = vi.mocked(swapApi.settle);
const records = vi.mocked(swapApi.records);
const broadcast = vi.mocked(sendMallcoinTransfer);
const list = vi.mocked(listPools);
const params = vi.mocked(getParams);

const OPEN = { defaultFee: '0.003', minFee: '0.001', maxFee: '0.01', minLiquidity: '1000', maxPoolDrainPercent: 20, paused: false };

/** 3.2 MALL per point, 10% entry spread → 10 MALL buys 2 points. */
function statusOk(over = {}) {
  return {
    ok: true,
    available: true,
    quote_ttl_ms: 600_000,
    spread_bps: 1000,
    rate_scale: 1_000_000,
    limits: { min_mlcns: 1, max_mlcns: 10_000 },
    pool_address: POOL,
    rate: { source: 'market', proposed_rate: 3_200_000, rate_scale: 1_000_000, mlpts_price_kes: 2, mlcns_price_kes: 0.625, min_rate: 580_000, max_rate: 9_000_000, clamped: false },
    mlcns_per_point_chain_rate: 3.2,
    mlcns_per_point_effective: 3.52,
    points_per_mlcns_effective: 0.284091,
    min_mlcns_for_one_point: 3.52,
    fee_bps: 0.97,
    wallet: { address: ADDRESS, available_mlcns: 10, exists: true, can_swap: true },
    ...over,
  };
}

function quoteFixture(over = {}) {
  return {
    ok: true,
    swapId: 'q1',
    mlcns: 9,
    points: 2,
    poolAddress: POOL,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    rate: statusOk().rate,
    spread_bps: 1000,
    mlcns_per_point_quoted: 4.5,
    gross_points_at_chain_rate: 2.8125,
    points_lost_to_spread: 0.8125,
    transfer: { amount_base: 9_000_000, amount_mlcns: 9, fee_base: 87, fee_mlcns: 0.000087, total_debit_mlcns: 9.000087, denom: 'MLCNS' },
    limits: { min_mlcns: 1, max_mlcns: 10_000 },
    wallet: { address: ADDRESS, available_mlcns: 10, exists: true, sufficient: true, total_debit_mlcns: 10.000097 },
    mlcns_for_signature: 9,
    ...over,
  };
}

function recordFixture(over = {}) {
  return {
    _id: 'r1',
    address: ADDRESS,
    mlcns: 10,
    points: 2,
    proposedRate: 3_200_000,
    rateScale: 1_000_000,
    spreadBps: 1000,
    poolAddress: POOL,
    status: 'credited',
    txHash: 'A'.repeat(64),
    blockHeight: 1234,
    creditError: null,
    rejectReason: null,
    expiresAt: new Date(Date.now() - 1000).toISOString(),
    settledAt: new Date('2026-12-05T10:00:00.000Z').toISOString(),
    createdAt: new Date('2026-12-05T09:59:00.000Z').toISOString(),
    ...over,
  };
}

function typeAmount(value: string) {
  fireEvent.change(screen.getByLabelText(/Mallcoin to swap/), { target: { value } });
}

beforeEach(() => {
  vi.clearAllMocks();
  getStatus.mockResolvedValue({ ok: true, data: statusOk() } as never);
  records.mockResolvedValue({ ok: true, data: { ok: true, count: 0, items: [], totals: { mlcns: 0, points: 0 } } } as never);
  quote.mockResolvedValue({ ok: true, data: quoteFixture() } as never);
  settle.mockResolvedValue({ ok: true, data: { ok: true, swapId: 'q1', mlcns: 10, points: 2, pointsBalanceAfter: 42, txHash: 'B'.repeat(64), blockHeight: 5001 } } as never);
  broadcast.mockResolvedValue({ txHash: 'B'.repeat(64), from: ADDRESS, to: POOL, amount: 10, confirmed: true } as never);
  vi.mocked(requestMnemonic).mockResolvedValue('test recovery phrase eleven');
  list.mockResolvedValue([]);
  params.mockResolvedValue(OPEN);
});

afterEach(() => cleanup());

describe('swap — pricing', () => {
  test('shows the rate the holder will actually be paid, not the chain rate alone', async () => {
    render(<WalletSwap navigate={() => {}} />);

    expect(await screen.findByText('Rate you get')).toBeTruthy();
    // 3.52 = 3.2 chain rate grossed up by the 10% entry spread.
    expect(screen.getByText('3.52 MALL')).toBeTruthy();
    expect(screen.getByText('chain rate 3.2 less 10.00%')).toBeTruthy();
  });

  test('refuses to price an amount worth less than one Mallpoint', async () => {
    render(<WalletSwap navigate={() => {}} />);
    typeAmount('2'); // below min_mlcns_for_one_point (3.52)

    expect(await screen.findByText(/At least 3.52 MALL/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Get a quote/ })).toBeDisabled();
    expect(quote).not.toHaveBeenCalled();
  });

  test('counts the transfer fee into the debit, so a full-balance swap is not offered', async () => {
    render(<WalletSwap navigate={() => {}} />);
    typeAmount('10'); // exactly the balance, but the keeper debits amount + fee

    expect(await screen.findByText(/Needs 10\.000097/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Get a quote/ })).toBeDisabled();
  });

  test('Max leaves room for the fee instead of offering a transfer that cannot settle', async () => {
    render(<WalletSwap navigate={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Max' }));

    expect((screen.getByLabelText(/Mallcoin to swap/) as HTMLInputElement).value).toBe('9.999903');
    expect(screen.queryByText(/Needs/)).toBeNull();
  });
});

describe('swap — quote then execute', () => {
  test('presents the locked quote before it asks anyone to sign a transfer', async () => {
    render(<WalletSwap navigate={() => {}} />);
    typeAmount('9');
    fireEvent.click(await screen.findByRole('button', { name: /Get a quote/ }));

    expect(await screen.findByText(/Price locked for/)).toBeTruthy();
    expect(screen.getByText('2 MLPTS')).toBeTruthy();
    expect(screen.getByText('9 MALL')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Confirm swap of 2 Mallpoints/ })).toBeTruthy();
    // Quoting alone must not move anything.
    expect(broadcast).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  test('sends exactly the quoted amount to the quoted pool, then settles with the quote’s own figure', async () => {
    render(<WalletSwap navigate={() => {}} />);
    typeAmount('9');
    fireEvent.click(await screen.findByRole('button', { name: /Get a quote/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Confirm swap of 2 Mallpoints/ }));

    expect(await screen.findByText(/Mallpoints added/)).toBeTruthy();
    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({
      fromAddress: ADDRESS,
      toAddress: POOL,
      amountMlcns: 9,
      memo: 'mallpoints-swap:q1',
    }));
    expect(settle).toHaveBeenCalledWith(expect.objectContaining({
      swapId: 'q1',
      txHash: 'B'.repeat(64),
      mlcnsForSignature: 9,
    }));
  });

  test('executes the quote’s figures, not whatever the form field says', async () => {
    // The server prices and books its own amount; transferring what the input
    // happened to read would leave the transfer unable to match the quote.
    quote.mockResolvedValue({
      ok: true,
      data: quoteFixture({
        mlcns: 8,
        mlcns_for_signature: 8,
        transfer: { amount_base: 8_000_000, amount_mlcns: 8, fee_base: 78, fee_mlcns: 0.000078, total_debit_mlcns: 8.000078, denom: 'MLCNS' },
      }),
    } as never);

    render(<WalletSwap navigate={() => {}} />);
    typeAmount('9');
    fireEvent.click(await screen.findByRole('button', { name: /Get a quote/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Confirm swap of 2 Mallpoints/ }));

    expect(await screen.findByText(/Mallpoints added/)).toBeTruthy();
    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ amountMlcns: 8, toAddress: POOL }));
    expect(settle).toHaveBeenCalledWith(expect.objectContaining({ mlcnsForSignature: 8 }));
  });

  test('a failed credit is retried against the same transfer, never with a second one', async () => {
    settle
      .mockResolvedValueOnce({
        ok: false,
        code: 500,
        serverCode: 'credit_failed',
        error: 'Your 9 MLCNS reached the swap pool and is safe (quote q1), but the Mallpoint credit did not complete.',
      } as never)
      .mockResolvedValueOnce({ ok: true, data: { ok: true, swapId: 'q1', mlcns: 10, points: 2, txHash: 'B'.repeat(64), pointsBalanceAfter: 42 } } as never);

    render(<WalletSwap navigate={() => {}} />);
    typeAmount('9');
    fireEvent.click(await screen.findByRole('button', { name: /Get a quote/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Confirm swap of 2 Mallpoints/ }));

    const retry = await screen.findByRole('button', { name: /Retry the Mallpoint credit/ });
    fireEvent.click(retry);

    expect(await screen.findByText(/Mallpoints added/)).toBeTruthy();
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledTimes(2);
    expect(settle.mock.calls[1][0]).toMatchObject({ swapId: 'q1', txHash: 'B'.repeat(64), mlcnsForSignature: 9 });
  });

  test('a transfer the chain has not indexed yet is re-checked, never re-sent', async () => {
    settle
      .mockResolvedValueOnce({
        ok: false,
        code: 409,
        serverCode: 'transfer_not_found',
        error: 'The chain has not recorded that transfer yet. If you have not sent it, nothing has left your wallet and this quote is still open; if you have, wait for the block and settle again.',
      } as never)
      .mockResolvedValueOnce({ ok: true, data: { ok: true, swapId: 'q1', mlcns: 10, points: 2, txHash: 'B'.repeat(64), pointsBalanceAfter: 42 } } as never);

    render(<WalletSwap navigate={() => {}} />);
    typeAmount('9');
    fireEvent.click(await screen.findByRole('button', { name: /Get a quote/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Confirm swap of 2 Mallpoints/ }));

    // The risk in this state is a second broadcast: the first transfer is already
    // on its way to the pool, so only re-checking that hash is offered.
    expect(screen.queryByRole('button', { name: /Confirm swap/ })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: /Check the chain again for this transfer/ }));

    expect(await screen.findByText(/Mallpoints added/)).toBeTruthy();
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(settle.mock.calls[1][0]).toMatchObject({ swapId: 'q1', txHash: 'B'.repeat(64) });
  });

  test('an expired quote cannot be confirmed, and asks for a new price instead', async () => {
    quote.mockResolvedValue({ ok: true, data: quoteFixture({ expiresAt: new Date(Date.now() - 1000).toISOString() }) } as never);

    render(<WalletSwap navigate={() => {}} />);
    typeAmount('9');
    fireEvent.click(await screen.findByRole('button', { name: /Get a quote/ }));

    expect(await screen.findByText(/This quote expired/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /New quote/ })).toBeDisabled();
    expect(broadcast).not.toHaveBeenCalled();
  });
});

describe('swap — when it is not available', () => {
  test('states the server’s own reason rather than offering a swap that must fail', async () => {
    getStatus.mockResolvedValue({ ok: true, data: statusOk({
      available: false,
      pool_address: undefined,
      reason: 'No swap pool is configured on this deployment: set MALLCOIN_SWAP_POOL_ADDRESS, or make the payout wallet available.',
      code: 'swap_unconfigured',
    }) } as never);

    render(<WalletSwap navigate={() => {}} />);

    expect(await screen.findByText('Swaps are closed right now')).toBeTruthy();
    expect(screen.getByText(/No swap pool is configured/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Get a quote/ })).toBeNull();
  });

  test('a rate that could not be read is never replaced with a guess', async () => {
    getStatus.mockResolvedValue({ ok: true, data: { ok: true, available: false, quote_ttl_ms: 600_000, spread_bps: 1000, rate_scale: 1_000_000, limits: { min_mlcns: 1, max_mlcns: 10_000 }, reason: 'The conversion rate is unavailable', code: 'rate_unavailable' } } as never);

    render(<WalletSwap navigate={() => {}} />);

    expect(await screen.findByText('Swaps are closed right now')).toBeTruthy();
    expect(screen.getByText(/conversion rate is unavailable/)).toBeTruthy();
  });
});

describe('swap — records', () => {
  test('surfaces a swap whose coins arrived but whose credit failed', async () => {
    records.mockResolvedValue({
      ok: true,
      data: {
        ok: true,
        count: 1,
        items: [recordFixture({ status: 'credit_failed', creditError: 'mongo write concern', txHash: 'C'.repeat(64) })],
        totals: { mlcns: 10, points: 2 },
      },
    } as never);

    render(<WalletSwap navigate={() => {}} />);

    expect(await screen.findByText('Coins safe, credit pending')).toBeTruthy();
    expect(screen.getByText('mongo write concern')).toBeTruthy();
    // An unfinished swap must not be counted as completed Mallpoints.
    expect(screen.getByText(/Mallpoints from 0 completed swap/)).toBeTruthy();
  });
});

describe('swap — the on-chain market stays honest', () => {
  test('reports the empty pool set from chain and does not offer a MsgSwap', async () => {
    list.mockResolvedValue([]);

    render(<WalletSwap navigate={() => {}} />);

    // The panel's heading is on screen from the first paint, so it is not a loaded
    // signal: the pool count reads "Reading…" and trading "Checking chain…" until
    // both chain calls answer. Assert on the figures.
    await waitFor(() => {
      expect(screen.getByText('Pools on chain')).toBeTruthy();
      expect(screen.getByText('0')).toBeTruthy();
      expect(screen.getByText('Open')).toBeTruthy();
    });
    expect(screen.queryByText(/mlcoin \/ stake/)).toBeNull();
  });

  test('names a paused module from params instead of implying trading is open', async () => {
    params.mockResolvedValue({ ...OPEN, paused: true });

    render(<WalletSwap navigate={() => {}} />);

    expect(await screen.findByText('Paused by governance')).toBeTruthy();
  });

  test('a pool row that cannot be read is left unstated', async () => {
    params.mockRejectedValue(new Error('chain gateway unavailable'));

    render(<WalletSwap navigate={() => {}} />);

    // "Checking chain…" is what the row says before anything has been read too, so
    // waiting on it alone proves nothing: wait for the pool count to land, which
    // shows the section answered, then state that trading stayed unstated.
    expect(await screen.findByText('0')).toBeTruthy();
    expect(screen.getByText('Checking chain…')).toBeTruthy();
    expect(screen.queryByText('Open')).toBeNull();
  });
});

describe('swap — links that stay in the family', () => {
  test('points the other direction at the conversion screen, which has its own window rules', async () => {
    const navigate = vi.fn();
    render(<WalletSwap navigate={navigate} />);

    fireEvent.click(await screen.findByText('scheduled conversion'));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/wallet/points'));
  });
});
