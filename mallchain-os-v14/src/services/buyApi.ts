/**
 * Buy-Mallcoin-with-fiat API service — wraps the backend's M-Pesa STK-push
 * purchase flow. Maps to: GET /api/buy/config, POST /api/buy/reserve,
 * POST /api/buy/mpesa, GET /api/buy/status/{paymentId}, POST /api/buy/credit
 */
import { api } from './api';
import { type ApiResult } from './api';
import { normalizeMarketPrices, normalizeSellPriceKes } from './marketPrice';
import { describeKycRejection } from './txGate';

export interface BuyConfig {
  ok: boolean;
  provider: string;
  providerMode: 'live' | 'unconfigured';
  configured: { stkPush: boolean; b2cPayout: boolean };
  rates: {
    buyPriceKes: number;
    sellPriceKes: number;
    fallback: boolean;
    /** Only 'onchain' is verified; missing or unknown provenance fails closed. */
    source: string;
  };
  directBuy: { locked: boolean; thresholdKes: number; reserveKes: number | null };
  chainSettlement: {
    buyCreditRoute: string;
    withdrawSellRoute: string;
    cashoutReceiverAddress: string | null;
  };
}

export interface SellPreview {
  ok: boolean;
  amount: number;
  estimatedKes: number;
  sellPriceKes: number;
  fallback: boolean;
  source: string;
  burnPercentage: number;
  burnAmount: number;
  treasuryAmount: number;
  payoutConfigured: boolean;
  note: string;
  minimum: { ok: boolean; minimumKes: number; shortfallKes: number | null };
  rateLimit: { ok: boolean; count: number; limit: number; nextAvailableAt: string | null };
  aml: {
    required: boolean;
    thresholdKes: number;
    walletLinked: boolean;
    reviewStatus: 'none' | 'pending' | 'approved' | 'rejected';
  };
  /**
   * The pool check, in percentages. `reserveKes` is kept as a field name but
   * no longer means the pool's size: it is the DRAWABLE amount — what is
   * present, not already promised, and above the pool's percentage reserve
   * floor (backend services/poolReserveService.js). Badge money is never in
   * these figures.
   */
  liquidity: {
    ok: boolean;
    reserveKes: number | null;
    drawableKes?: number | null;
    drawablePct?: number | null;
    availableKes?: number | null;
    inflowKes?: number | null;
    reserveFloorPct?: number | null;
    reserveFloorKes?: number | null;
    requestedPctOfPool?: number | null;
    utilizationPercent?: number | null;
    resultingFloorPct?: number | null;
    error: string | null;
    wouldQueue: boolean;
  };
  /**
   * The 29-day wallet-age cash-out rule, decided server-side
   * (backend/src/services/walletAgeService.js) from the moment this address
   * was first linked to an account. Balance plays no part in it.
   */
  walletAge: {
    ok: boolean;
    code: 'wallet_age_not_met' | 'wallet_not_linked' | 'wallet_age_unverifiable' | null;
    minimumDays: number;
    ageDays: number | null;
    reference: 'walletLinkedAt' | 'accountCreatedAt' | null;
    referenceAt: string | null;
    unlockAt: string | null;
    walletLinked: boolean;
  };
  /** @deprecated use liquidity.ok — kept for one release since this was read directly before the `liquidity` object existed. */
  liquidityOk: boolean;
  /** @deprecated use liquidity.error */
  liquidityError: string | null;
}

