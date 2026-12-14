/**
 * The client-side half of "nothing is signed on an unverified identity".
 *
 * The server is the authority (backend/src/middleware/requireKyc.js runs
 * `requireVerifiedKyc({ transactions: true })` on every route that broadcasts or
 * relays a signature, and refuses with 403 `kyc_verification_required`). This
 * module exists so the app never *offers* the cipher wall first: asking someone
 * to carve their cipher, then telling them their identity is not verified, burns
 * an unlock attempt on a request that cannot succeed — the same mistake the
 * 429 handling in WalletSend.authorize avoids for the rate limit.
 *
 * Receiving, balance reads and browsing stay open, exactly as they do on the
 * server: this gates spending, not looking.
 *
 * The verdict is the server's, never re-derived here — see services/kycVerdict.ts.
 * `kycLevel >= 2` short-circuits without a read because that is the same value
 * requireKyc.js short-circuits on, and it is what the admin approve path writes.
 */
import { kycApi } from './kycApi';
import type { ApiResult, KycRejection } from './api';
import { resolveKycVerdict, KYC_VERDICT, type ResolvedKycVerdict } from './kycVerdict';
import { store } from '../store/store';

/**
 * The same vocabulary features/wallet/walletGate.ts publishes, so one notice
 * component (WalletGateNotice) renders both doors.
 */
export type TxGateState =
  | 'allowed'
  | 'checking'
  | 'signed_out'
  | 'kyc_required'
  | 'kyc_pending'
  | 'kyc_rejected'
  | 'kyc_unreachable';

export interface TxGate {
  state: TxGateState;
  allowed: boolean;
  blocked: boolean;
  message: string;
  action: { label: string; href: string } | null;
  verdict: ResolvedKycVerdict | null;
}

/** A blocked verdict has no reading in which the action may proceed. */
export class TxVerificationRequiredError extends Error {
  gate: TxGate;
  constructor(gate: TxGate) {
    super(gate.message);
    this.name = 'TxVerificationRequiredError';
    this.gate = gate;
  }
}

/**
 * Fired with the gate every time a transaction is refused — before the cipher
 * wall would have opened (services/mnemonicAccess.ts) or on a server 403 that
 * arrived mid-broadcast. Surfaces subscribe through useTxGate so the refusal
 * explains itself inside the flow that was stopped, not only as a toast that
 * disappears. Lives here rather than in mnemonicAccess because a mid-flow 403 has
 * nothing to do with the phrase.
 */
export const txGateBlockListeners = new Set<(gate: TxGate) => void>();

export function notifyTxGateBlock(gate: TxGate): void {
  txGateBlockListeners.forEach((fn) => fn(gate));
}

const VERIFIED: TxGate = {
  state: 'allowed', allowed: true, blocked: false, message: '', action: null, verdict: KYC_VERDICT.VERIFIED,
};

const CHECKING: TxGate = {
  state: 'checking', allowed: false, blocked: true,
  message: 'Checking your verification status…', action: null, verdict: null,
};

const SIGNED_OUT: TxGate = {
  state: 'signed_out', allowed: false, blocked: true,
  message: 'Sign in to send, stake, swap or withdraw.',
  action: { label: 'Sign in', href: '#/auth?mode=login' },
  verdict: null,
};

/**
 * `href: ''` is the convention WalletGateNotice reads as "call onRetry" rather
 * than render a link — an unread verdict is a fetch problem, not a KYC problem,
 * so sending the user to the KYC wizard would send them to the wrong door.
 */
const UNREACHABLE: TxGate = {
  state: 'kyc_unreachable', allowed: false, blocked: true,
  message: 'We could not read your verification status just now. Try again in a moment.',
  action: { label: 'Retry', href: '' },
  verdict: 'unknown',
};

function blockedGate(verdict: Exclude<ResolvedKycVerdict, 'verified'>): TxGate {
  if (verdict === 'pending') {
    return {
      state: 'kyc_pending', allowed: false, blocked: true, verdict,
      message: 'Your identity documents are with a reviewer. Transactions unlock as soon as that verification is approved.',
      action: { label: 'View status', href: '#/kyc' },
    };
  }
  if (verdict === 'rejected') {
    return {
      state: 'kyc_rejected', allowed: false, blocked: true, verdict,
      message: 'The last identity verification was rejected. Re-submit your documents to transact.',
      action: { label: 'Review and resubmit', href: '#/kyc' },
    };
  }
  // 'not_submitted' and anything a future schema adds that still means "no
  // reviewer has approved this account".
  return {
    state: 'kyc_required', allowed: false, blocked: true, verdict,
    message: 'Verify your identity before transacting. Upload your documents under KYC — it takes a few minutes, and a reviewer answers on record. Your balance and anything sent to you stay visible and reachable meanwhile.',
    action: { label: 'Verify identity', href: '#/kyc' },
  };
}

