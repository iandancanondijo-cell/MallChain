/** Real marketplace escrow query API — wraps backend/src/routes/marketplace.js. */
import { api } from './api';
import { type ApiResult } from './api';

export interface ChainEscrow {
  id: string;
  buyer: string;
  seller: string;
  amount: string;
  denom: string;
  description: string;
  status: string;
  lockedFunds: string;
  createdAt: number;
  releaseTime: number;
  disputeWindow: number;

  /** The chain-minted listing this payment is bound to, '' when it is not a
   *  purchase of a registered listing. */
  listingId?: string;
  /**
   * True means the seller's MsgMarkFulfilled is what unlocks the payout: while
   * `fulfilledAt` is 0 the chain refuses to pay, whatever the buyer or the
   * seller's word says. int64 fields arrive as strings over JSON.
   */
  requireFulfillment?: boolean | string;
  fulfilledAt?: string | number;
  fulfillmentNote?: string;
  /** Unix second the buyer has until to dispute a recorded delivery. */
  confirmDeadline?: string | number;
  confirmWindowSeconds?: string | number;
  /** Unix second after which the buyer can reclaim funds the seller never paid out or refunded. */
  refundAfter?: string | number;
}

/** int64 fields arrive as JSON strings; every one of these is a unix second or a
 *  span of them, and 0 means "not set", which is a real state and not a missing one. */
export function escrowUnix(value: string | number | undefined): number {
  const n = typeof value === 'string' ? Number(value) : value ?? 0;
  return Number.isFinite(n) ? n : 0;
}

export function escrowRequiresFulfillment(escrow: ChainEscrow | null | undefined): boolean {
  if (!escrow) return false;
  return escrow.requireFulfillment === true || escrow.requireFulfillment === 'true';
}

class MarketplaceApi {
  async getEscrow(escrowId: string): Promise<ApiResult<{ escrow: ChainEscrow }>> {
    return api.get(`/api/marketplace/escrow/${escrowId}`);
  }

  async listEscrows(params?: { buyer?: string; seller?: string }): Promise<ApiResult<{ escrows: ChainEscrow[] }>> {
    return api.get('/api/marketplace/escrow', params as Record<string, string>);
  }
}

export const marketplaceApi = new MarketplaceApi();
