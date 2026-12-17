const mongoose = require('mongoose');

/**
 * A signed transfer the guardrails layer placed in a 24-hour cooling-off hold
 * instead of relaying immediately.
 *
 * The signed txBytes are stored off-chain and broadcast by
 * jobs/heldTransferReleaseJob.js once releaseAt has passed. This is an
 * app/API-level hold, not an on-chain escrow — the funds remain in the
 * sender's wallet until the release broadcast succeeds.
 */
const HeldTransferSchema = new mongoose.Schema(
  {
    ownerKey: { type: String, required: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    walletAddress: { type: String, required: true, index: true },
    to: { type: String, default: null },
    recipients: {
      type: [
        {
          to: { type: String, required: true },
          amount: { type: Number, required: true, min: 0 },
        },
      ],
      default: [],
    },
    isBatch: { type: Boolean, default: false },
    amount: { type: Number, required: true, min: 0 },
    txBytes: { type: String, required: true },
    memo: { type: String, default: '', maxlength: 200 },
    reasons: { type: [String], default: [] },
    status: {
      type: String,
      enum: ['held', 'processing', 'released', 'cancelled', 'failed'],
      default: 'held',
      index: true,
    },
    heldAt: { type: Date, default: Date.now },
    releaseAt: { type: Date, required: true, index: true },
    processedAt: { type: Date, default: null },
    txHash: { type: String, default: null },
    failureReason: { type: String, default: null },
  },
  { timestamps: true }
);

HeldTransferSchema.index({ status: 1, releaseAt: 1 });

module.exports = mongoose.model('HeldTransfer', HeldTransferSchema);
