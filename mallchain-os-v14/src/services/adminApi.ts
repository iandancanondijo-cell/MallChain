/**
 * Admin API service — wraps the backend's /api/admin/* panel (see
 * backend/src/routes/adminPanel.js) plus the admin-gated campaign-creation
 * endpoints on /api/mines/*. Every method here requires the logged-in user
 * to have role 'admin' or 'superadmin' (see middleware/adminAuth.js);
 * superadmin-only actions are called out per-method.
 */
import { api } from './api';
import { type ApiResult } from './api';
import { config } from './config';

export interface CurrentUser {
  _id: string;
  id: string;
  email: string;
  username: string | null;
  role: 'user' | 'admin' | 'superadmin';
  banned?: boolean;
  // Present for role==='admin'. null/undefined for superadmin (sees all)
  // and for non-admins. Used by AdminApp to land the user in the correct
  // category window and gate the Reports UI on its own category.
  adminCategory?: 'users' | 'blockchain' | 'validator' | 'kyc' | 'mining' | 'treasury' | 'marketplace' | 'mlpts' | 'reports' | null;
}

export interface AdminDashboardStats {
  users: { total: number; admins: number; banned: number };
  validators: { pending: number; active: number };
  mining: { pendingSubmissions: number; totalCampaigns: number };
  recentUsers: Array<{ _id: string; email: string; role: string; createdAt: string; banned: boolean }>;
}

export interface AdminUser {
  _id: string;
  email: string;
  username: string | null;
  role: 'user' | 'admin' | 'superadmin';
  banned: boolean;
  banReason?: string;
  adminCategory?: string | null;
  mlpts_balance: number;
  mallcoin_balance: number;
  createdAt: string;
}

export interface AdminValidatorApplication {
  _id: string;
  applicantAddress: string;
  validatorAddress: string;
  moniker: string;
  status: 'pending' | 'approved' | 'rejected';
  submittedAt: string;
  reviewedAt?: string;
  reviewer?: string;
  reviewNotes?: string;
}

export interface AdminKycSubmission {
  _id: string;
  userId: { _id: string; email: string; username: string | null } | string;
  firstName: string;
  lastName: string;
  idType: 'passport' | 'drivers_license' | 'national_id';
  idNumber: string;
  idDocumentUrl?: string;
  riskLevel: 'low' | 'medium' | 'high';
  status: 'pending' | 'approved' | 'rejected' | 'review';
  submittedAt: string;
  /**
   * What services/amlProvider.js actually did for this submission.
   * `screened: false` means no sanctions/PEP/adverse-media/watchlist list was
   * ever consulted, so riskLevel then means "unvetted — review carefully",
   * not "the lists found nothing". Records saved before the field existed
   * report it as unscreened, which is the honest reading of unknown
   * provenance.
   */
  amlChecks?: {
    screened?: boolean;
    sanctions?: boolean;
    pep?: boolean;
    adverseMedia?: boolean;
    watchlist?: boolean;
    provider?: string;
  } | null;
}

/** A decided KYC record from GET /api/admin/kyc/reviewed. */
export interface AdminReviewedKyc extends AdminKycSubmission {
  reviewedAt?: string;
  reviewedBy?: { _id: string; email: string; username: string | null } | string | null;
  reviewedScreenshotRef?: string;
  notes?: string;
}

/** A decided AML review from GET /api/admin/aml-reviews/reviewed. */
export interface AdminReviewedAml extends AdminAmlReview {
  reviewedBy?: { _id: string; email: string; username: string | null } | string | null;
}

/** Identity bundle returned by GET /api/admin/kyc/user/:userId. */
export interface AdminKycUserDetail {
  user: { _id: string; email: string | null; username: string | null; role: string; kycLevel: number; banned: boolean; createdAt: string };
  kyc: { total: number; latest: { status: string; submittedAt: string; reviewedAt?: string; riskLevel: string; idType: string } | null; history: Array<{ status: string; submittedAt: string; reviewedAt?: string; riskLevel: string; idType: string }> };
  aml: { total: number; pending: number };
}

export interface GovernanceStats {
  total: number;
  voting: number;
  passed: number;
  rejected: number;
}

export interface AdminAmlReview {
  _id: string;
  userId: { _id: string; email: string; username: string | null } | string;
  walletAddress: string;
  triggerAmountKes: number;
  fundsSource: 'mining_staking_rewards' | 'mallpoints_conversion' | 'referral_bonus' | 'salary' | 'business_income' | 'gift' | 'asset_sale' | 'other';
  isNativeEarnings: boolean;
  narrative: string;
  documentRef: string | null;
  status: 'pending' | 'approved' | 'rejected';
  submittedAt: string;
  reviewedAt?: string;
  reviewNotes?: string;
}

export interface AdminStructuringFlag {
  _id: string;
  walletAddress: string;
  windowStartAt: string;
  windowEndAt: string;
  cumulativeKes: number;
  relatedWithdrawalIds: string[];
  acknowledged: boolean;
  acknowledgedAt?: string;
}

export interface AdminCampaign {
  _id: string;
  creator_id: string;
  title: string;
  description?: string;
  content_link?: string;
  // Required by the Campaign schema, but this endpoint returns raw `.lean()`
  // documents, so a campaign written before the field existed has no rate. The
  // admin surfaces render that case explicitly (campaignRateLabel) instead of
  // showing a blank cell next to a payout that silently pays nothing.
  rate_per_task?: number;
  budget_remaining?: number;
  status: 'active' | 'paused' | 'completed';
  completions_count: number;
}

export interface AdminSubmission {
  _id: string;
  miner_id: string;
  title?: string;
  description?: string;
  proof_url?: string;
  campaign_id?: string;
  status: string;
  reward_amount?: number;
  created_at: string;
  appeal?: {
    status: 'open' | 'overturned' | 'upheld';
    reason: string;
    requestedAt?: string;
  } | null;
}

export interface AdminBadgePurchase {
  _id: string;
  quoteId: string;
  walletAddress: string;
  phone: string;
  fiatAmount: number;
  currency: string;
  status: 'pending' | 'payment_initiated' | 'confirmed' | 'awaiting_admin' | 'processing' | 'issued' | 'failed' | 'rejected';
  mpesaRef?: string;
  badgeTxHash?: string;
  reason?: string;
  createdAt: string;
}

export interface AdminBadgeIssuance {
  _id: string;
  userId?: string;
  walletAddress: string;
  method: 'streak' | 'purchase' | 'admin_manual';
  badgeType: string;
  txHash?: string;
  issuedAt: string;
}

export interface BadgeDesignRecord {
  _id: string;
  imageUrl: string;
  originalName?: string;
  month: number;
  year: number;
  active: boolean;
  createdAt: string;
}

export interface AuditLogEntry {
  _id: string;
  action: string;
  actor: string;
  details: unknown;
  outcome: string;
  createdAt: string;
}

// ---- audit-chain integrity (GET/POST /api/admin/integrity/*) ----
export interface IntegrityDivergence {
  seq: number;
  reason: string;
}

