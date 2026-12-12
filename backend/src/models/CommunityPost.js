const mongoose = require('mongoose');

const { Schema } = mongoose;

/**
 * One entry in the Community stream.
 *
 * There is no conversation and no recipient: a post belongs to the platform, and
 * every signed-in user reads the same list. That is the whole difference from
 * models/Message.js, which stays participant-gated — nothing from a private
 * thread is copied, linked or projected into this collection.
 *
 * Removal is a flag rather than a delete. In an open space the fact that
 * something was said and then taken down is itself a record an operator needs,
 * and `removedBy` distinguishes the author withdrawing their own words from a
 * moderator taking them away.
 *
 * The author is a reference rather than a copy of their name for the same
 * reason: when the account goes away the post must survive as it was written,
 * reading "deleted account" where the author was (see services/gdprService.js —
 * erasure anonymizes the User row and leaves this document untouched).
 */
const CommunityPostSchema = new Schema({
  authorId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  text: { type: String, required: true, maxlength: 800 },
  likes: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
  removed: { type: Boolean, default: false },
  removedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  removedReason: { type: String, default: null },
  removedAt: { type: Date, default: null },
}, { timestamps: { createdAt: true, updatedAt: false } });

// The read is one query for everyone on the platform, newest first, so the
// time order is the index — not an author filter as it was for DMs.
CommunityPostSchema.index({ createdAt: -1 });
CommunityPostSchema.index({ removed: 1, createdAt: -1 });

module.exports = mongoose.model('CommunityPost', CommunityPostSchema);
