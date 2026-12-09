/* eslint-env node */
/* global require, module */
const mongoose = require('mongoose');
const { encryptField, decryptField, blindIndex } = require('../utils/fieldEncryption');

// Phone numbers are PII — encrypted at rest like KYC fields. A blind index
// supports exact-match queries (GDPR erasure looks up by phone).
const ENCRYPTED_FIELDS = ['phone'];

const WithdrawalRequestSchema = new mongoose.Schema({
  withdrawalId: { type: String, required: true, unique: true },
  walletAddress: { type: String, required: true },
  phone: { type: String, required: true },
  phone_blind: { type: String },
  amountMlcns: { type: Number, required: true },
  amountKes: { type: Number, required: true },
  currency: { type: String, default: 'KES' },
  status: {
    type: String,
    enum: [
      'pending_review', 'payout_initiated', 'completed', 'failed', 'refunded',
      // queued_liquidity/resign_required: the signed sell tx is held (see
      // MallcoinSale.pendingTxBytes) — nothing has broadcast yet, so the
      // user's MLCNS hasn't moved. aml_rejected: the compliance declaration
      // was rejected before the user ever signed anything (see
      // withdrawalAmlGateService.js — AML is resolved before signing).
      'queued_liquidity', 'resign_required', 'aml_rejected',
    ],
    default: 'pending_review',
  },
  payoutProvider: { type: String, default: 'mpesa' },
  payoutRef: { type: String },
  settlementMode: { type: String, enum: ['review', 'signed_sell'], default: 'review' },
  saleId: { type: String },
  sellTxHash: { type: String },
  burnTxHash: { type: String },
  notes: { type: String },
  // Set on entering queued_liquidity and kept as-is across a resign — the
  // queue position reflects when the user first joined the queue, not when
  // their last (re-)signed transaction happened to arrive.
  queuedAt: { type: Date },
  // --- the 72-hour payment ceiling (services/withdrawalSlaService.js) ------
  // A user's payment may not sit in any of the platform's holding states for
  // more than WITHDRAWAL_MAX_DELAY_HOURS (72 by default). This is the deadline
  // computed from when the wait started (queuedAt, else createdAt), stored so
  // the queue depth, the wallet screen and the admin panel all count down the
  // same instant instead of each re-deriving it.
  slaDeadlineAt: { type: Date },
  slaBreachedAt: { type: Date },
  // What the breach sweep actually did about it. One-shot per withdrawal:
  // 'settled' paid it under the deeper SLA floor, 'payout_retried' re-issued a
  // stalled M-Pesa payout, 'cancelled_fund_returned' ended a wait that could
  // not be paid (the MLCNS never left the user's wallet), 'escalated' means
  // the sweep could not resolve it and told a human.
  slaResolution: {
    type: String,
    enum: ['settled', 'payout_retried', 'cancelled_fund_returned', 'escalated'],
  },
  slaResolvedAt: { type: Date },
  // Bounds re-attempts for a resolution that failed, so a broken payout is
  // retried on a schedule rather than on every 60-second scan.
  slaLastAttemptAt: { type: Date },
  // --- the MLCNS refund (services/withdrawalRefundService.js) ---------------
  // A cash-out whose sell BROADCAST but whose fiat payout then failed has
  // already lost the MLCNS from the user's wallet, so closing it as `failed`
  // alone leaves them sold and unpaid. The refund sends that MLCNS back.
  //
  // Deliberately NOT a `status` value: 'failed' -> 'refunded' is the whole
  // user-visible transition (and the post-save hook below journals it), while
  // these fields carry the mechanics. `refundState` is what makes a retry safe
  // — 'broadcast' means the transfer is on chain and only its recording is
  // missing, so the sweeper finishes the bookkeeping instead of signing a
  // second payment.
  refundState: { type: String, enum: ['pending', 'broadcast', 'credited', 'abandoned'] },
  refundAmountMlcns: { type: Number },
  refundTxHash: { type: String },
  refundHeight: { type: Number },
  refundTrigger: {
    type: String,
    enum: ['payout_callback', 'payout_status_mirror', 'sla_ceiling', 'scheduled_sweep', 'admin_retry'],
  },
  refundInitiatedAt: { type: Date },
  refundedAt: { type: Date },
  refundAttempts: { type: Number, default: 0 },
  refundLastError: { type: String },
  amlReviewId: { type: mongoose.Schema.Types.ObjectId, ref: 'WithdrawalAmlReview' },
}, {
  timestamps: true,
});