export interface IntegrityStatus {
  ok: boolean;
  chain: {
    length: number;
    headSeq: number;
    headHash: string | null;
    valid: boolean;
    firstDivergence: IntegrityDivergence | null;
  };
  anchors: {
    mismatch: boolean;
    chainBroken: boolean;
    chainIssue: (IntegrityDivergence & { date?: string }) | null;
    total: number;
    last: {
      date: string;
      headSeq: number;
      headHash: string;
      status: string;
      onChainTxHash: string | null;
    } | null;
    lastConfirmedAt: string | null;
  };
  mode: 'anchored' | 'unanchored-mode';
  hmacSecretConfigured: boolean;
}

export interface IntegrityVerifyResult {
  ok: boolean;
  valid: boolean;
  headSeq: number;
  headHash: string | null;
  totalEntries: number;
  firstDivergence: IntegrityDivergence | null;
  anchorMismatch: boolean;
  anchorChain: { broken: boolean; reason?: string; seq?: number; date?: string; totalAnchors?: number };
  checkedAt: string;
}

export interface LiquidityActivityItem {
  _id: string;
  // Free-form on purpose: the backend enum grows over time (buy, withdraw,
  // reconciliation, mallpoints_convert + mallpoints_purchase, reward,
  // transfer, faucet, refund, …). Panels must render unknown flows
  // gracefully — see LIQUIDITY_FLOW_LABELS in CategoryPage.
  flow: string;
  stage: string;
  status: 'pending' | 'success' | 'failed' | 'info';
  poolId?: number;
  quoteId?: string;
  paymentId?: string;
  withdrawalId?: string;
  saleId?: string;
  payoutRef?: string;
  walletAddress?: string;
  phone?: string;
  currency?: string;
  amountMlcns?: number;
  fiatAmount?: number;
  lpTokens?: number;
  creditTxHash?: string;
  liquidityTxHash?: string;
  sellTxHash?: string;
  // The route returns lean documents, so flow-specific detail the panel needs
  // but has no column of its own arrives here — e.g. a swap journals its
  // `metadata.mlptsCredited` because amountMlcns already carries the other leg.
  metadata?: Record<string, unknown>;
  note?: string;
  createdAt: string;
}

export interface ReconciliationItem {
  _id: string;
  purchaseId: string;
  quoteId?: string;
  creditTxHash: string;
  walletAddress: string;
  mlcnsAmount: number;
  fiatAmount: number;
  reason?: string;
  status: 'detected' | 'compensating' | 'pending_manual' | 'resolved';
  compensationTx?: string;
  resolutionNote?: string;
  resolvedBy?: string;
  createdAt: string;
  resolvedAt?: string;
}

/**
 * A cash-out whose SELL paid the seller but whose on-chain burn did not run.
 * Outstanding until replayed (which needs the burn-enabled node — see the
 * note in the Platform window section that renders these).
 */
export interface BurnBacklogItem {
  saleId: string;
  sellerAddress: string;
  sellTxHash: string | null;
  soldMlcns: number;
  burnOwedMlcns: number;
  burnPercentage: number;
  lastError: string | null;
  createdAt: string;
}

export interface BurnBacklog {
  sales: number;
  mlcnsOwed: number;
  oldest: string | null;
  newest: string | null;
  items: BurnBacklogItem[];
}

// ------------------------------------------------------- balance parity / sync --

/**
 * The chain's own supply identity, recomputed by the backend from the raw store
 * read rather than copied from an event the chain emitted — if the two
 * implementations agree the number is verified, and if they disagree this says
 * so. Every `*Base` field is in MLCNS base units (1e6 per MLCNS); `*Cents` are
 * KES cents.
 *
 * `unexplainedBase` is the headline: supply that moved with no recorded activity
 * behind it. It is measured as a delta from an anchored baseline, because the
 * genesis allocation (160M MLCNS) has no activity at all and an absolute
 * identity would report a permanent false imbalance.
 */
export interface ParityIdentity {
  verdict: ParityVerdict;
  mintedBase: number;
  burnedBase: number;
  soldBase: number;
  settlements: number;
  expectedDeltaBase: number;
  actualDeltaBase?: number;
  unexplainedBase?: number;
  allowanceBase?: number;
  unexplainedBps?: number;
  baselineCirculatingBase?: number;
  circulatingBase: number | null;
  totalSupplyBase: number | null;
  kesInCents: number;
  kesOutCents: number;
  fiatNetCents: number;
  feesAccruedBase: number;
  feesPaidBase: number;
  bankMintedBase: number;
  findings: string[];
}

/** One chain↔ledger comparison. `direct` rows are expected to agree and can
 *  gate the verdict; `advisory` rows measure different things and only show the
 *  relationship — e.g. a fiat purchase is settled by a treasury transfer, so it
 *  never reaches the chain's `buy` bucket, and calling that a gap would be a
 *  false alarm on every sale. */
export interface ParityComparison {
  label: string;
  kind: 'direct' | 'advisory';
  chain: number;
  ledger: number;
  delta: number;
  divergenceBps: number;
  note: string;
  status: 'match' | 'gap' | 'advisory';
}

export type ParityVerdict = 'balanced' | 'needs_attention' | 'imbalanced' | 'unverified';

export interface ParityReport {
  verdict: ParityVerdict;
  toleranceBps: number;
  identity: ParityIdentity;
  chain: {
    ledgerPopulated?: boolean;
    height?: number | null;
    circulating?: number;
    totalSupply?: number;
    emittedTotal?: number;
    burnedTotal?: number;
    monthlyCap?: number;
    dailyLimit?: number;
    currentMonth?: number;
    currentDay?: number;
    burnRateBps?: number;
    baseline?: Record<string, unknown>;
    byActivity?: Record<string, {
      recorded: boolean;
      lifetime: Record<string, number>;
      month: Record<string, number>;
      day: Record<string, number>;
    }>;
    unknownCategories?: Array<{ key: string; error?: string }>;
    available?: boolean;
    reason?: string;
  };
  ledger: Record<string, { mlcns?: number; kes?: number; count?: number }> | null;
  pool: {
    inflowKes: number;
    outflowKes: number;
    committedKes: number;
    availableKes: number;
    drawableKes: number;
    reserveFloorPct: number;
    percent: number;
  } | null;
  comparisons: ParityComparison[];
  decomposition?: { cashOutBurnMlcns: number; autoBurnFromMintsMlcns: number; totalBurnedMlcns: number };
  findings: string[];
  triggeredBy: string;
  computedAt: string;
  durationMs: number;
  /** Only present when the snapshot could not be stored — the answer stands,
   *  the history does not, and the operator needs to know which. */
  snapshotPersisted?: boolean;
  snapshotError?: string;
  /** Set on a stored read: the report came from history, not from a fresh pass. */
  fresh?: boolean;
}

/** One component of the flow-sync registry: did it hear about the movements
 *  that happened in this process, and is it even able to (a component whose
 *  target module is not loaded here reports `resident: false`). */
export interface FlowSyncComponentHealth {
  id: string;
  name: string;
  calls: number;
  successes: number;
  failures: number;
  skipped: number;
  lastAt: string | null;
  lastDurationMs: number | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  resident: boolean;
}