/**
 * A read is reused for this long. Short enough that finishing the KYC wizard and
 * coming back unlocks without a reload (KycSession also invalidates directly),
 * long enough that a user who taps Send twice is not charged two requests.
 */
const TTL_MS = 30_000;

let cached: { verdict: ResolvedKycVerdict; at: number } | null = null;
let inFlight: Promise<TxGate> | null = null;

/** Drop the cached verdict — after a submission, an approval, or a sign-in. */
export function invalidateTxGate(): void {
  cached = null;
  inFlight = null;
}

/**
 * The gate for a value-moving action. `refresh` re-reads the status instead of
 * reusing a cached refusal, which is what the notice's Retry button is for.
 */
export async function decideTxGate(refresh = false): Promise<TxGate> {
  if (!store.state.user.authed) return SIGNED_OUT;

  // Same short-circuit as requireKyc.js kycVerdict(): kycLevel reaches 2 only on
  // the admin approve path, so it settles the question without a read.
  if ((store.state.user.kycLevel || 0) >= 2) {
    cached = { verdict: KYC_VERDICT.VERIFIED, at: Date.now() };
    return VERIFIED;
  }

  const now = Date.now();
  if (!refresh && cached && now - cached.at < TTL_MS) {
    return cached.verdict === KYC_VERDICT.VERIFIED ? VERIFIED : blockedGate(cached.verdict);
  }

  // Concurrent callers (a double tap, or two surfaces mounting at once) share one
  // read rather than racing it.
  if (inFlight) return inFlight;

  inFlight = (async () => {
    try {
      const res = await kycApi.getStatus();
      // A failed read is not a verified account, and it is not an unverified one
      // either: refuse, but say which it was and offer a retry — the same
      // fail-closed stance the middleware takes with 503 kyc_check_unavailable.
      const verdict = res.ok ? resolveKycVerdict(res.data) : 'unknown';
      if (verdict !== 'unknown') cached = { verdict, at: Date.now() };
      if (verdict === KYC_VERDICT.VERIFIED) return VERIFIED;
      if (verdict === 'unknown') return UNREACHABLE;
      return blockedGate(verdict);
    } catch {
      return UNREACHABLE;
    } finally {
      inFlight = null;
    }
  })();

  return inFlight;
}

/** True only on a server-confirmed verified verdict. */
export async function isVerifiedForTransactions(): Promise<boolean> {
  return (await decideTxGate()).allowed;
}

/**
 * Turn a server 403 into a gate. The pre-flight check can be stale (an account
 * approved, then revoked, and this tab cached the approval), and the refusal body
 * carries the same `verdict` enum GET /api/kyc/status publishes — so the refusal
 * surfaces as the server's own sentence, in this app's notice component, instead
 * of as a generic broadcast failure.
 */
export function gateFromKycRejection(kyc?: KycRejection | null): TxGate {
  const verdict = resolveKycVerdict(kyc ? { verdict: kyc.verdict, status: kyc.kycStatus } : null);
  const base = verdict === KYC_VERDICT.VERIFIED || verdict === 'unknown'
    // The server said "verification required", so an unreadable verdict here means
    // the response itself was incomplete — not that the account may proceed.
    ? UNREACHABLE
    : blockedGate(verdict);
  return kyc?.message ? { ...base, message: kyc.message } : base;
}

/**
 * Drop the cached verdict (the server just contradicted it) and tell every
 * mounted notice what the refusal was.
 */
export function reportKycRejection(kyc?: KycRejection | null): TxGate {
  invalidateTxGate();
  const gate = gateFromKycRejection(kyc);
  notifyTxGateBlock(gate);
  return gate;
}

/**
 * Translate a KYC refusal that came back on a plain `ApiResult`.
 *
 * Eight of the nine transaction modules go through broadcastWithRetry, which
 * throws {@link TxVerificationRequiredError}; the ADR-036 signature routes
 * (swap quote/settle, Mallpoints convert, M-Pesa buy/sell) return the result to
 * their caller instead, and their `error` field is the machine code
 * `kyc_verification_required`. Wrapping the call in this turns that into the
 * server's own sentence — the same one the notice above the button shows — and
 * refreshes any mounted gate, so a surface that only prints `result.error` says
 * something a person can act on.
 */
export function describeKycRejection<T>(res: ApiResult<T>): ApiResult<T> {
  if (!res.ok && res.kyc) return { ...res, error: reportKycRejection(res.kyc).message };
  return res;
}

export { CHECKING as TX_GATE_CHECKING };
