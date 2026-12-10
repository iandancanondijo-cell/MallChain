/**
 * Economy / tokenomics API — wraps GET /api/economy/state
 * (backend/src/routes/economy.js), which bundles the emission schedule,
 * supply/burn stats, MLCNS market price, Mallpoints conversion window, and
 * treasury wallet balances in one real (not fabricated) response.
 */
import { api } from './api';
import { normalizeBuyPriceKes, normalizeMarketPrices } from './marketPrice';

export interface EconomyMarket {
  buyPriceKes: number;
  sellPriceKes: number;
  midPriceKes: number;
  /** The feed's honesty flag; livePrice withholds all quotes when true. */
  fallback?: boolean;
}

export interface EconomyEmission {
  currentMonth: number;
  phase: number;
  monthlyCap: number;
  dailyLimit: number;
  totalAvailable: number;
  totalSupply: number;
  // Display units (1 MLCNS = 1e6 base units on chain), same scale as
  // monthlyCap/totalSupply — the backend converts before responding.
  circulating: number | null;
  emittedTotal: number | null;
  emittedTotalScope: 'this month';
  burnedTotal: number | null;
  burnRatePercent: string;
  remainingInSchedule: number | null;
  monthsRemaining: number | null;
  basis: 'chain' | 'schedule';
  unavailableReason: string | null;
  monthSource: string;
  daysInMonth: number;
  capsDisagree: boolean;
}

export interface EconomyPhase {
  phase: number;
  months: string;
  monthly: string;
  cumulative: string;
}

export interface EconomyConversion {
  badgeHolders: string;
  nonBadge: string;
  rate: string;
  valueRatio: number;
  /** True when the rate came from the live fiat-pegged oracle rather than the fallback. */
  live?: boolean;
  source?: string;
  clamped?: boolean;
}

export interface EconomyUser {
  address: string;
  mlcns: number;
  mallpoints: number;
  mlcnsPriceKes: number;
  totalKesValue: number;
  valueRatio: string;
}

export interface EconomyWallet {
  address: string;
  balance: number | null;
  locked: 'locked' | 'unlocked';
}

export interface EconomyState {
  mlcnsPriceKes: number;
  market: EconomyMarket;
  pointPriceKes: number;
  emission: EconomyEmission;
  schedule: { phaseMonths: number; phases: EconomyPhase[]; beyondTable?: string };
  conversion: EconomyConversion;
  wallets: Record<string, EconomyWallet> | null;
  user: EconomyUser | null;
  timestamp: string;
}

export interface EconomyUserHoldings {
  address: string;
  mlcns: number;
  mallpoints: number;
  mlcnsPriceKes: number;
  estimatedKesValue: number;
  valueRatio: string;
  market?: EconomyMarket;
}

/**
 * The MLCN/KES liquidity pool as the backend's net-margin ledger computes it
 * (backend `services/poolReserveService.js`): Mallcoin buys + Mallpoints buys
 * in, every settled cash-out payout out. Badge fees are deliberately absent —
 * they are money Mallchain received but not liquidity that can back a payout,
 * which is why they appear only in `receipts` below.
 */
export interface TrackPoolPercent {
  ofInflowPaidOut: number;
  ofInflowCommitted: number;
  ofInflowAvailable: number;
  ofInflowFloorReserved: number;
  ofInflowDrawable: number;
  utilization: number;
  ofAvailableDrawable: number;
}

export interface TrackLiquidityPool {
  tvlKes: number;
  reserve0?: number;
  /** NET KES — what the pool actually holds after paying out. */
  reserve1?: number;
  name: string;
  /** GROSS KES — every KES that has ever entered the pool. */
  reserve1Gross?: number;
  mallcoinInflowKes?: number;
  mallpointsInflowKes?: number;
  paidOutKes?: number;
  committedPayoutsKes?: number;
  /** The percentage of inflow that may never be drawn down. */
  reserveFloorPct?: number;
  reserveFloorKes?: number;
  /** KES payable right now without breaking that floor. */
  drawableKes?: number;
  percent?: TrackPoolPercent;
  badgeExcludedFromPool?: boolean;
  computedAt?: string;
  /** Only on the degraded fallback path (pool wallet bank balances). */
  source?: string;
}

/** Every KES Mallchain has ever received, summed together — pool + badges. */
export interface EconomyReceipts {
  currency: string;
  totalKes: number;
  mallcoinPurchaseKes: number;
  mallcoinPurchaseCount: number;
  mallpointsPurchaseKes: number;
  mallpointsPurchaseCount: number;
  badgePurchaseKes: number;
  badgePurchaseCount: number;
  paidOutKes: number;
  committedPayoutsKes: number;
  netHeldKes: number;
  percent: {
    mallcoinOfTotal: number;
    mallpointsOfTotal: number;
    badgeOfTotal: number;
    paidOutOfTotal: number;
  };
  poolInflowKes: number;
  badgeExcludedFromPool: boolean;
  computedAt: string;
}

export interface TrackEconomics {
  totalSupply: number;
  heldByWallets: number;
  unclaimedOnChain: number;
  burnedTotal: number | null;
  emittedTotal: number | null;
  emittedTotalScope: 'this month';
  circulating: number | null;
  emissionBasis: 'chain' | 'schedule';
  emissionUnavailableReason?: string | null;
  totalWallets: number;
  heldPercent: string;
  unclaimedPercent: string;
  liquidityPool: TrackLiquidityPool | null;
  liquidityPoolKes: number;
  receipts: EconomyReceipts | null;
  /** True when the pool ledger could not be read — show "unavailable", not 0. */
  poolUnavailable?: boolean;
  mlcnsPriceKes: number;
  timestamp: string;
}

export const economyApi = {
  async getState() {
    const res = await api.get<EconomyState>('/api/economy/state');
    if (!res.ok || !res.data) return res;

    // Normalize at the wire boundary, but retain feed metadata such as
    // `fallback` for livePrice's honesty handling.
    const market = {
      ...(res.data.market ?? {}),
      ...normalizeMarketPrices(res.data.market),
    };
    return {
      ...res,
      data: {
        ...res.data,
        market,
        mlcnsPriceKes: market.midPriceKes,
        user: res.data.user
          ? { ...res.data.user, mlcnsPriceKes: market.midPriceKes }
          : res.data.user,
      },
    };
  },
  /**
   * GET /api/economy/user/:address — personalized holdings keyed by the
   * wallet address the client already knows (st.wallet.address), rather
   * than /state's own user block, which only resolves a wallet by decoding
   * it out of the session JWT — so it stays null for anyone who connected a
   * wallet locally without that same address also being on their account.
   */
  async getUserHoldings(address: string) {
    const res = await api.get<EconomyUserHoldings>(`/api/economy/user/${address}`);
    if (!res.ok || !res.data) return res;
    const market = res.data.market
      ? { ...res.data.market, ...normalizeMarketPrices(res.data.market) }
      : undefined;
    const mlcnsPriceKes = normalizeBuyPriceKes(market?.buyPriceKes ?? res.data.mlcnsPriceKes);
    return {
      ...res,
      data: {
        ...res.data,
        market,
        mlcnsPriceKes,
        estimatedKesValue: res.data.mlcns * mlcnsPriceKes + res.data.mallpoints * 2,
      },
    };
  },
  /**
   * GET /api/economy/track — supply breakdown, wallet count, and liquidity
   * pool value for the "Track Economics" panel.
   */
  async getTrackEconomics() {
    return api.get<TrackEconomics>('/api/economy/track');
  },
};