export interface FlowSyncHealth {
  complete: boolean;
  components: FlowSyncComponentHealth[];
  registered: string[];
  totalFailures: number;
  recentFailures: Array<{ at: string; component: string; flow?: string; error: string }>;
  chainPosition: Record<string, unknown> | null;
  checkedAt: string;
  incidents?: {
    /** null means "could not be counted", which is NOT an all-clear — `openKnown`
     *  is what distinguishes the two. */
    open: number | null;
    openKnown: boolean;
    byComponent: Array<{ component: string; incidents: number; open: number; lastAt: string; lastError: string }>;
  };
}

export interface BalanceParityView {
  ok: boolean;
  toleranceBps: number;
  latest: ParityReport | null;
  history: Array<{
    computedAt: string;
    verdict: ParityVerdict;
    height: number | null;
    durationMs: number;
    triggeredBy: string;
    unexplainedBase: number | null;
    findings: number;
  }>;
  flowSync: Pick<FlowSyncHealth, 'complete' | 'components' | 'totalFailures'> | null;
}

export interface BalanceParityRefresh {
  ok: boolean;
  report: ParityReport;
  flowSync: FlowSyncHealth | null;
  alertReasons: string[];
  alerted: boolean;
}

export interface FlowSyncIncident {
  _id: string;
  at: string;
  component: string;
  componentName?: string;
  flow: string;
  stage?: string;
  direction: 'in' | 'out' | 'neutral';
  walletAddress?: string;
  amountMlcns?: number | null;
  fiatAmount?: number | null;
  reference?: string;
  error: string;
  durationMs?: number | null;
  resolvedAt?: string | null;
  resolvedBy?: string | null;
  resolutionNote?: string | null;
}

export interface FlowSyncResyncOutcome {
  ok: boolean;
  replayed: number;
  failed: number;
  since: string;
  outcomes: Array<{ flow: string; stage: string; direction: string; synced: number; failed: number }>;
}

/** The raw chain half: what x/mlcoin's position ledger holds per activity. */
export interface ChainPositionView {
  ok: boolean;
  available: boolean;
  unavailableReason: string | null;
  height: number | null;
  positions: {
    available: boolean;
    reason: string | null;
    populated?: boolean;
    positions: Record<string, {
      category: string;
      recorded: boolean;
      lifetime: Record<string, number>;
      month: Record<string, number>;
      day: Record<string, number>;
      monthIndex: number;
      dayIndex: number;
      windowResets: { month: number; day: number };
    }>;
    totals?: Record<string, Record<string, number>>;
    unknown?: Array<{ key: string; error?: string }>;
  };
  supplyBaseline: { available: boolean; captured: boolean; reason?: string | null; circulating?: number; totalSupply?: number; height_captured?: number };
  emission: Record<string, unknown> & { available?: boolean; reason?: string };
  fees: Record<string, unknown>;
  intervals: Record<string, unknown>;
  conversionWindow: Record<string, unknown>;
  mirror: Record<string, unknown>;
  readAt: string;
}

/** Which key store actually produced the signing key — 'env' means Vault is not in use. */
export type SigningKeySource = 'vault' | 'env' | 'none';

export interface BurnReplayRow {
  saleId: string;
  status: 'executed' | 'failed' | 'skipped';
  burnTxHash?: string;
  burnedMlcns?: number;
  reason?: string;
}

/**
 * The replay answers differently depending on the request: a dry run returns a
 * plan, an applied run returns what it destroyed. Discriminate on `dryRun`.
 */
export type BurnReplayOutcome = {
  dryRun: true;
  wouldReplay: number;
  mlcnsOwed: number;
  items: Array<{ saleId: string; burnOwedMlcns: number; lastError: string | null }>;
} | {
  dryRun: false;
  signingKeySource: SigningKeySource;
  attempted: number;
  burned: number;
  mlcnsBurned: number;
  remaining: number;
  results: BurnReplayRow[];
};

/**
 * The 72-hour payment ceiling for one held withdrawal — backend
 * `services/withdrawalSlaService.js`. `held: false` means the platform is no
 * longer the reason the user hasn't been paid, so there is nothing to count
 * down; `resolution` then says what the ceiling actually did.
 */
export interface WithdrawalSlaView {
  held: boolean;
  maxDelayHours: number;
  heldSince: string | null;
  deadlineAt: string | null;
  remainingMs: number | null;
  overdue: boolean;
  resolution: 'settled' | 'payout_retried' | 'cancelled_fund_returned' | 'escalated' | null;
  resolvedAt: string | null;
  /** The deeper floor only a payment-ceiling release may draw the pool to. */
  slaFloorPct: number;
}

export interface AdminWithdrawalRequest {
  _id: string;
  withdrawalId: string;
  walletAddress: string;
  phone: string;
  amountMlcns: number;
  amountKes: number;
  currency?: string;
  status:
    | 'pending_review'
    | 'payout_initiated'
    | 'completed'
    | 'failed'
    | 'refunded'
    // Held by the platform rather than by the chain or Safaricom — the three
    // states the 72-hour ceiling governs.
    | 'queued_liquidity'
    | 'resign_required'
    | 'aml_rejected';
  payoutProvider?: string;
  payoutRef?: string;
  settlementMode?: 'review' | 'signed_sell';
  saleId?: string;
  sellTxHash?: string;
  burnTxHash?: string;
  notes?: string;
  queuedAt?: string;
  sla?: WithdrawalSlaView | null;
  createdAt: string;
}

/**
 * GET /api/admin/treasury/pool — the liquidity pool exactly as every payout
 * gate computes it: cumulative inflow (Mallcoin + Mallpoints buys; badge fees
 * are excluded by construction), settled and in-flight payouts taken back off
 * it, and the percentage reserve floor underneath it that no draw may cross.
 */
export interface AdminPoolState {
  poolId: number;
  name: string;
  reserveSource: string;
  inflowKes: number;
  inflowMlcns: number;
  mallcoinInflowKes: number;
  mallcoinInflowCount: number;
  mallpointsInflowKes: number;
  mallpointsInflowCount: number;
  badgeReceiptsExcludedFromPool: boolean;
  outflowKes: number;
  outflowCount: number;
  committedKes: number;
  committedCount: number;
  availableKes: number;
  uncommittedKes: number;
  reserveFloorPct: number;
  reserveFloorKes: number;
  drawableKes: number;
  slaReserveFloorPct: number;
  slaReserveFloorKes: number;
  slaDrawableKes: number;
  percent: {
    ofInflowPaidOut: number;
    ofInflowCommitted: number;
    ofInflowAvailable: number;
    ofInflowFloorReserved: number;
    ofInflowDrawable: number;
    utilization: number;
    ofAvailableDrawable: number;
  };
  computedAt: string;
}

