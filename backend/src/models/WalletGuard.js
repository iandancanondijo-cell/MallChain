const mongoose = require('mongoose');

/**
 * Off-chain guardrails profile for one wallet.
 *
 * Buckets are a virtual partition of the wallet's liquid MLCNS balance: the
 * funds themselves stay in the on-chain wallet, and this document records how
 * that balance is earmarked (essentials / savings / safe-to-spend), the
 * auto-split percentages for new inflow, logged recurring obligations, and the
 * panic-freeze window. Enforcement lives in the backend send relay
 * (controllers/sendController.js) and the app UI — not in consensus.
 */
const ObligationSchema = new mongoose.Schema(
  {
    label: { type: String, required: true, trim: true, maxlength: 60 },
    amountKes: { type: Number, required: true, min: 0 },
    dueDay: { type: Number, default: 1, min: 1, max: 31 },
  },
  { _id: false }
);

const WalletGuardSchema = new mongoose.Schema(
  {
    /** `${userId}:${walletAddress}` (or `anon:${walletAddress}`) — one profile per account+wallet. */
    ownerKey: { type: String, required: true, unique: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    walletAddress: { type: String, required: true, index: true },
    split: {
      essentials: { type: Number, default: 50, min: 0, max: 100 },
      savings: { type: Number, default: 15, min: 0, max: 100 },
      safeToSpend: { type: Number, default: 35, min: 0, max: 100 },
    },
    buckets: {
      essentials: { type: Number, default: 0, min: 0 },
      savings: { type: Number, default: 0, min: 0 },
      safeToSpend: { type: Number, default: 0, min: 0 },
    },
    initialized: { type: Boolean, default: false },
    obligations: { type: [ObligationSchema], default: [] },
    recentSends: {
      type: [
        {
          amount: { type: Number, required: true },
          at: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
    panicFreeze: {
      active: { type: Boolean, default: false },
      startedAt: { type: Date, default: null },
      until: { type: Date, default: null },
      durationHours: { type: Number, default: null },
      reason: { type: String, default: null },
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('WalletGuard', WalletGuardSchema);