// Index for the SLA sweep: "held withdrawals whose deadline has passed",
// oldest first (withdrawalSlaService.js runs every scan).
WithdrawalRequestSchema.index({ status: 1, slaDeadlineAt: 1 })

// Add indexes for common query patterns
WithdrawalRequestSchema.index({ walletAddress: 1 })
WithdrawalRequestSchema.index({ phone_blind: 1 })
WithdrawalRequestSchema.index({ status: 1 })
WithdrawalRequestSchema.index({ payoutRef: 1 })
WithdrawalRequestSchema.index({ saleId: 1 })
WithdrawalRequestSchema.index({ sellTxHash: 1 })
WithdrawalRequestSchema.index({ burnTxHash: 1 })
WithdrawalRequestSchema.index({ createdAt: -1 })
WithdrawalRequestSchema.index({ walletAddress: 1, status: 1 })
WithdrawalRequestSchema.index({ status: 1, createdAt: -1 })
WithdrawalRequestSchema.index({ walletAddress: 1, status: 1, createdAt: -1 })
// FIFO scan of the liquidity-hold queue (withdrawalLiquidityQueueService.js).
WithdrawalRequestSchema.index({ status: 1, queuedAt: 1 })
// Rolling-window rate-limit/structuring queries (withdrawalRateLimitService.js,
// withdrawalAmlGateService.js) — both scan "this wallet's requests since N days ago".
WithdrawalRequestSchema.index({ walletAddress: 1, createdAt: -1 })
// The refund backlog scan (withdrawalRefundService.js): "failed cash-outs that
// still owe the user their MLCNS", oldest first.
WithdrawalRequestSchema.index({ refundState: 1, status: 1, createdAt: 1 })

// Synchronous, zero-argument pre-hook — Mongoose 9's Kareem middleware runner
// only recognizes this style as promise-returning-or-synchronous. Encrypts
// phone on save and populates the blind index for exact-match queries.
WithdrawalRequestSchema.pre('save', function encryptPhoneOnSave() {
  if (this.isModified('phone') && this.phone != null) {
    // Blind index must be computed over the PLAINTEXT phone. GDPR erasure
    // looks records up by phone_blind = blindIndex(plaintext); blinding the
    // ciphertext instead produces an index that never matches.
    this.phone_blind = blindIndex(this.phone);
    this.phone = encryptField(this.phone);
  }
});

/**
 * Decrypts phone on a plain object or hydrated document. Every route that
 * reads this field for display must pass its result through this before
 * sending it anywhere.
 */
function decryptWithdrawalRequestPhone(request) {
  if (!request) return request;
  const plain = typeof request.toObject === 'function' ? request.toObject() : { ...request };
  if (plain.phone != null) plain.phone = decryptField(plain.phone);
  return plain;
}

const WithdrawalRequestModel = mongoose.model('WithdrawalRequest', WithdrawalRequestSchema);

// Pool-ledger coverage: a withdrawal settled by refunding the user (the only
// writer today is adminPanel.js's POST /withdrawals/:id/resolve, but a
// model-level hook catches every transition to 'refunded' wherever it comes
// from) must be visible in the liquidity activity ledger. Informational row
// (affectsReserves: false): the sell never settled, so reserves were never
// debited and there is nothing to credit back in reserve terms.
// Non-fatal: a ledger write failure must never break the withdrawal save.
// No phone is passed — this.phone is already ciphertext here and would
// double-encrypt; the row is keyed by withdrawalId instead.
WithdrawalRequestSchema.post('save', function recordRefundActivityOnTransition() {
  if (this.status === 'refunded' && this.isModified('status')) {
    // Lazy require: keeps the model module graph light and cycle-free at
    // load time (liquidityActivityService pulls the metrics registry).
    try {
      const { recordRefundActivity } = require('../services/liquidityActivityService');
      recordRefundActivity('withdrawal_refunded', this, {
        note: this.notes || 'Failed withdrawal refunded to the user.',
      }).catch((ledgerErr) => {
        console.warn(
          '[WithdrawalRequest] pool-activity ledger write failed (non-fatal):',
          ledgerErr?.message || ledgerErr
        );
      });
    } catch (requireErr) {
      console.warn('[WithdrawalRequest] refund ledger hook failed (non-fatal):', requireErr?.message || requireErr);
    }
  }
});

WithdrawalRequestModel.decryptPhone = decryptWithdrawalRequestPhone;

module.exports = WithdrawalRequestModel;