export interface AdminAllTimeReceipts {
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

export interface AdminPoolSnapshot {
  pool: AdminPoolState;
  receipts: AdminAllTimeReceipts;
  paymentCeiling: {
    maxDelayHours: number;
    slaFloorPct: number;
    heldCount: number;
    heldKes: number;
    held: Array<Partial<AdminWithdrawalRequest> & { withdrawalId: string; sla: WithdrawalSlaView | null }>;
  };
}

export interface BurnPolicyEntry {
  _id: string;
  activity: 'marketplace_purchase' | 'wallet_transfer' | 'cash_out' | 'validator_penalty' | 'lost_recovery';
  burnPercentage: number;
  description?: string;
  enabled: boolean;
}

export interface DynamicBurnThresholdEntry {
  _id: string;
  activity: 'cash_out' | 'marketplace_purchase' | 'wallet_transfer';
  supplyThreshold: number;
  burnPercentage: number;
  order: number;
  enabled: boolean;
}

export interface TreasuryLedgerEntry {
  _id: string;
  txHash?: string;
  activity: 'inflow_cash_out' | 'outflow_reward' | 'outflow_payout' | 'burn' | 'reconciliation';
  amount: number;
  direction: 'inflow' | 'outflow' | 'burn';
  relatedSaleId?: string;
  relatedQuoteId?: string;
  description?: string;
  balance?: number;
  createdAt: string;
}

export interface TreasuryMetricTotal {
  activity: string;
  direction: string;
  totalAmount: number;
  count: number;
}

export interface TreasuryDepositBucket {
  mallcoinKes: number;
  mallcoinMlcns: number;
  mallcoinCount: number;
  mallpointsKes: number;
  mallpointsCount: number;
  badgeKes: number;
  badgeCount: number;
  totalKes: number;
}

export interface TreasuryWithdrawalBucket {
  kes: number;
  mlcns: number;
  count: number;
  committedKes: number;
  committedMlcns: number;
  committedCount: number;
}

export interface TreasuryWindow {
  since: string;
  deposits: TreasuryDepositBucket;
  withdrawals: TreasuryWithdrawalBucket;
}

export interface TreasurySeriesRow {
  date: string;
  depositsKes: number;
  depositsMlcns: number;
  depositsCount: number;
  mallpointsKes: number;
  mallpointsCount: number;
  badgeKes: number;
  payoutsKes: number;
  payoutsMlcns: number;
  payoutsCount: number;
}

export interface TreasuryMetrics {
  totals: TreasuryMetricTotal[];
  windows: Record<'day' | 'week' | 'month' | 'year', TreasuryWindow>;
  daily: TreasurySeriesRow[];
  monthly: TreasurySeriesRow[];
  allTime: { deposits: TreasuryDepositBucket; withdrawals: TreasuryWithdrawalBucket };
}

export interface MallpointsMetricsRow {
  month: string;
  purchaseKes: number;
  mlptsPurchased: number;
  purchaseCount: number;
  conversionKes: number;
  conversionMlcnsIssued: number;
  conversionCount: number;
  swapMlcnsIn: number;
  swapMlptsCreated: number;
  swapCount: number;
  rewardedMlpts: number;
  rewardCount: number;
  spentMlpts: number;
  spendCount: number;
  mlcnsBoughtIn: number;
  mlcnsBuyKes: number;
  buyCount: number;
  mlcnsPaidOut: number;
  payoutKes: number;
  payoutCount: number;
  mlcnsRemaining: number;
}

export interface MallpointsMetrics {
  monthly: MallpointsMetricsRow[];
  allTime: {
    purchases: { kes: number; mlpts: number; count: number };
    conversions: { kesValue: number; mlcnsIssued: number; count: number };
    swaps: { mlcnsIn: number; mlptsCreated: number; count: number };
    rewardsIssuedMlpts: number;
    rewardTxCount: number;
    spentMlpts: number;
    spendTxCount: number;
    heldNow: { accounts: number; balance: number };
    mlcns: {
      boughtIn: number;
      buyKes: number;
      buyCount: number;
      paidOut: number;
      payoutKes: number;
      payoutCount: number;
      remaining: number;
    };
  };
}

export interface UncreditedSwap {
  _id: string;
  address: string;
  mlcns: number;
  points: number;
  status: string;
  txHash?: string | null;
  creditError?: string | null;
  expiresAt?: string | null;
  createdAt: string;
  updatedAt?: string;
}

export interface UncreditedSwapList {
  count: number;
  owedPoints: number;
  heldMlcns: number;
  items: UncreditedSwap[];
}

export interface ChainStatus {
  blockHeight: number;
  blockTime: string | null;
  chainId: string;
  nodeVersion: string;
  moniker: string;
  syncing: boolean;
  latestBlockHash: string | null;
  peerCount: number;
  txCountInBlock: number;
  // Added with /api/admin/chain/flow; optional so older backends still typecheck
  // and the diagram can fall back to the fields above.
  nodeId?: string | null;
  listenAddr?: string | null;
  rpcAddress?: string | null;
  txIndex?: string | null;
  latestAppHash?: string | null;
  validatorAddress?: string | null;
  votingPower?: number | null;
  mempoolTxCount?: number | null;
  mempoolBytes?: number | null;
  rpcReachable?: boolean;
  restReachable?: boolean;
}

export interface ObservabilityRealtime {
  sse: { activeClients: number; maxClients: number };
  websocket: { activeConnections: number; maxConnections: number };
}

export interface ObservabilitySlo {
  status: string;
  timestamp?: string;
  slos: {
    availability: { current: number; target: number; status: string; description?: string };
    errorRate: { current: number; target: number; status: string; description?: string };
    latency: { p99Ms: number; target: number; status: string; description?: string };
  };
  errorBudget?: { consumed: number; remaining: number } | null;
  window: { requests: number; durationMs: number };
  database?: { slowQueryThresholdMs: number; slowQueries: number; totalQueries: number };
  targets?: Record<string, number>;
}

export interface ChainFlowTraffic {
  sse: { activeClients: number; maxClients: number };
  websocket: { activeConnections: number; maxConnections: number };
  slo: {
    status: string;
    availability: { current: number; target: number; status: string };
    errorRate: { current: number; target: number; status: string };
    latency: { p99Ms: number; target: number; status: string };
    errorBudget: { consumed: number; remaining: number } | null;
    window: { requests: number; durationMs: number };
  } | null;
  database: { slowQueryThresholdMs: number; slowQueries: number; totalQueries: number } | null;
}

export interface ChainFlowIbcConnection {
  id: string;
  clientId: string;
  state: string;
  counterpartyClientId: string;
  counterpartyConnectionId: string;
}

export interface ChainFlowIbcChannel {
  portId: string;
  channelId: string;
  state: string;
  version: string;
  connectionHops: string[];
  counterpartyPortId: string;
  counterpartyChannelId: string;
}

export interface ChainFlowIbc {
  reachable: boolean;
  height: number | null;
  connections: ChainFlowIbcConnection[];
  channels: ChainFlowIbcChannel[];
  counts: {
    connections: number;
    openConnections: number;
    channels: number;
    openChannels: number;
  };
  error: string | null;
}

export interface ChainFlow {
  timestamp: string;
  overall: string;
  chain: ChainStatus | null;
  ibc: ChainFlowIbc | null;
  backend: {
    status: string;
    database: { status: string };
    redis: { status: string };
    vault: { status: string; version?: string | null };
    aml: { status: string; mode: string | null };
    degradations: string[];
  };
  traffic: ChainFlowTraffic | null;
}

export interface ChainBlock {
  height: number;
  hash: string;
  proposer: string;
  time: string;
  txCount: number;
}

export interface ChainValidator {
  moniker: string;
  operatorAddress: string;
  consensusAddress: string;
  status: string;
  tokens: string;
  commission: string;
  jailed: boolean;
  // Enriched from /cosmos/slashing signing_infos + staking validator detail;
  // optional so older backend builds still typecheck and the UI shows '—'.
  missedBlocks?: number | null;
  uptimePercent?: number | null;
  signedBlocksWindow?: number | null;
  tombstoned?: boolean | null;
  jailedUntil?: string | null;
  minSelfDelegation?: string | null;
  delegatorShares?: string | null;
  unbondingTime?: string | null;
  commissionMaxRate?: string | null;
  commissionMaxChangeRate?: string | null;
  commissionUpdateTime?: string | null;
}

export interface ChainValidatorSlashing {
  reachable: boolean;
  signedBlocksWindow: number | null;
  minSignedPerWindow: number | null;
  downtimeJailDuration: string | null;
  error?: string | null;
}

export interface ChainOverviewNode {
  chainId: string | null;
  moniker: string | null;
  version: string | null;
  cosmosSdk: string | null;
  gitCommit: string | null;
  goVersion: string | null;
  buildTags: string | null;
}

export interface ChainOverviewSync {
  latestHeight: number | null;
  latestBlockTime: string | null;
  catchingUp: boolean | null;
  rpcPeers: number | null;
}

export interface ChainOverviewProposal {
  id: string;
  status: string;
  title: string | null;
  submitTime: string | null;
  votingEndTime: string | null;
  finalTallyResult: Record<string, string> | null;
}

export interface ChainOverview {
  node: ChainOverviewNode | null;
  sync: ChainOverviewSync | null;
  staking: { params: Record<string, unknown> | null; pool: Record<string, unknown> | null } | null;
  slashing: Record<string, unknown> | null;
  distribution: Record<string, unknown> | null;
  mint: { params: Record<string, unknown>; inflation: string | null; inflationRateChange: string | null; nextInflation: string | null } | null;
  auth: Record<string, unknown> | null;
  gov: {
    voting: Record<string, unknown> | null;
    tallying: Record<string, unknown> | null;
    deposit: Record<string, unknown> | null;
    proposals: ChainOverviewProposal[];
  };
  supply: { denom: string; amount: string }[];
  evidenceCount: number | null;
}

export interface PanelChainValidator {
  moniker: string;
  operatorAddress: string;
  consensusAddress: string;
  status: string;
  tokens: string;
  delegatorShares: string;
  commission: string;
  commissionMaxRate: string;
  jailed: boolean;
  minSelfDelegation: string;
}

export interface PanelApplication {
  _id: string;
  userId?: string | { _id?: string };
  applicantAddress: string;
  validatorAddress: string;
  moniker: string;
  website: string;
  details: string;
  selfDelegationAmount: string;
  denom: string;
  status: 'pending' | 'approved' | 'rejected';
  isActiveValidator: boolean;
  submittedAt: string;
  reviewedAt?: string | null;
  reviewer: string;
  reviewNotes: string;
  onChainBonded: boolean;
  delegationsCount: number;
  nodeMode: string;
}

export interface PanelReviewer {
  moniker: string;
  email: string;
  stakedAmount: number;
  stakeStatus: string;
  totalSlashed: number;
  missedVoteStreak: number;
  tasksAssigned: number;
  tasksVoted: number;
  tasksApproved: number;
  tasksRejected: number;
  approvalRate: number;
  responseRate: number;
  miningReputation: number;
  totalEarnings: number;
  lastVoteAt: string | null;
  lastAssignedAt: string | null;
  approvedApplication: boolean;
}

export interface ValidatorPanel {
  chainValidators: PanelChainValidator[];
  proposals: ChainOverviewProposal[];
  applications: PanelApplication[];
  reviewers: PanelReviewer[];
  chainReachable: boolean;
}

class AdminApi {
  async getMe(): Promise<ApiResult<{ user: CurrentUser }>> {
    return api.get('/api/auth/me');
  }