export interface SellResult {
  success?: boolean;
  saleId: string;
  withdrawalId: string;
  txHash?: string | null;
  payoutRef?: string | null;
  burnAmount?: number;
  treasuryAmount?: number;
  burnPercentage?: number;
  burnTxHash?: string | null;
  providerMode?: string;
  /**
   * The two halves of a cash-out, reported separately because they fail
   * separately: `fundsMoved` is the on-chain leg (the MALL left the wallet),
   * `moneySent` is the KES leg (Safaricom paid the phone). After the sell
   * broadcasts, `fundsMoved` is always true and `moneySent` is only true once
   * the payout callback confirms delivery — so a response can honestly say
   * "sold, not paid".
   */
  fundsMoved?: boolean;
  moneySent?: boolean;
  /** What happened to the payout: see backend/src/services/sellExecutionService.js. */
  payoutStatus?: 'initiated' | 'held' | 'refused';
  payoutPending?: boolean;
  error?: string;
  /** Present when the payout did not go out immediately — see `code`. */
  queued?: boolean;
  code?: 'queued_liquidity' | 'payout_on_hold' | 'payout_refused';
  message?: string;
  /**
   * The 72-hour payment ceiling, from backend services/withdrawalSlaService.js:
   * the instant by which a held payout is paid, re-pushed, or closed with the
   * MLCNS still in the wallet. Nothing the platform is holding may wait past it.
   */
  resolveBy?: string | null;
  maxDelayHours?: number;
  liquidity?: {
    drawableKes?: number | null;
    drawablePct?: number | null;
    availableKes?: number | null;
    inflowKes?: number | null;
    reserveFloorPct?: number | null;
    reserveFloorKes?: number | null;
    requestedPctOfPool?: number | null;
  };
}

export interface SellStatus {
  saleId: string;
  // null unless the caller's session owns the sale — see PaymentStatus above.
  sellerAddress: string | null;
  amountMlcns: number;
  phone: string | null;
  status: string;
  overallStatus: string;
  txHash: string | null;
  burnAmount: number;
  treasuryAmount: number;
  burnPercentage: number;
  burnTxHash: string | null;
  payoutRef: string | null;
  payoutStatus: string | null;
  payoutError: string | null;
  payoutAmountKes: number | null;
  providerMode: string;
  createdAt: string;
  /** The sell leg (MALL left the wallet) and the payment leg (KES arrived). */
  sold?: boolean;
  moneySent?: boolean;
  withdrawalId?: string | null;
  /**
   * The WithdrawalRequest state, which is where the answer lives when there is
   * no B2CPayout row yet — a payout that never started has no reference to
   * report, and only the withdrawal says whether it is still owed.
   */
  withdrawalStatus?: string | null;
  resolveBy?: string | null;
  /**
   * What became of the MLCNS after a payout died. `overallStatus: 'failed'` says
   * the KES never arrived; this says whether the sold coins were signed back, so
   * the panel can report a refund instead of a loss.
   */
  refund?: {
    state: 'pending' | 'broadcast' | 'credited' | 'abandoned';
    amountMlcns: number | null;
    txHash: string | null;
    refundedAt: string | null;
  } | null;
}

export interface BuyQuote {
  quoteId: string;
  paymentId: string | null;
  walletAddress: string;
  phone: string;
  amountMlcns: number;
  amountKes: number;
  currency: string;
  status: string;
  reason: string | null;
  txHash: string | null;
  providerMode: string;
}

/**
 * GET /status/{paymentId} is an address-keyed relay route: it answers without a
 * session, and only returns walletAddress/phone to a caller whose linked wallet
 * or phone matches the record. Everything else comes back null.
 */
export type PaymentStatus = Omit<BuyQuote, 'walletAddress' | 'phone'> & {
  walletAddress: string | null;
  phone: string | null;
};

export interface ReserveResult {
  ok: boolean;
  quoteId: string;
  mpesaRef: string;
  fiatAmount: number;
  currency: string;
  providerMode: string;
  quote: BuyQuote;
}

export interface MpesaInitiateResult {
  ok: boolean;
  paymentId: string;
  status: string;
  quoteId: string;
  amountKes: number;
  amountMlcns: number;
}

export interface CreditResult {
  ok: boolean;
  success: boolean;
  txHash?: string;
  balance?: unknown;
}

class BuyApi {
  async getConfig(): Promise<ApiResult<BuyConfig>> {
    const res = await api.get<BuyConfig>('/api/buy/config');
    if (!res.ok || !res.data) return res;
    const market = normalizeMarketPrices(res.data.rates);
    const fallback = res.data.rates?.fallback === true;
    return {
      ...res,
      data: {
        ...res.data,
        rates: {
          buyPriceKes: market.buyPriceKes,
          sellPriceKes: market.sellPriceKes,
          fallback,
          source: typeof res.data.rates?.source === 'string' ? res.data.rates.source : 'unknown',
        },
      },
    };
  }

