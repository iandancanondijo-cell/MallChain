const mongoose = require('mongoose');

const { Schema } = mongoose;

/**
 * One tip from a reader to a post's author, on either rail:
 *  - `mlpts`: an off-chain balance move (custodial MLPTS);
 *  - `mcns`: an on-chain MLCNS transfer the tipper signed, verified here against
 *    the chain's own record of the transaction.
 *
 * This is a ledger of real balance movement, not a counter: the post carries
 * `tipPoints` and `tipMlcns` only so a feed render never sums this collection,
 * and the sum here is what can be audited when a balance and a post disagree.
 *
 * `key` is the client's idempotency key. A double-clicked Send, a retried
 * request after a dropped response and two open tabs all carry the same key, and
 * the unique (tipperId, key) index turns the second write into a no-op instead
 * of a second transfer. Tips are the only Community action that moves value
 * between accounts, so retries are the norm rather than an edge case.
 *
 * For the on-chain rail `txHash` is the transfer's hash: one chain transfer can
 * only back one recorded tip, which the unique partial index enforces.
 *
 * `authorId` is denormalized from the post so the author's incoming-tip history
 * is one indexed read even after the post is removed.
 */
const CommunityTipSchema = new Schema({
  postId: { type: Schema.Types.ObjectId, ref: 'CommunityPost', required: true, index: true },
  authorId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  tipperId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  rail: { type: String, enum: ['mlpts', 'mcns'], default: 'mlpts', index: true },
  amount: { type: Number, required: true, min: 0.01, max: 100 },
  memo: { type: String, default: '', maxlength: 120 },
  key: { type: String, required: true, maxlength: 64 },
  txHash: { type: String, default: null },
  payerAddress: { type: String, default: '' },
  payeeAddress: { type: String, default: '' },
}, { timestamps: { createdAt: true, updatedAt: false } });

// The exactly-once guard. Same key from one tipper never moves money twice.
CommunityTipSchema.index({ tipperId: 1, key: 1 }, { unique: true });
// One chain transaction cannot back two tip records.
CommunityTipSchema.index(
  { txHash: 1 },
  { unique: true, partialFilterExpression: { txHash: { $type: 'string' } } },
);
// A post's incoming total, newest first.
CommunityTipSchema.index({ postId: 1, createdAt: -1 });
// An author's tip history.
CommunityTipSchema.index({ authorId: 1, createdAt: -1 });

module.exports = mongoose.model('CommunityTip', CommunityTipSchema);