  async getDashboard(): Promise<ApiResult<{ stats: AdminDashboardStats }>> {
    return api.get('/api/admin/dashboard');
  }

  async listUsers(params?: { search?: string; role?: string; banned?: boolean; page?: number }): Promise<ApiResult<{ users: AdminUser[]; total: number }>> {
    const query: Record<string, string | number> = {};
    if (params?.search) query.search = params.search;
    if (params?.role) query.role = params.role;
    if (params?.banned !== undefined) query.banned = String(params.banned);
    if (params?.page) query.page = params.page;
    return api.get('/api/admin/users', query);
  }

  /** Superadmin only. */
  async setUserRole(userId: string, role: 'user' | 'admin' | 'superadmin'): Promise<ApiResult<{ user: AdminUser }>> {
    return api.put(`/api/admin/users/${encodeURIComponent(userId)}/role`, { role });
  }

  async banUser(userId: string, banned: boolean, reason?: string): Promise<ApiResult<{ user: AdminUser }>> {
    return api.put(`/api/admin/users/${encodeURIComponent(userId)}/ban`, { banned, reason });
  }

  /** Superadmin only. */
  async deleteUser(userId: string): Promise<ApiResult<{ user: AdminUser }>> {
    return api.del(`/api/admin/users/${encodeURIComponent(userId)}`);
  }

  async listValidatorApplications(status?: string): Promise<ApiResult<{ applications: AdminValidatorApplication[]; total: number }>> {
    return api.get('/api/admin/validators/applications', status ? { status } : undefined);
  }

  async listReviewerProposals(status?: string): Promise<ApiResult<{ applications: AdminValidatorApplication[]; total: number }>> {
    return api.get('/api/admin/reviewers/proposals', status ? { status } : undefined);
  }

  async getValidatorPanel(): Promise<ApiResult<ValidatorPanel>> {
    return api.get('/api/admin/validators/panel');
  }

  async reviewValidatorApplication(id: string, action: 'approved' | 'rejected', notes?: string): Promise<ApiResult<{ application: AdminValidatorApplication }>> {
    return api.post(`/api/admin/validators/applications/${encodeURIComponent(id)}/review`, { action, notes });
  }

  async acceptReviewerProposal(id: string, notes?: string): Promise<ApiResult<{ accepted: boolean; alreadyAccepted: boolean; application: AdminValidatorApplication; next_step?: string }>> {
    return api.post(`/api/admin/reviewers/proposals/${encodeURIComponent(id)}/accept`, { notes });
  }

  async listPendingKyc(): Promise<ApiResult<{ submissions: AdminKycSubmission[]; total: number }>> {
    return api.get('/api/admin/kyc/pending');
  }

