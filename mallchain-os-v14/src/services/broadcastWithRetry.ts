import { api, RateLimitError } from './api';
import { ReceiveAmountMismatchError } from './receiveApi';
import { reportKycRejection, TxVerificationRequiredError } from './txGate';

interface BroadcastResponse {
  success: boolean;
  txHash: string;
  error?: string;
  message?: string;
}

const MAX_RETRIES = 2;
const RETRY_DELAY_MS = 3000;

function isNetworkError(res: { ok: boolean; code?: number }): boolean {
  return !res.ok && !res.code;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function broadcastWithRetry(
  path: string,
  body: Record<string, unknown>
): Promise<BroadcastResponse> {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const res = await api.post<BroadcastResponse>(path, body);

    if (res.ok && res.data?.txHash) {
      return res.data;
    }

    if (!isNetworkError(res) || attempt === MAX_RETRIES) {
      // 403 kyc_verification_required: the account behind this broadcast is not
      // verified, so no retry could succeed and the phrase/nonce the caller spent
      // is spent for nothing. Throw it typed with the server's own verdict so the
      // surface shows the KYC notice instead of a failure, and drop the cached
      // verdict so the next attempt re-reads rather than re-assuming.
      if (res.code === 403 && res.kyc) {
        throw new TxVerificationRequiredError(reportKycRejection(res.kyc));
      }
      // A 429 from the money routes' abuse ceiling (limiters.financial in
      // backend/src/middleware/rateLimiter.js) carries the cool-down window — throw it
      // typed so the UI can disable the PIN gate instead of showing an error
      // (and re-prompting a PIN that burns attempts on every retry).
      if (res.code === 429 && res.rateLimit) {
        throw new RateLimitError(res.rateLimit.message, res.rateLimit.retryAfterSeconds);
      }
      // 409 receive_amount_mismatch: the receiver stated an exact amount and
      // this send deviated — the session failed for BOTH parties. Carry the
      // expected/attempted figures to the UI instead of a generic failure.
      if (res.code === 409) {
        const d = (res.data ?? {}) as {
          error?: string; message?: string;
          expected?: { amountMlcns?: number }; attempted?: number;
        };
        if (d.error === 'receive_amount_mismatch') {
          throw new ReceiveAmountMismatchError(
            d.message || 'The receiver stated a different exact amount — this send failed and the receive session ended.',
            Number(d.expected?.amountMlcns ?? 0),
            Number(d.attempted ?? 0),
          );
        }
      }
      // 501 chain_capability_unavailable: the backend refused to relay a
      // message the node cannot execute (unregistered module account). No gas
      // was spent, so say why instead of showing the bare error code.
      if (res.code === 501 && res.data?.error === 'chain_capability_unavailable') {
        throw new Error(
          res.data.message || 'This on-chain action is not available on the network yet.'
        );
      }
      const errorMsg = res.data?.error || res.error || 'Transaction failed during broadcast';
      throw new Error(errorMsg);
    }

    console.warn(`[broadcastWithRetry] network error on attempt ${attempt + 1}/${MAX_RETRIES + 1}, retrying in ${RETRY_DELAY_MS}ms...`);
    await delay(RETRY_DELAY_MS);
  }

  throw new Error('Transaction failed after retries');
}
