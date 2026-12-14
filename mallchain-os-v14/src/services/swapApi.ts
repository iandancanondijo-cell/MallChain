/**
 * MLCNS → MLPTS swap service — wraps GET /api/mallpoints/swap/status,
 * POST /api/mallpoints/swap/{quote,settle} and
 * GET /api/mallpoints/swap/records/:address.
 *
 * This is the reverse of mallpointsApi.convert. The Mallcoin half moves for real
 * on-chain — the holder signs a MsgTransferMallcoin to the pool themselves, via
 * mallcoinTx.sendMallcoinTransfer — and the Mallpoints half lands once the server
 * has read that transfer back off the chain and matched it to the quote.
 *
 * Both POSTs carry an ADR-036 off-chain signature (nothing is broadcast) over a
 * message that includes the *amount*, unlike the convert message, which signs
 * address + timestamp only. The difference is what each call does with the key:
 * /convert pays out of the platform's wallet, so its signature proves who to pay;
 * /swap/settle credits points for the wallet that just sent coins, so the
 * signature has to pin how much was sent or a quote could be re-priced under it.
 */
import { Secp256k1HdWallet, makeSignDoc } from '@cosmjs/amino';
import { toBase64, toUtf8 } from '@cosmjs/encoding';
import { api, type ApiResult } from './api';
import { describeKycRejection } from './txGate';
import { chain } from './config';

/** Must match backend/src/mallwallet/security/verifyAdr036.js's swapMessage() exactly. */
function swapMessage(address: string, timestamp: string, mlcns: number | string): string {
  return `Swap ${mlcns} Mallcoin to Mallpoints for ${address} at ${timestamp}`;
}

export interface SwapRate {
  source: string;
  proposed_rate: number;
  rate_scale: number;
  mlpts_price_kes: number | null;
  mlcns_price_kes: number | null;
  min_rate: number;
  max_rate: number;
  clamped: boolean;
}

export interface SwapWalletState {
  address?: string;
  available_mlcns: number | null;
  exists: boolean | null;
  can_swap: boolean | null;
  reason?: string;
}

/** GET /api/mallpoints/swap/status — writes nothing, so a screen may poll it. */
export interface SwapStatus {
  ok: boolean;
  available: boolean;
  quote_ttl_ms: number;
  spread_bps: number;
  rate_scale: number;
  limits: { min_mlcns: number; max_mlcns: number };
  pool_address?: string;
  rate?: SwapRate;
  mlcns_per_point_chain_rate?: number;
  mlcns_per_point_effective?: number;
  points_per_mlcns_effective?: number;
  min_mlcns_for_one_point?: number;
  fee_bps?: number;
  wallet?: SwapWalletState | null;
  /** Only on an unavailable answer: why, in the server's own words. */
  reason?: string;
  code?: string;
}

/** POST /api/mallpoints/swap/quote — the price is locked to this row until expiresAt. */
export interface SwapQuote {
  ok: boolean;
  swapId: string;
  mlcns: number;
  points: number;
  poolAddress: string;
  expiresAt: string;
  rate: SwapRate;
  spread_bps: number;
  mlcns_per_point_quoted: number;
  gross_points_at_chain_rate: number;
  points_lost_to_spread: number;
  transfer: {
    amount_base: number;
    amount_mlcns: number;
    fee_base: number;
    fee_mlcns: number;
    total_debit_mlcns: number;
    denom: string;
  };
  limits: { min_mlcns: number; max_mlcns: number };
  wallet: SwapWalletState | null;
  /** The value the settle signature must carry — the row's, not the form field's. */
  mlcns_for_signature: number;
}

export interface SwapSettleResult {
  ok: boolean;
  alreadySettled?: boolean;
  swapId?: string;
  mlcns: number;
  points: number;
  pointsBalanceAfter?: number;
  txHash?: string;
  blockHeight?: number | string;
  poolAddress?: string;
  retryOfFailedCredit?: boolean;
  swap?: Record<string, unknown>;
}

export interface SwapRecord {
  _id: string;
  address: string;
  mlcns: number;
  points: number;
  proposedRate: number;
  rateScale: number;
  spreadBps: number;
  poolAddress: string;
  status: 'quoted' | 'crediting' | 'credited' | 'credit_failed' | 'rejected' | 'expired';
  txHash: string | null;
  blockHeight: number | null;
  creditError: string | null;
  rejectReason: string | null;
  expiresAt: string;
  settledAt: string | null;
  createdAt: string;
}

export interface SwapRecords {
  ok: boolean;
  count: number;
  items: SwapRecord[];
  totals: { mlcns: number; points: number };
}

async function sign(address: string, mnemonic: string, mlcns: number | string) {
  const wallet = await Secp256k1HdWallet.fromMnemonic(mnemonic, { prefix: chain.addressPrefix });
  const timestamp = new Date().toISOString();
  const msg = {
    type: 'sign/MsgSignData',
    value: { signer: address, data: toBase64(toUtf8(swapMessage(address, timestamp, mlcns))) },
  };
  const signDoc = makeSignDoc([msg], { gas: '0', amount: [] }, '', '', 0, 0);
  const { signature } = await wallet.signAmino(address, signDoc);
  return { timestamp, pubKey: signature.pub_key.value, signature: signature.signature };
}

class SwapApi {
  async getStatus(address?: string | null): Promise<ApiResult<SwapStatus>> {
    return api.get<SwapStatus>(`/api/mallpoints/swap/status${address ? `?address=${encodeURIComponent(address)}` : ''}`);
  }

  /**
   * Locks a price for one quote window. `mlcns` is sent verbatim so the text the
   * holder signs and the text the server verifies are the same string.
   */
  async quote(address: string, mnemonic: string, mlcns: number): Promise<ApiResult<SwapQuote>> {
    if (!address) return { ok: false, error: 'Wallet address is required' };
    if (!mnemonic) return { ok: false, error: 'Wallet is locked — unlock it to sign this quote' };
    try {
      const signed = await sign(address, mnemonic, mlcns);
      return describeKycRejection(await api.post<SwapQuote>('/api/mallpoints/swap/quote', { address, mlcns, ...signed }));
    } catch (err) {
      return { ok: false, error: (err as Error).message || 'Unable to sign the swap quote' };
    }
  }

  /**
   * Proves the transfer paid for this quote and credits the points. Re-signed
   * over `mlcnsForSignature` (the quote's own figure) rather than the amount the
   * form showed, and safe to call again with the same hash if the first credit
   * failed — the server never credits twice for one transfer.
   */
  async settle(opts: {
    address: string;
    mnemonic: string;
    swapId: string;
    txHash: string;
    mlcnsForSignature: number;
  }): Promise<ApiResult<SwapSettleResult>> {
    try {
      const signed = await sign(opts.address, opts.mnemonic, opts.mlcnsForSignature);
      return describeKycRejection(await api.post<SwapSettleResult>('/api/mallpoints/swap/settle', {
        swapId: opts.swapId,
        txHash: opts.txHash,
        address: opts.address,
        ...signed,
      }));
    } catch (err) {
      return { ok: false, error: (err as Error).message || 'Unable to sign the swap settle' };
    }
  }

  async records(address: string, limit = 20): Promise<ApiResult<SwapRecords>> {
    if (!address) return { ok: false, error: 'Wallet address is required' };
    return api.get<SwapRecords>(`/api/mallpoints/swap/records/${encodeURIComponent(address)}?limit=${limit}`);
  }
}

export const swapApi = new SwapApi();