  /** Decision history (approved/rejected) with reviewedBy/reviewedAt, paginated. */
  async listReviewedKyc(params?: { page?: number; limit?: number }): Promise<ApiResult<{ submissions: AdminReviewedKyc[]; total: number; page: number; limit: number }>> {
    const query: Record<string, string | number> = {};
    if (params?.page) query.page = params.page;
    if (params?.limit) query.limit = params.limit;
    return api.get('/api/admin/kyc/reviewed', Object.keys(query).length ? query : undefined);
  }

  /** Identity bundle a KYC reviewer needs to expand an applicant row. */
  async getKycUserDetail(userId: string): Promise<ApiResult<AdminKycUserDetail>> {
    return api.get(`/api/admin/kyc/user/${encodeURIComponent(userId)}`);
  }

  async listReviewedAml(params?: { page?: number; limit?: number }): Promise<ApiResult<{ reviews: AdminReviewedAml[]; total: number; page: number; limit: number }>> {
    const query: Record<string, string | number> = {};
    if (params?.page) query.page = params.page;
    if (params?.limit) query.limit = params.limit;
    return api.get('/api/admin/aml-reviews/reviewed', Object.keys(query).length ? query : undefined);
  }

  async reviewKyc(id: string, action: 'approved' | 'rejected', notes?: string): Promise<ApiResult<{ kyc: AdminKycSubmission }>> {
    return api.post(`/api/admin/kyc/${encodeURIComponent(id)}/review`, { action, notes });
  }

  async listPendingAmlReviews(): Promise<ApiResult<{ reviews: AdminAmlReview[]; total: number }>> {
    return api.get('/api/admin/aml-reviews/pending');
  }

  async reviewAmlSubmission(id: string, action: 'approved' | 'rejected', notes?: string): Promise<ApiResult<{ review: AdminAmlReview }>> {
    return api.post(`/api/admin/aml-reviews/${encodeURIComponent(id)}/review`, { action, notes });
  }

  async listStructuringFlags(acknowledged?: boolean): Promise<ApiResult<{ flags: AdminStructuringFlag[]; total: number }>> {
    return api.get('/api/admin/structuring-flags', acknowledged === undefined ? undefined : { acknowledged: String(acknowledged) });
  }

  async acknowledgeStructuringFlag(id: string): Promise<ApiResult<{ flag: AdminStructuringFlag }>> {
    return api.post(`/api/admin/structuring-flags/${encodeURIComponent(id)}/acknowledge`, {});
  }

  async listMiningCampaigns(status?: string): Promise<ApiResult<{ campaigns: AdminCampaign[]; total: number }>> {
    return api.get('/api/admin/mining/campaigns', status ? { status } : undefined);
  }

  async listPendingSubmissions(): Promise<ApiResult<{ submissions: AdminSubmission[]; total: number }>> {
    return api.get('/api/admin/mining/submissions/pending');
  }

  async approveSubmission(id: string, rewardAmount?: number): Promise<ApiResult<{ submission: AdminSubmission }>> {
    return api.post(`/api/admin/mining/submissions/${encodeURIComponent(id)}/approve`, {
      ...(rewardAmount ? { rewardAmount } : {}),
    });
  }

  async rejectSubmission(id: string, note?: string): Promise<ApiResult<{ submission: AdminSubmission }>> {
    return api.post(`/api/admin/mining/submissions/${encodeURIComponent(id)}/reject`, { note });
  }

  /** Campaign creation lives on /api/mines (requireAdmin-gated), not /api/admin. */
  async createCampaign(payload: { creator_id: string; title: string; description?: string; rate_per_task: number; budget_remaining: number }): Promise<ApiResult<AdminCampaign>> {
    return api.post('/api/mines/campaigns', payload);
  }

  /** On-chain governance counters — safe for the blockchain category admin
   *  (requireCategory('blockchain')), unlike /api/admin/dashboard which is
   *  superadmin-only. */
  async getGovernanceStats(): Promise<ApiResult<{ ok: boolean; stats: GovernanceStats; proposals: unknown[]; note?: string }>> {
    return api.get('/api/admin/governance/stats');
  }

  async getAuditLog(params?: { limit?: number; action?: string; actor?: string; page?: number }): Promise<ApiResult<{ logs: AuditLogEntry[]; total: number; page: number; limit: number }>> {
    const query: Record<string, string | number> = { limit: params?.limit ?? 50 };
    if (params?.action) query.action = params.action;
    if (params?.actor) query.actor = params.actor;
    if (params?.page) query.page = params.page;
    return api.get('/api/admin/audit', query);
  }

  // ============ AUDIT-CHAIN INTEGRITY (superadmin only) ============
  async getIntegrityStatus(): Promise<ApiResult<IntegrityStatus>> {
    return api.get('/api/admin/integrity/status');
  }

  async runIntegrityVerify(): Promise<ApiResult<IntegrityVerifyResult>> {
    return api.post('/api/admin/integrity/verify', {});
  }

  async listBadgePurchases(status?: string): Promise<ApiResult<{ purchases: AdminBadgePurchase[]; total: number }>> {
    return api.get('/api/admin/badges/purchases', status ? { status } : undefined);
  }

  async listBadgeIssuances(method?: string): Promise<ApiResult<{ issuances: AdminBadgeIssuance[]; total: number }>> {
    return api.get('/api/admin/badges/issuances', method ? { method } : undefined);
  }

  async grantBadge(walletAddress: string): Promise<ApiResult<{ txHash: string }>> {
    return api.post('/api/admin/badges/grant', { walletAddress });
  }

  async voidBadgePurchase(quoteId: string, reason?: string): Promise<ApiResult<{ purchase: AdminBadgePurchase }>> {
    return api.post(`/api/admin/badges/purchases/${encodeURIComponent(quoteId)}/void`, { reason });
  }

  async approveBadge(quoteId: string, walletAddress: string): Promise<ApiResult<{ purchase: AdminBadgePurchase; txHash: string }>> {
    return api.post('/api/admin/badges/approve', { quoteId, walletAddress });
  }

  async rejectBadge(quoteId: string, reason: string): Promise<ApiResult<{ purchase: AdminBadgePurchase }>> {
    return api.post('/api/admin/badges/reject', { quoteId, reason });
  }

  async uploadBadgeDesign(file: File): Promise<ApiResult<{ design: BadgeDesignRecord }>> {
    // Backend field name is `image` (uploadBadgeImage.single('image')); the
    // month/year are taken from the server clock, not the client.
    const fd = new FormData();
    fd.append('image', file);
    return api.upload<{ design: BadgeDesignRecord }>('/api/admin/badges/design', fd);
  }

  /** Absolute URL for the active badge design image (streams via GET /badges/design/image). */
  badgeDesignImageUrl(): string {
    return `${config.apiBaseUrl}/api/admin/badges/design/image?t=${Date.now()}`;
  }

  async getBadgeDesign(): Promise<ApiResult<{ design: BadgeDesignRecord | null }>> {
    return api.get('/api/admin/badges/design');
  }

