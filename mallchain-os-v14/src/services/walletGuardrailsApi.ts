/**
 * Wallet guardrails API — wraps backend/src/routes/walletGuardrails.js
 * (partitioned buckets, auto-split, pre-sign impact, cooling-off holds,
 * panic freeze, obligations, financial health).
 */
import { api } from './api';
import { type ApiResult } from './api';

export interface GuardBuckets {
  essentials: number;
  savings: number;
  safeToSpend: number;
}

export interface GuardSplit {
  essentials: number;
  savings: number;
  safeToSpend: number;
}

export interface GuardObligation {
  label: string;
  amountKes: number;
  dueDay: number;
}

export interface GuardHeldTransfer {
  id: string;
  walletAddress: string;
  to: string | null;
  recipients: { to: string; amount: number }[];
  isBatch: boolean;
  amount: number;
  status: string;
  reasons: string[];
  heldAt: string | null;
  releaseAt: string | null;
  txHash?: string | null;
  failureReason?: string | null;
}

export interface GuardHealthComponent {
  score: number;
  max: number;
  detail: string;
  [key: string]: unknown;
}

export interface GuardHealth {
  score: number;
  max: number;
  grade: string;
  components: {
    obligationCoverage: GuardHealthComponent;
    savingsConsistency: GuardHealthComponent;
    burnRateDiscipline: GuardHealthComponent;
  };
}

export interface GuardMetrics {
  liquidMlcns: number;
  liquidKes: number | null;
  priceKes: number | null;
  monthlyObligationsKes: number;
  dailyObligationsKes: number;
  runwayDays: number | null;
}

export interface GuardFreeze {
  active: boolean;
  until: string | null;
  startedAt: string | null;
  durationHours: number | null;
  reason: string | null;
  remainingSeconds: number;
  nonReversible?: boolean;
}

export interface WalletGuardProfile {
  ownerKey: string;
  walletAddress: string;
  liquidBalanceMlcns: number;
  buckets: GuardBuckets;
  split: GuardSplit;
  initialized: boolean;
  obligations: GuardObligation[];
  panicFreeze: GuardFreeze;
  health: GuardHealth;
  metrics: GuardMetrics;
  heldTransfers: GuardHeldTransfer[];
  coolingOffHours: number;
  freezeChoicesHours: number[];
  enforcement: string;
  disclosure: string;
  updatedAt: string | null;
}

export interface GuardImpact {
  allowed: boolean;
  frozen: boolean;
  frozenUntil: string | null;
  requiresCoolingOff: boolean;
  coolingOffHours: number;
  amount: number;
  buckets: GuardBuckets;
  liquidBalanceMlcns: number;
  safeToSpendMlcns: number;
  percentOfSafeToSpend: number;
  percentOfBalance: number;
  reasons: string[];
  warnings: string[];
  insufficient: boolean;
  message: string;
  enforcement: string;
}

export interface SplitPreview {
  amount: number;
  split: GuardSplit;
  buckets: GuardBuckets;
}

interface Envelope<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

async function unwrap<T>(promise: Promise<ApiResult<Envelope<T>>>): Promise<ApiResult<T>> {
  const result = await promise;
  if (!result.ok) return { ok: false, error: result.serverMessage || result.error, code: result.code };
  if (result.data && result.data.ok === false) {
    return { ok: false, error: result.data.error || 'Request failed' };
  }
  return { ok: true, data: result.data?.data as T };
}

class WalletGuardrailsApi {
  get(address: string): Promise<ApiResult<WalletGuardProfile>> {
    return unwrap(api.get('/api/wallet-guardrails', { address }));
  }

  updateSplit(address: string, split: GuardSplit): Promise<ApiResult<WalletGuardProfile>> {
    return unwrap(api.put('/api/wallet-guardrails/split', { address, split }));
  }

  updateObligations(address: string, obligations: GuardObligation[]): Promise<ApiResult<WalletGuardProfile>> {
    return unwrap(api.put('/api/wallet-guardrails/obligations', { address, obligations }));
  }

  previewSplit(address: string, amount: number, split?: GuardSplit): Promise<ApiResult<SplitPreview>> {
    return unwrap(api.post('/api/wallet-guardrails/split/preview', {
      address,
      amount,
      ...(split ? { split } : {}),
    }));
  }

  impact(address: string, amount: number): Promise<ApiResult<GuardImpact>> {
    return unwrap(api.post('/api/wallet-guardrails/impact', { address, amount }));
  }

  freeze(address: string, hours: number, reason?: string): Promise<ApiResult<WalletGuardProfile>> {
    return unwrap(api.post('/api/wallet-guardrails/freeze', { address, hours, reason }));
  }

  listHeld(address: string): Promise<ApiResult<GuardHeldTransfer[]>> {
    return unwrap(api.get('/api/wallet-guardrails/held', { address }));
  }

  cancelHeld(address: string, id: string): Promise<ApiResult<{ cancelled: boolean; id: string }>> {
    return unwrap(api.post(`/api/wallet-guardrails/held/${encodeURIComponent(id)}/cancel`, { address }));
  }
}

export const walletGuardrailsApi = new WalletGuardrailsApi();
