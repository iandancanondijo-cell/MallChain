const mongoose = require('mongoose');

const { Schema } = mongoose;

/**
 * A social signal addressed to one member: liked, replied to, reposted or
 * followed you.
 *
 * This is deliberately separate from the platform notification engine. The
 * engine is a delivery system (templates, email, per-category policy) and a
 * like is not worth an e-mail; the in-app Notifications tab is a feed of its
 * own. Keeping the row here means reading that tab never depends on delivery
 * preferences, and a failed e-mail can never lose the event.
 *
 * `recipientId` is always the account being told; `actorId` is who did it. Self
 * events are never written. Events are best-effort: the caller ignores write
 * failures so a social action never fails because its notification did.
 */
const CommunityEventSchema = new Schema({
  type: { type: String, enum: ['like', 'reply', 'repost', 'quote', 'follow', 'mention'], required: true },
  actorId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  recipientId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  postId: { type: Schema.Types.ObjectId, ref: 'CommunityPost', default: null },
  // Short excerpt of the reply/quote so the tab reads without a second fetch.
  excerpt: { type: String, default: null },
  readAt: { type: Date, default: null },
}, { timestamps: { createdAt: true, updatedAt: false } });

CommunityEventSchema.index({ recipientId: 1, createdAt: -1 });
CommunityEventSchema.index({ recipientId: 1, readAt: 1 });

module.exports = mongoose.model('CommunityEvent', CommunityEventSchema);
