import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import Economy from './Economy';
import { fmtMoney } from '../../components/ui';
import { economyApi, type EconomyState, type TrackEconomics } from '../../services/economyApi';
import { fetchMarketCap } from '../../services/marketPriceApi';

vi.mock('../../store/hooks', () => ({
  useStoreSlice: () => '',
}));

vi.mock('../../services/economyApi', () => ({
  economyApi: {
    getState: vi.fn(),
    getUserHoldings: vi.fn(),
    getTrackEconomics: vi.fn(),
  },
}));

vi.mock('../../services/marketPriceApi', () => ({
  fetchMarketCap: vi.fn(),
}));

const getState = vi.mocked(economyApi.getState);
const getTrack = vi.mocked(economyApi.getTrackEconomics);
const readCap = vi.mocked(fetchMarketCap);

function stateDoc(): EconomyState {
  return {
    mlcnsPriceKes: 0.62,
    market: { buyPriceKes: 0.62, sellPriceKes: 0.58, midPriceKes: 0.6 },
    pointPriceKes: 2,
    emission: {
      currentMonth: 40,
      phase: 2,
      monthlyCap: 1_500_000,
      dailyLimit: 48_387,
      totalAvailable: 415_500_000,
      totalSupply: 670_000_000,
      circulating: 160_034_000,
      emittedTotal: 120_000,
      emittedTotalScope: 'this month',
      burnedTotal: 41,
      burnRatePercent: '1.0',
      remainingInSchedule: 509_966_000,
      monthsRemaining: 340,
      basis: 'chain',
      unavailableReason: null,
      monthSource: 'chain anchor',
      daysInMonth: 30,
      capsDisagree: false,
    },
    schedule: {
      phaseMonths: 36,
      phases: [{ phase: 1, months: '1-36', monthly: '3,000,000', cumulative: '108,000,000' }],
    },
    conversion: {
      badgeHolders: '15th of each month',
      nonBadge: 'December 27th only',
      rate: '1 MP ≈ 3.23 MLCNS',
      valueRatio: 3.23,
      live: true,
      source: 'oracle',
      clamped: false,
    },
    wallets: null,
    user: null,
    timestamp: '2026-11-28T00:00:00.000Z',
  };
}

function trackDoc(): TrackEconomics {
  return {
    totalSupply: 670_000_000,
    heldByWallets: 100_000,
    unclaimedOnChain: 669_900_000,
    burnedTotal: 41,
    emittedTotal: 120_000,
    emittedTotalScope: 'this month',
    circulating: 160_034_000,
    emissionBasis: 'chain',
    emissionUnavailableReason: null,
    totalWallets: 2,
    heldPercent: '0.01',
    unclaimedPercent: '99.99',
    liquidityPool: null,
    liquidityPoolKes: 0,
    receipts: null,
    mlcnsPriceKes: 0.62,
    timestamp: '2026-11-28T00:00:00.000Z',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  getState.mockResolvedValue({ ok: true, data: stateDoc() } as never);
  getTrack.mockResolvedValue({ ok: true, data: trackDoc() } as never);
  readCap.mockResolvedValue(null);
});

describe('Economy emission provenance and supply figures', () => {
  test('normalizes direct market quotes and ignores the server top-level mid', async () => {
    const outOfBandState = stateDoc();
    outOfBandState.mlcnsPriceKes = 9.99;
    outOfBandState.market = { buyPriceKes: 0.1, sellPriceKes: 1.3, midPriceKes: 9.99 };
    getState.mockResolvedValue({ ok: true, data: outOfBandState } as never);

    render(<Economy />);

    await screen.findByText('MLCNS market price');
    const compact = (text: string | null | undefined) => text?.replace(/\s+/g, ' ').trim();
    expect(compact(document.querySelector('.wallet-hero-num')?.textContent))
      .toBe(compact(fmtMoney(0.745, 'KES')));
    expect(compact(screen.getByText(/Buy/).textContent))
      .toContain(`Buy ${compact(fmtMoney(0.62, 'KES'))}`);
    expect(compact(screen.getByText(/Sell/).textContent))
      .toContain(`Sell ${compact(fmtMoney(0.87, 'KES'))}`);
  });

  test('withholds a configured fallback instead of presenting the floor as live', async () => {
    const fallbackState = stateDoc();
    fallbackState.market = { buyPriceKes: 0.62, sellPriceKes: 0.58, midPriceKes: 0.6, fallback: true };
    getState.mockResolvedValue({ ok: true, data: fallbackState } as never);

    render(<Economy />);

    expect(await screen.findByText('Live price unavailable — configured fallback withheld')).toBeTruthy();
    expect(screen.getByText('Live MLCNS price unavailable')).toBeTruthy();
    expect(document.querySelector('.wallet-hero-num')?.textContent).toBe('Unavailable');
    expect(screen.getByText(/Buy unavailable/)).toBeTruthy();
    expect(screen.getByText(/Sell unavailable/)).toBeTruthy();
  });

  test('labels the monthly counter honestly and uses MLCNS terminology', async () => {
    render(<Economy />);

    expect((await screen.findAllByText('Emitted this month')).length).toBeGreaterThan(0);
    expect(screen.queryByText('Emitted so far')).toBeNull();
    expect(screen.getByText('Chain emission state')).toBeTruthy();
    expect(screen.getByText('Mallpoints → MLCNS conversion')).toBeTruthy();
    expect(screen.queryByText(/\bMALL\b/)).toBeNull();
  });

  test('draws supply progress from circulating supply, not the monthly emission counter', async () => {
    render(<Economy />);
    await screen.findAllByText('Emitted this month');

    fireEvent.click(screen.getByRole('button', { name: /Track Economics/ }));

    expect(await screen.findByText(/160\.03M \/ 670M MLCNS/)).toBeTruthy();
    const progress = screen.getByTestId('circulating-supply-progress');
    expect(progress.style.width).toBe(`${(160_034_000 / 670_000_000) * 100}%`);
    expect(screen.getByText(/Emitted this month: 120k MLCNS/)).toBeTruthy();
    expect(screen.queryByText('Emission progress')).toBeNull();
  });

  test('labels schedule fallback and refuses to invent circulation or burn values', async () => {
    const fallbackState = stateDoc();
    fallbackState.emission = {
      ...fallbackState.emission,
      circulating: null,
      emittedTotal: null,
      burnedTotal: null,
      remainingInSchedule: null,
      monthsRemaining: null,
      basis: 'schedule',
      unavailableReason: 'connect ECONNREFUSED 127.0.0.1:1317',
    };
    const fallbackTrack = trackDoc();
    fallbackTrack.circulating = null;
    fallbackTrack.emittedTotal = null;
    fallbackTrack.burnedTotal = null;
    fallbackTrack.emissionBasis = 'schedule';
    fallbackTrack.emissionUnavailableReason = 'connect ECONNREFUSED 127.0.0.1:1317';
    getState.mockResolvedValue({ ok: true, data: fallbackState } as never);
    getTrack.mockResolvedValue({ ok: true, data: fallbackTrack } as never);

    render(<Economy />);

    expect(await screen.findByText('Schedule fallback — not a chain reading')).toBeTruthy();
    expect(screen.getByText(/ECONNREFUSED/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Track Economics/ }));
    expect(await screen.findByText(/Circulating supply unavailable/)).toBeTruthy();
    expect(screen.queryByTestId('circulating-supply-progress')).toBeNull();
  });
});
