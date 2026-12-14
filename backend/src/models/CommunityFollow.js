const mongoose = require('mongoose');

const { Schema } = mongoose;

/**
 * One directed follow edge: `followerId` follows `followingId`.
 *
 * A pair is unique — following twice is the same edge, not a second one — and
 * the two directions are independent rows, so A following B says nothing about
 * B following A. Counts are derived from this collection rather than cached on
 * the User row, because a follow is a social fact that must survive an account
 * rename and is cheap enough to count at render time.
 */
const CommunityFollowSchema = new Schema({
  followerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  followingId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
}, { timestamps: { createdAt: true, updatedAt: false } });

CommunityFollowSchema.index({ followerId: 1, followingId: 1 }, { unique: true });
CommunityFollowSchema.index({ followingId: 1, createdAt: -1 });

module.exports = mongoose.model('CommunityFollow', CommunityFollowSchema);