  async listLiquidityActivity(params?: {
    flow?: string;
    limit?: number;
    walletAddress?: string;
    startDate?: string;
    endDate?: string;
  }): Promise<ApiResult<{ items: LiquidityActivityItem[]; total: number }>> {
    const query: Record<string, string | number> = {};
    if (params?.flow) query.flow = params.flow;
    if (params?.limit) query.limit = params.limit;
    if (params?.walletAddress) query.walletAddress = params.walletAddress;
    if (params?.startDate) query.startDate = params.startDate;
    if (params?.endDate) query.endDate = params.endDate;
    return api.get('/api/liquidity/activity', query);
  }

  async getMallpointsMetrics(): Promise<ApiResult<MallpointsMetrics>> {
    return api.get('/api/liquidity/mallpoints/metrics');
  }

  // Swaps the pool still owes a credit for. The metrics count these as
  // custodied MLCNS, so without this list the operator sees the money but has
  // no way to find out whose quote never healed.
  async getUncreditedSwaps(limit?: number): Promise<ApiResult<UncreditedSwapList>> {
    return api.get('/api/liquidity/mallpoints/swaps/uncredited', limit ? { limit } : undefined);
  }

  async listReconciliationItems(status?: string): Promise<ApiResult<{ items: ReconciliationItem[]; total: number }>> {
    return api.get('/api/admin/reconciliation/items', status ? { status } : undefined);
  }

  async runReconciliation(): Promise<ApiResult<{ result: unknown }>> {
    return api.post('/api/admin/reconciliation/run', {});
  }

  /** Record-keeping only — does not itself perform any on-chain reversal. */
  async resolveReconciliationItem(id: string, note: string): Promise<ApiResult<{ item: ReconciliationItem }>> {
    return api.post(`/api/admin/reconciliation/${encodeURIComponent(id)}/resolve`, { note });
  }

  /**
   * Cash-outs whose on-chain burn did not execute. The backend counts them from
   * `burnStatus:'failed'` sales that still have no `burnTxHash`, which is the
   * same predicate the replay uses — so this number and that action can never
   * disagree about what is outstanding.
   */
  async getBurnBacklog(limit?: number): Promise<ApiResult<BurnBacklog>> {
    return api.get('/api/admin/treasury/burn-backlog', limit ? { limit } : undefined);
  }

  /**
   * Re-runs the outstanding burns. Dry run unless `apply:true` is passed
   * explicitly, because destroying supply is a deliberate act: no scheduler and
   * no button here may decide to do it on its own.
   */
  async replayBurnBacklog(apply: boolean, limit?: number): Promise<ApiResult<BurnReplayOutcome>> {
    return api.post('/api/admin/treasury/burn-backlog/replay', apply ? { apply: true, limit } : { limit });
  }

  /** `status` accepts a comma-separated list, which the backend runs as $in. */
  async listWithdrawals(status?: string): Promise<ApiResult<{ withdrawals: AdminWithdrawalRequest[]; total: number; paymentCeilingHours?: number }>> {
    return api.get('/api/admin/withdrawals', status ? { status } : undefined);
  }

  /**
   * The liquidity pool and the payment ceiling behind it, as one snapshot, so
   * the treasury window answers "can we still pay someone" from the same
   * numbers the payout gates use rather than from a gross total that only ever
   * goes up.
   */
  async getPoolSnapshot(): Promise<ApiResult<AdminPoolSnapshot>> {
    return api.get('/api/admin/treasury/pool');
  }

  /**
   * The stored balance-check answer plus the recent history — this never runs a
   * check, because a screen that polls it would otherwise poll the node seven
   * times a hit. Read `latest.fresh === false` to know it is a stored report.
   */
  async getBalanceParity(limit?: number): Promise<ApiResult<BalanceParityView>> {
    return api.get('/api/admin/balance-parity', limit ? { limit } : undefined);
  }

  /**
   * Runs one parity pass now, forcing a fresh chain read past the mirror.
   * `viaMonitor:true` takes the whole hourly-job path including the metrics and
   * the treasury alert — that is the way to prove the scheduled check actually
   * reaches people, and it is a deliberate button, not a page load.
   * Nothing here mutates money state: the only write is the snapshot.
   */
  async refreshBalanceParity(viaMonitor = false): Promise<ApiResult<BalanceParityRefresh>> {
    return api.post(`/api/admin/balance-parity/refresh${viaMonitor ? '?monitor=1' : ''}`, viaMonitor ? { monitor: true } : {});
  }

  /** Did every component hear about the movements this process settled? */
  async getFlowSyncHealth(days?: number): Promise<ApiResult<FlowSyncHealth>> {
    return api.get('/api/admin/flow-sync/health', days ? { days } : undefined);
  }

  /** What the chain recorded per activity, read live (with `?fresh=1` past the
   *  20-second mirror). A failed read still answers with the partial state, so
   *  the panel can name what could not be read instead of showing an empty
   *  table that looks like "nothing has settled". */
  async getChainPosition(fresh = false): Promise<ApiResult<ChainPositionView>> {
    return api.get('/api/admin/chain/position', fresh ? { fresh: '1' } : undefined);
  }

  /**
   * Replays the sync fan-out over recent journaled rows — cache invalidations
   * and socket pushes only. It cannot move money, which is the point: a missed
   * component is re-told rather than re-settled. Reserve-moving rows only unless
   * `informational` is passed.
   */
  async resyncFlows(params: { hours?: number; limit?: number; informational?: boolean } = {}): Promise<ApiResult<FlowSyncResyncOutcome>> {
    return api.post('/api/admin/flow-sync/resync', params);
  }

  async getFlowSyncIncidents(params: { status?: 'open' | 'all'; limit?: number } = {}): Promise<ApiResult<{ ok: boolean; status: string; incidents: FlowSyncIncident[] }>> {
    return api.get('/api/admin/flow-sync/incidents', params);
  }

  /**
   * Closes an incident with a note. It does NOT re-run anything — marking a
   * record resolved is a statement that the movement was dealt with elsewhere,
   * which is why the note is required by the backend rather than optional here.
   */
  async resolveFlowSyncIncident(id: string, note: string): Promise<ApiResult<{ ok: boolean; incident: FlowSyncIncident }>> {
    return api.post(`/api/admin/flow-sync/incidents/${encodeURIComponent(id)}/resolve`, { note });
  }

  /**
   * Runs the 72-hour ladder for one held withdrawal immediately instead of
   * waiting for the scheduled sweep — pay under the SLA floor, re-push a
   * stalled payout, or close it with the user's MLCNS untouched. Same code path
   * as the automation, so settling early cannot create a state the sweep would
   * not itself have produced.
   */
  async settleWithdrawalNow(id: string): Promise<ApiResult<{ withdrawalId: string; action: string; reason?: string }>> {
    return api.post(`/api/admin/withdrawals/${encodeURIComponent(id)}/settle-now`, {});
  }

  /** Re-attempts the Safaricom B2C payout for a withdrawal whose prior attempt failed. */
  async retryWithdrawal(id: string): Promise<ApiResult<{ withdrawal: AdminWithdrawalRequest }>> {
    return api.post(`/api/admin/withdrawals/${encodeURIComponent(id)}/retry`, {});
  }

