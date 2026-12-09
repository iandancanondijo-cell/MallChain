/* eslint-env node */
/* global require, module */
const mongoose = require('mongoose');
const { encryptField, decryptField, blindIndex } = require('../utils/fieldEncryption');

// A held signed transaction is at least as sensitive as KYC PII — anyone who
// obtains it can broadcast it verbatim — so it's encrypted at rest the same
// way, not just stored as plaintext because it "looks like" opaque base64.
// Phone numbers are also PII — encrypted at rest like KYC fields. A blind
// index supports exact-match queries (GDPR erasure looks up by phone).
const ENCRYPTED_FIELDS = ['pendingTxBytes', 'phone'];

const MallcoinSaleSchema = new mongoose.Schema({
  saleId: { type: String, required: true, unique: true },
  sellerAddress: { type: String, required: true },
  amount: { type: Number, required: true }, // MLCNS sold
  phone: { type: String },
  phone_blind: { type: String },
  status: {
    type: String,
    // queued_liquidity/resign_required: held, unbroadcast — see
    // pendingTxBytes below and withdrawalLiquidityQueueService.js.
    enum: ['pending', 'broadcasted', 'completed', 'failed', 'queued_liquidity', 'resign_required'],
    default: 'pending',
  },
  txHash: { type: String }, // on-chain sale tx
  burnAmount: { type: Number, default: 0 }, // MLCNS burned
  burnTxHash: { type: String }, // on-chain burn tx
  treasuryAmount: { type: Number, default: 0 }, // MLCNS to treasury
  burnPercentage: { type: Number, default: 30 }, // applied burn rate
  // Whether the burn share really landed on-chain. Until MsgBurnMallcoin
  // existed this step could only ever fail — the backend signed a message type
  // the chain never defined, logged the error, and still described the sale as
  // burned in the treasury ledger. These fields make the difference
  // queryable instead of inferable from the absence of a hash.
  //   executed     — burn tx confirmed (burnTxHash set)
  //   failed       — burn computed but the chain rejected it (see burnError)
  //   not_required — zero burn for this sale
  //   pending      — settlement has not reached the burn step
  burnStatus: {
    type: String,
    enum: ['pending', 'executed', 'failed', 'not_required'],
    default: 'pending',
  },
  burnError: { type: String },
  // Module cumulative burned_total, read from the burn tx itself, so an audit
  // can tie the ledger entry to a chain figure without a second query.
  burnedTotalAfter: { type: Number },
  reason: { type: String },
  // The client-signed tx bytes held while queued_liquidity — decrypted and
  // broadcast once withdrawalLiquidityQueueService.js releases this sale.
  // Cleared back to null once actually broadcast (successfully or not);
  // no reason to retain a spent signed blob.
  pendingTxBytes: { type: String, default: null },
  pendingTxBytesSetAt: { type: Date, default: null },
  createdAt: { type: Date, default: Date.now },
});

// Add indexes for common query patterns
MallcoinSaleSchema.index({ sellerAddress: 1 })
MallcoinSaleSchema.index({ status: 1 })
MallcoinSaleSchema.index({ phone_blind: 1 })
MallcoinSaleSchema.index({ txHash: 1 })
MallcoinSaleSchema.index({ burnTxHash: 1 })
// Failed burns stay queryable: burnStatus:'failed' plus burnError is the record
// of a sale whose burn share was computed but never left circulation, so the
// treasury reconciliation can find them instead of inferring it from a missing
// burnTxHash.
MallcoinSaleSchema.index({ burnStatus: 1 })
MallcoinSaleSchema.index({ createdAt: -1 })
MallcoinSaleSchema.index({ sellerAddress: 1, status: 1 })
MallcoinSaleSchema.index({ status: 1, createdAt: -1 })

// Synchronous, zero-argument pre-hook — Mongoose 9's Kareem middleware runner
// only recognizes this style as promise-returning-or-synchronous. Encrypts
// pendingTxBytes and phone on save, and populates the blind index for phone.
MallcoinSaleSchema.pre('save', function encryptFieldsOnSave() {
  // Blind index must be computed over the PLAINTEXT phone, before the
  // encryption loop below overwrites this.phone with ciphertext. GDPR
  // erasure looks records up by phone_blind = blindIndex(plaintext).
  if (this.isModified('phone') && this.phone != null) {
    this.phone_blind = blindIndex(this.phone);
  }
  for (const field of ENCRYPTED_FIELDS) {
    if (this.isModified(field) && this[field] != null) {
      this[field] = encryptField(this[field]);
    }
  }
});

/** Decrypts pendingTxBytes on a hydrated document or a .lean() plain object. */
function decryptPendingTxBytes(sale) {
  if (!sale || sale.pendingTxBytes == null) return sale?.pendingTxBytes ?? null;
  return decryptField(sale.pendingTxBytes);
}

/**
 * Decrypts phone on a plain object or hydrated document. Every route that
 * reads this field for display must pass its result through this before
 * sending it anywhere.
 */
function decryptMallcoinSalePhone(sale) {
  if (!sale) return sale;
  const plain = typeof sale.toObject === 'function' ? sale.toObject() : { ...sale };
  if (plain.phone != null) plain.phone = decryptField(plain.phone);
  return plain;
}

const MallcoinSaleModel = mongoose.model('MallcoinSale', MallcoinSaleSchema);
MallcoinSaleModel.decryptPendingTxBytes = decryptPendingTxBytes;
MallcoinSaleModel.decryptPhone = decryptMallcoinSalePhone;

module.exports = MallcoinSaleModel;
