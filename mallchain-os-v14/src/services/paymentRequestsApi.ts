/**
 * Typed wrappers around /api/payment-requests — shareable asks for MALL.
 *
 * Response shapes mirror backend/src/routes/paymentRequests.js. A request is
 * only ever a promise about what a payment should look like; settlement is
 * proven by the payer's tx hash being read back from the chain on confirm.
 */
import { api, type ApiResult } from './api';

export type PaymentRequestStatus = 'open' | 'paid' | 'cancelled' | 'expired';

export interface PaymentRequestRequester {
  id: string;
  name: string;
  username: string | null;
  avatarUrl: string | null;
  deleted: boolean;
}

export interface PaymentRequestView {
  token: string;
  amount: number;
  memo: string;
  status: PaymentRequestStatus;
  expiresAt: string;
  createdAt: string;
  /** The address snapshotted when the request was created. */
  payTo: string;
  paidTxHash: string | null;
  paidAt: string | null;
  payerId: string | null;
  requester: PaymentRequestRequester | null;
}

interface CreateResponse {
  success: boolean;
  request: PaymentRequestView;
  /** `#/pay/<token>` — what the requester shares. */
  sharePath: string;
}

interface MineResponse {
  sent: PaymentRequestView[];
  received: PaymentRequestView[];
}

interface SingleResponse {
  success: boolean;
  alreadySettled?: boolean;
  request: PaymentRequestView;
}

export const paymentRequestsApi = {
  create(input: {
    amount: number;
    memo?: string;
    payerUsername?: string;
    expiresInDays?: number;
  }): Promise<ApiResult<CreateResponse>> {
    return api.post('/api/payment-requests', input);
  },

  mine(): Promise<ApiResult<MineResponse>> {
    return api.get('/api/payment-requests/mine');
  },

  /** Public read — the payer may not be signed in yet. */
  byToken(token: string): Promise<ApiResult<{ request: PaymentRequestView }>> {
    return api.get(`/api/payment-requests/token/${encodeURIComponent(token)}`);
  },

  cancel(token: string): Promise<ApiResult<SingleResponse>> {
    return api.post(`/api/payment-requests/token/${encodeURIComponent(token)}/cancel`);
  },

  /** Prove settlement by reading the payer's tx back from the chain. */
  confirm(token: string, txHash: string): Promise<ApiResult<SingleResponse>> {
    return api.post(`/api/payment-requests/token/${encodeURIComponent(token)}/confirm`, { txHash });
  },
};