  /** Records how a failed withdrawal was actually settled outside the automated payout path. */
  async resolveWithdrawal(id: string, outcome: 'completed' | 'refunded', note: string): Promise<ApiResult<{ withdrawal: AdminWithdrawalRequest }>> {
    return api.post(`/api/admin/withdrawals/${encodeURIComponent(id)}/resolve`, { outcome, note });
  }

  async listBurnPolicies(): Promise<ApiResult<{ policies: BurnPolicyEntry[] }>> {
    return api.get('/api/admin/treasury/policies');
  }

  async saveBurnPolicy(payload: { activity: string; burnPercentage: number; description?: string; enabled?: boolean }): Promise<ApiResult<{ policy: BurnPolicyEntry }>> {
    return api.post('/api/admin/treasury/policies', payload);
  }

  async deleteBurnPolicy(activity: string): Promise<ApiResult<{ deleted: boolean }>> {
    return api.del(`/api/admin/treasury/policies/${encodeURIComponent(activity)}`);
  }

  async listDynamicThresholds(): Promise<ApiResult<{ thresholds: DynamicBurnThresholdEntry[] }>> {
    return api.get('/api/admin/treasury/dynamic-thresholds');
  }

  async saveDynamicThreshold(payload: { activity: string; supplyThreshold: number; burnPercentage: number; order?: number; enabled?: boolean }): Promise<ApiResult<{ threshold: DynamicBurnThresholdEntry }>> {
    return api.post('/api/admin/treasury/dynamic-thresholds', payload);
  }

  async deleteDynamicThreshold(id: string): Promise<ApiResult<{ deleted: boolean }>> {
    return api.del(`/api/admin/treasury/dynamic-thresholds/${encodeURIComponent(id)}`);
  }

  async getTreasuryLedger(params?: { activity?: string; direction?: string; limit?: number }): Promise<ApiResult<{ entries: TreasuryLedgerEntry[] }>> {
    const query: Record<string, string | number> = {};
    if (params?.activity) query.activity = params.activity;
    if (params?.direction) query.direction = params.direction;
    if (params?.limit) query.limit = params.limit;
    return api.get('/api/admin/treasury/ledger', query);
  }

  async getTreasuryMetrics(): Promise<ApiResult<TreasuryMetrics>> {
    return api.get('/api/admin/treasury/metrics');
  }

  /**
   * Live escrow deals for the Marketplace window — GET /api/marketplace/escrow
   * relays the x/marketplace on-chain escrow query (chain REST on :1317).
   * Public by design (external e-commerce integration), not admin-gated.
   */
  async listMarketplaceEscrows(params?: { buyer?: string; seller?: string }): Promise<ApiResult<{ success: boolean; escrows?: unknown[]; error?: string }>> {
    const query: Record<string, string> = {};
    if (params?.buyer) query.buyer = params.buyer;
    if (params?.seller) query.seller = params.seller;
    return api.get('/api/marketplace/escrow', Object.keys(query).length ? query : undefined);
  }

  async getMaintenance(): Promise<ApiResult<MaintenanceState>> {
    return api.get('/api/admin/maintenance');
  }

  /** Toggling requires superadmin (backend/src/routes/adminPanel.js). */
  async setMaintenance(payload: { global?: boolean; scope?: string; paused?: boolean; reason?: string }): Promise<ApiResult<MaintenanceState>> {
    return api.post('/api/admin/maintenance', payload);
  }

  async getChainStatus(): Promise<ApiResult<{ status: ChainStatus }>> {
    return api.get('/api/admin/chain/status');
  }

  async getChainBlocks(limit = 10): Promise<ApiResult<{ blocks: ChainBlock[] }>> {
    return api.get('/api/admin/chain/blocks', { limit });
  }

  async getChainValidators(): Promise<ApiResult<{ validators: ChainValidator[]; bondedTokens: string; slashing?: ChainValidatorSlashing | null }>> {
    return api.get('/api/admin/chain/validators');
  }

  async getChainOverview(): Promise<ApiResult<{ overview: ChainOverview; failed: string[] }>> {
    return api.get('/api/admin/chain/overview');
  }

  async getChainFlow(): Promise<ApiResult<{ flow: ChainFlow }>> {
    return api.get('/api/admin/chain/flow');
  }

  /** Public observability endpoints — used as the traffic source when the
   *  aggregate /chain/flow endpoint is not present on the running backend. */
  async getObservabilityRealtime(): Promise<ApiResult<ObservabilityRealtime>> {
    return api.get('/api/observability/realtime');
  }

  async getObservabilitySlo(): Promise<ApiResult<ObservabilitySlo>> {
    return api.get('/api/observability/slo');
  }

  async broadcastNotification(payload: { title: string; message: string; type?: string; channels?: { email?: boolean; sms?: boolean; whatsapp?: boolean; inApp?: boolean } }): Promise<ApiResult<{ recipientCount: number }>> {
    return api.post('/api/admin/notifications/broadcast', payload);
  }

  // ============ CATEGORY ADMIN PROVISIONING (superadmin only) ============
  async createCategoryAdmin(payload: { email: string; password: string; name?: string; adminCategory: string }): Promise<ApiResult<{ user: AdminUser }>> {
    return api.post('/api/admin/users', payload);
  }

  async reassignCategory(userId: string, adminCategory: string): Promise<ApiResult<{ user: AdminUser }>> {
    return api.patch(`/api/admin/users/${userId}/category`, { adminCategory });
  }

  // ============ PRESENCE ============
  async getPresence(): Promise<ApiResult<PresenceState>> {
    return api.get('/api/admin/presence');
  }

  // ============ REPORTS ============
  async submitReport(payload: { subject: string; body: string }): Promise<ApiResult<{ report: ReportRecord }>> {
    return api.post('/api/admin/reports', payload);
  }

  async listReports(): Promise<ApiResult<{ reports: ReportRecord[] }>> {
    return api.get('/api/admin/reports');
  }

  async markReportRead(id: string): Promise<ApiResult<{ report: ReportRecord }>> {
    return api.patch(`/api/admin/reports/${id}/read`);
  }

  async markReportActioned(id: string, reply?: string): Promise<ApiResult<{ report: ReportRecord }>> {
    return api.patch(`/api/admin/reports/${id}/action`, { reply });
  }
}

export interface PresenceState {
  ok: boolean;
  superadminOnline: boolean;
  lastSeenAt: string | null;
  lastSeenEmail: string | null;
}

export interface ReportRecord {
  _id: string;
  fromCategory: 'users' | 'blockchain' | 'validator' | 'kyc' | 'mining' | 'treasury' | 'marketplace' | 'mlpts' | 'reports';
  subject: string;
  body: string;
  status: 'sent' | 'read' | 'actioned';
  createdAt: string;
  readAt?: string;
  actionedAt?: string;
  superadminReply?: string;
  repliedAt?: string;
}

export interface MaintenanceState {
  ok: boolean;
  global: boolean;
  scopes: Record<string, boolean>;
  reason: string;
  updatedBy?: string | null;
  updatedAt?: string | null;
}

export const adminApi = new AdminApi();
