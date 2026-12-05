const mongoose = require('mongoose');

// One row per MLCNS -> MLPTS swap the platform has quoted. The row is written
// BEFORE the user signs anything, which is what makes a swap recoverable: the
// coins leave the user's control on-chain, so if the credit afterwards fails
// this row is the record of exactly what is owed and which transfer paid for it.
const MallcoinSwapSchema = new mongoose.Schema({
  address: { type: String, required: true, index: true },

  // Display units (6-decimal MLCNS / whole MLPTS), same convention as the
  // Mallpoints conversion routes.
  mlcns: { type: Number, required: true, min: 0 },
  points: { type: Number, required: true, min: 0 },

  // The oracle's MLPTS->MLCNS rate the quote was struck at (fixed point,
  // `rateScale` = 1e6) plus the spread taken on entry. Storing both means a
  // later settle cannot silently re-price a quote the holder already accepted,
  // and the receipt can show the rate that was actually honoured.
  proposedRate: { type: Number, required: true },
  rateScale: { type: Number, required: true },
  spreadBps: { type: Number, required: true },

  poolAddress: { type: String, required: true },

  // 'quoted'      - priced, waiting for the holder's transfer
  // 'crediting'   - the transfer was verified on-chain and the hash is claimed
  // 'credited'    - points landed in both point ledgers
  // 'credit_failed' - coins are in the pool, points are NOT yet credited: this
  //                  is the recoverable state, settled again with the same hash
  // 'rejected'    - the transfer did not match the quote (wrong sender/pool/amount)
  // 'expired'     - the quote aged out before a transfer settled it
  status: {
    type: String,
    enum: ['quoted', 'crediting', 'credited', 'credit_failed', 'rejected', 'expired'],
    default: 'quoted',
    index: true,
  },

  txHash: { type: String, default: null },
  blockHeight: { type: Number, default: null },
  transferAmountBase: { type: Number, default: null },
  transferFeeBase: { type: Number, default: null },
  creditError: { type: String, default: null },
  rejectReason: { type: String, default: null },

  expiresAt: { type: Date, required: true },
  settledAt: { type: Date, default: null },
}, { timestamps: true });

// A transfer can settle exactly one swap. Partial so the many rows still sitting
// at status 'quoted' (no hash yet) don't collide on null.
MallcoinSwapSchema.index(
  { txHash: 1 },
  { unique: true, partialFilterExpression: { txHash: { $type: 'string' } } }
);

module.exports = mongoose.model('MallcoinSwap', MallcoinSwapSchema);
