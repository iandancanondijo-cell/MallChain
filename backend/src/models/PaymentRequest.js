const mongoose = require('mongoose');

const { Schema } = mongoose;

/**
 * A shareable request for MALL, settled by an ordinary on-chain transfer.
 *
 * The request itself never holds or moves funds: it names an amount, a note
 * and the address it wants to be paid at, and settlement is proven by reading
 * the chain afterwards. Two fields make that proof possible:
 *
 *  - `payTo` is snapshotted at creation. The requester's account may relink a
 *    wallet later, but a link already shared must keep resolving to the one
 *    address its payer was told to pay.
 *  - `paidTxHash` is recorded only after the transaction is read back from the
 *    chain and checked against `payTo` and `amount`, so "paid" on this row is
 *    evidence rather than a claim.
 */
const PaymentRequestSchema = new Schema({
  token: { type: String, required: true, unique: true },
  requesterId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  payTo: { type: String, required: true },
  amount: { type: Number, required: true, min: 0.000001 },
  memo: { type: String, default: '', maxlength: 140 },
  /** Set when the request was addressed to one person; null means anyone with the link. */
  payerId: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  status: { type: String, enum: ['open', 'paid', 'cancelled'], default: 'open', index: true },
  paidBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  paidTxHash: { type: String, default: null },
  paidAt: { type: Date, default: null },
  expiresAt: { type: Date, required: true },
}, { timestamps: { createdAt: true, updatedAt: false } });

PaymentRequestSchema.index({ requesterId: 1, createdAt: -1 });
PaymentRequestSchema.index({ payerId: 1, status: 1 });
PaymentRequestSchema.index({ paidBy: 1, paidAt: -1 });

module.exports = mongoose.models.PaymentRequest
  || mongoose.model('PaymentRequest', PaymentRequestSchema);
