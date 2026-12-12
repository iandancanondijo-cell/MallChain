/* eslint-env node */
/* global require, module */
const mongoose = require('mongoose');
const { encryptField, decryptField, blindIndex } = require('../utils/fieldEncryption');

// Phone numbers are PII — encrypted at rest like KYC fields. A blind index
// supports exact-match queries (GDPR erasure looks up by phone).
const ENCRYPTED_FIELDS = ['phone'];

const LiquidityPoolActivitySchema = new mongoose.Schema(
  {
    // Every value movement in the economy lands here as one or more rows.
    //
    // RESERVE SEMANTICS (important): only flows that genuinely move
    // fiat-backed liquidity into/out of the pool participate in reserve
    // accounting — 'buy' adds reserves, 'withdraw' subtracts,
    // 'mallpoints_purchase' adds (it is real M-Pesa fiat into the same till),
    // and 'reconciliation'/'mallpoints_convert' settle existing bookkeeping.
    // 'mlcns_swap_to_points' — the reverse of 'mallpoints_convert', MLCNS in and
    // MLPTS out — is bookkeeping too: like the forward leg it moves no fiat, so
    // it is written without affectsReserves and must never touch the floor.
    // The pool itself is the net-margin ledger in
    // services/poolReserveService.js: its Mallcoin side and its payout side
    // come from the authoritative documents (MallcoinPurchase /
    // WithdrawalRequest), because one movement writes MANY rows here and
    // summing them multi-counts the same money. 'mallpoints_purchase' is the
    // single exception that is read directly — a Mallpoints purchase has no
    // durable document of its own (it lives in Redis with a 10-minute TTL),
    // so these rows are the only lasting record of that fiat, and each
    // settled credit writes exactly one. The affectsReserves flag below still
    // marks which rows move liquidity (buy / withdraw /
    // mallpoints_purchase / reconciliation) versus purely informational audit
    // rows ('reward', 'transfer', 'faucet', 'refund'): MLPTS accruals, P2P
    // MLCNS transfers, faucet grants and refund records make value visible in
    // the ledger without claiming a reserve change.
    //
    // Badge purchases appear nowhere in this accounting. Badge fees are money
    // Mallchain has received, but they are not liquidity a cash-out can be
    // paid from; they show up in the economics totals only
    // (poolReserveService.getAllTimeReceipts).
    flow: {
      type: String,
      enum: [
        'buy',
        'withdraw',
        'reconciliation',
        'mallpoints_convert',
        'mlcns_swap_to_points',
        'mallpoints_purchase',
        'reward',
        'transfer',
        'faucet',
        'refund',
      ],
      required: true,
    },
    // True when the row represents a genuine fiat-backed in/out of pool
    // liquidity (buy / withdraw / mallpoints_purchase / reconciliation
    // settlements). Writing a true also drops the pool ledger cache, so the
    // movement is visible to the next gate check immediately. False for
    // informational rows (reward, transfer, faucet, refund) so they can never
    // be mistaken for reserve moves.
    affectsReserves: { type: Boolean, default: false },
    userId: { type: String },
    stage: { type: String, required: true },
    status: {
      type: String,
      enum: ['pending', 'success', 'failed', 'info'],
      default: 'info',
    },
    poolId: { type: Number },
    quoteId: { type: String },
    paymentId: { type: String },
    withdrawalId: { type: String },
    saleId: { type: String },
    payoutRef: { type: String },
    walletAddress: { type: String },
    phone: { type: String },
    phone_blind: { type: String },
    currency: { type: String, default: 'KES' },
    amountMlcns: { type: Number, default: 0 },
    fiatAmount: { type: Number, default: 0 },
    lpTokens: { type: Number, default: 0 },
    creditTxHash: { type: String },
    liquidityTxHash: { type: String },
    sellTxHash: { type: String },
    burnTxHash: { type: String },
    provider: { type: String },
    providerMode: { type: String },
    note: { type: String },
    reason: { type: String },
    metadata: { type: mongoose.Schema.Types.Mixed },
    recordedAt: { type: Date, default: Date.now },
  },
  {
    timestamps: true,
  }
);

// Add indexes for common query patterns
LiquidityPoolActivitySchema.index({ flow: 1, createdAt: -1 });
LiquidityPoolActivitySchema.index({ status: 1, createdAt: -1 });
LiquidityPoolActivitySchema.index({ walletAddress: 1, createdAt: -1 });
LiquidityPoolActivitySchema.index({ phone_blind: 1, createdAt: -1 });
LiquidityPoolActivitySchema.index({ quoteId: 1, createdAt: -1 });
LiquidityPoolActivitySchema.index({ saleId: 1, createdAt: -1 });
LiquidityPoolActivitySchema.index({ withdrawalId: 1, createdAt: -1 });
LiquidityPoolActivitySchema.index({ paymentId: 1, createdAt: -1 });
LiquidityPoolActivitySchema.index({ poolId: 1, createdAt: -1 });
LiquidityPoolActivitySchema.index({ creditTxHash: 1 });
LiquidityPoolActivitySchema.index({ liquidityTxHash: 1 });
LiquidityPoolActivitySchema.index({ sellTxHash: 1 });
LiquidityPoolActivitySchema.index({ burnTxHash: 1 });
LiquidityPoolActivitySchema.index({ flow: 1, status: 1 });
LiquidityPoolActivitySchema.index({ recordedAt: -1 });

// Synchronous, zero-argument pre-hook — Mongoose 9's Kareem middleware runner
// only recognizes this style as promise-returning-or-synchronous. Encrypts
// phone on save and populates the blind index for exact-match queries.
LiquidityPoolActivitySchema.pre('save', function encryptPhoneOnSave() {
  if (this.isModified('phone') && this.phone != null) {
    // Blind index over the PLAINTEXT phone, before encryption — GDPR erasure
    // matches phone_blind against blindIndex(plaintext).
    this.phone_blind = blindIndex(this.phone);
    this.phone = encryptField(this.phone);
  }
});

/**
 * Decrypts phone on a plain object or hydrated document. Every route that
 * reads this field for display must pass its result through this before
 * sending it anywhere.
 */
function decryptLiquidityPoolActivityPhone(activity) {
  if (!activity) return activity;
  const plain = typeof activity.toObject === 'function' ? activity.toObject() : { ...activity };
  if (plain.phone != null) plain.phone = decryptField(plain.phone);
  return plain;
}

const LiquidityPoolActivityModel = mongoose.model('LiquidityPoolActivity', LiquidityPoolActivitySchema);
LiquidityPoolActivityModel.decryptPhone = decryptLiquidityPoolActivityPhone;

module.exports = LiquidityPoolActivityModel;