  /**
   * Reserve a fiat->MLCNS quote before initiating payment. Carries a fresh
   * Idempotency-Key (backend/src/middleware/idempotency.js, required on
   * this route) so a double-tap or a retried network request can't reserve
   * two quotes for the same intent — a double STK push is exactly the kind
   * of thing a user retrying after a slow response would otherwise trigger.
   */
  async reserve(params: {
    amount: number;
    fiat: string;
    currency: string;
    walletAddress: string;
    phone: string;
  }): Promise<ApiResult<ReserveResult>> {
    return api.post<ReserveResult>('/api/buy/reserve', params, { 'Idempotency-Key': crypto.randomUUID() });
  }

  /** Trigger the Safaricom STK push prompt on the buyer's phone. Idempotency-keyed for the same reason as reserve() above. */
  async initiateMpesa(params: {
    quoteId: string;
    phone: string;
    amount: number;
    description?: string;
  }): Promise<ApiResult<MpesaInitiateResult>> {
    return api.post<MpesaInitiateResult>('/api/buy/mpesa', params, { 'Idempotency-Key': crypto.randomUUID() });
  }

  async getStatus(paymentId: string): Promise<ApiResult<PaymentStatus>> {
    return api.get<PaymentStatus>(`/api/buy/status/${paymentId}`);
  }

  /** Credit MLCNS on-chain once the reserved quote's payment is confirmed. */
  async credit(params: { quoteId: string }): Promise<ApiResult<CreditResult>> {
    return api.post<CreditResult>('/api/buy/credit', params);
  }

  /**
   * Read-only preview for a cash-out, before the user signs anything —
   * surfaces the minimum-amount, weekly-limit, AML, and liquidity checks
   * all four rules the /sell route itself gates on, in one call.
   *
   * Pass `amountKes` instead of `amount` to quote in shillings: the server
   * derives the MLCNS figure from its own verified rate, so the conversion is
   * the same one the cash-out will settle at rather than a client-side guess.
   * The returned `amount` is always the MLCNS amount to sign and send.
   */
  async sellPreview(amount: number, sellerAddress?: string, amountKes?: number): Promise<ApiResult<SellPreview>> {
    const query: Record<string, string | number> = amountKes != null ? { amountKes } : { amount };
    if (sellerAddress) query.sellerAddress = sellerAddress;
    const res = await api.get<SellPreview>('/api/buy/sell/preview', query);
    if (!res.ok || !res.data) return res;
    const sellPriceKes = normalizeSellPriceKes(res.data.sellPriceKes);
    const previewAmount = Number.isFinite(res.data.amount) ? res.data.amount : Number(amount);
    return {
      ...res,
      data: {
        ...res.data,
        sellPriceKes,
        // Keep the payout estimate and the displayed rate on the same
        // normalized quote, even when an older server sent a raw out-of-band
        // rate. The server re-prices and re-checks this on submission.
        estimatedKes: previewAmount * sellPriceKes,
        fallback: res.data.fallback === true,
        source: typeof res.data.source === 'string' ? res.data.source : 'unknown',
      },
    };
  }

  /** Submit a client-signed MLCNS transfer to be broadcast, burned, and cashed out via M-Pesa. */
  async sell(params: {
    sellerAddress: string;
    amount: number;
    txBytes: string;
    phone: string;
  }): Promise<ApiResult<SellResult>> {
    return describeKycRejection(await api.post<SellResult>('/api/buy/sell', params));
  }

  /** Re-signs a withdrawal that went stale while held in the liquidity queue (status `resign_required`). */
  async resign(saleId: string, txBytes: string): Promise<ApiResult<{ ok: boolean; saleId: string; withdrawalId: string; status: string }>> {
    return describeKycRejection(await api.post(`/api/buy/sell/${saleId}/resign`, { txBytes }));
  }

  async getSellStatus(saleId: string): Promise<ApiResult<SellStatus>> {
    return api.get<SellStatus>(`/api/buy/sell/status/${saleId}`);
  }
}

export const buyApi = new BuyApi();
