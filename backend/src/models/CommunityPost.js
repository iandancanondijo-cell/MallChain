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
 *
 * Conversation structure (X-style feed):
 *  - `parentId` is the post being replied to; `rootId` is the top-level post of
 *    the thread, so a detail view is one indexed query rather than a walk.
 *  - `repostOf` marks a row as a repost (empty text) or a quote (text present);
 *    repost rows are feed entries of their own, which is what lets a follower
 *    see them even after the repost button state is toggled.
 *  - Reply/repost counters live on the row so a list render never fans out.
 *
 * A poll is embedded with one vote list per option. That keeps the tally and
 * the voter's own choice in the same document the feed already reads; there is
 * no separate collection to keep consistent.
 */
const PollOptionSchema = new Schema({
  text: { type: String, required: true, maxlength: 40 },
  votes: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
}, { _id: false });

const CommunityPostSchema = new Schema({
  authorId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  // A repost row has no words of its own; replies may be media-only. The route
  // still refuses a row that carries neither text, media, a repost target nor
  // a poll, so "empty post" is a validation rule rather than a schema accident.
  text: { type: String, default: '', maxlength: 800 },
  parentId: { type: Schema.Types.ObjectId, ref: 'CommunityPost', default: null, index: true },
  rootId: { type: Schema.Types.ObjectId, ref: 'CommunityPost', default: null, index: true },
  repostOf: { type: Schema.Types.ObjectId, ref: 'CommunityPost', default: null, index: true },
  media: { type: [String], default: [] },
  hashtags: { type: [String], default: [], index: true },
  likes: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
  bookmarks: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
  // Accounts that reposted this row. The count is the array length, and the
  // presence of the viewer is the button state, so neither needs its own query.
  reposts: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
  replyCount: { type: Number, default: 0 },
  quoteCount: { type: Number, default: 0 },
  poll: {
    type: new Schema({
      options: { type: [PollOptionSchema], default: [] },
      endsAt: { type: Date, default: null },
    }, { _id: false }),
    default: null,
  },
  // Publication state. A new top-level post starts `pending` and spends one
  // review window before it reaches the stream (see services/communityReview.js);
  // replies, quotes and reposts publish immediately. `published` is the default
  // so every row written before this field existed keeps its old meaning
  // instead of vanishing from the feed on deploy.
  status: {
    type: String,
    enum: ['pending', 'published', 'rejected'],
    default: 'published',
    index: true,
  },
  // The review window's tally. `agree`/`disagree` are one entry per account and
  // the same arrays the vote route edits, so a user's own choice and the totals
  // are one read. Null on rows that never entered review.
  review: {
    type: new Schema({
      endsAt: { type: Date, default: null },
      agree: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
      disagree: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
      resolvedAt: { type: Date, default: null },
    }, { _id: false }),
    default: null,
  },
  // Total MLPTS this post has paid its author for engagement, mirrored from
  // models/CommunityReward.js so a feed render never sums a ledger. Capped by
  // services/communityRewards.js.
  rewardPoints: { type: Number, default: 0, min: 0 },
  // Total MLPTS readers have tipped the author, mirrored from
  // models/CommunityTip.js for the same reason: the feed never sums a ledger.
  tipPoints: { type: Number, default: 0, min: 0 },
  // Total MLCNS tipped on-chain, same mirror for the on-chain rail.
  tipMlcns: { type: Number, default: 0, min: 0 },
  removed: { type: Boolean, default: false },
  removedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  removedReason: { type: String, default: null },
  removedAt: { type: Date, default: null },
}, { timestamps: { createdAt: true, updatedAt: false } });

// The read is one query for everyone on the platform, newest first, so the
// time order is the index — not an author filter as it was for DMs.
CommunityPostSchema.index({ createdAt: -1 });
CommunityPostSchema.index({ removed: 1, createdAt: -1 });
CommunityPostSchema.index({ parentId: 1, createdAt: -1 });
CommunityPostSchema.index({ rootId: 1, createdAt: 1 });
CommunityPostSchema.index({ authorId: 1, removed: 1, createdAt: -1 });
// The review queue is "pending posts, oldest window first", and the sweep is
// "pending posts whose window has closed".
CommunityPostSchema.index({ status: 1, 'review.endsAt': 1 });

module.exports = mongoose.model('CommunityPost', CommunityPostSchema);
