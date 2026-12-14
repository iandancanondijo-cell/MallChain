const mongoose = require('mongoose');

const { Schema } = mongoose;

/**
 * One engagement reward paid to a post's author.
 *
 * Kept as a ledger rather than only a counter on the post because the two
 * guards against runaway issuance need history: one reward per (post, actor,
 * kind) makes un-like-then-re-like a no-op, and the rolling daily cap is a sum
 * over this collection. `points` is written at award time, so changing the rate
 * table later cannot rewrite what was already paid.
 *
 * Deletion of the post does not delete these rows: the MLPTS was already
 * credited to the author's balance, and a ledger that forgets a payment is not
 * a ledger.
 */
const CommunityRewardSchema = new Schema({
  postId: { type: Schema.Types.ObjectId, ref: 'CommunityPost', required: true, index: true },
  authorId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  actorId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  kind: { type: String, enum: ['like', 'reply', 'repost', 'quote'], required: true },
  points: { type: Number, required: true, min: 0 },
}, { timestamps: { createdAt: true, updatedAt: false } });

// The exactly-once guard. A duplicate like after an un-like, a double-clicked
// reply button and two sockets reacting at the same instant all collide here.
CommunityRewardSchema.index({ postId: 1, actorId: 1, kind: 1 }, { unique: true });
// The rolling daily cap is a range scan over one author's recent rows.
CommunityRewardSchema.index({ authorId: 1, createdAt: -1 });

module.exports = mongoose.model('CommunityReward', CommunityRewardSchema);
