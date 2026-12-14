/**
 * What a post pays its author for being engaged with.
 *
 * The reward is MLPTS, not MLCNS: MLPTS is the platform's points currency and
 * every issuance is visible to the conversion path (GATE 61), so a runaway
 * reward table would show up as a conversion obligation. The table below is
 * deliberately small and the caps below it are the real safety rail:
 *
 *   like 0.02 · reply 0.10 · repost 0.10 · quote 0.15 MLPTS
 *   per post 2.00 MLPTS · per author 10.00 MLPTS in any rolling 24 hours
 *
 * At the current MLPTS peg that is at most a few tens of shillings a day for
 * the most prolific account — enough to make a good post worth writing, far
 * below what would let engagement farming put the conversion pool in debt.
 *
 * Three rules keep the counters honest:
 *  - the actor never earns for their own post;
 *  - one reward per (post, actor, kind), so a like toggled off and on again,
 *    or a double-submitted reply, cannot be farmed (CommunityReward's unique
 *    index is the guard, not the route's in-memory check);
 *  - wallet-first: an author without a linked wallet is not paid, because
 *    MLPTS that cannot reach MallPointAccount would be points the conversion
 *    path cannot see.
 *
 * Awards run after the social action's response; a reward failure is logged
 * and never turns a successful like into an error.
 */
const { Types } = require('mongoose');
const CommunityPost = require('../models/CommunityPost');
const CommunityReward = require('../models/CommunityReward');
const User = require('../models/user');
const { syncMallPointAccount } = require('./mallpointsService');
const logger = require('../utils/logger');

const RATES = Object.freeze({
  like: 0.02,
  reply: 0.10,
  repost: 0.10,
  quote: 0.15,
});

const PER_POST_CAP = 2;
const DAILY_CAP = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

function validId(value) {
  return Types.ObjectId.isValid(String(value || ''));
}

/**
 * Pay the author of `postId` for one engagement by `actorId`.
 *
 * Returns `{ points, rewardPoints }` when a credit happened, or null when the
 * action earns nothing (self, duplicate, capped, walletless, unpublished).
 */
async function award({ postId, authorId, actorId, kind }) {
  const rate = RATES[kind];
  if (!rate) return null;
  if (!validId(postId) || !validId(authorId) || !validId(actorId)) return null;
  if (String(authorId) === String(actorId)) return null;

  try {
    const post = await CommunityPost.findById(postId).select('status rewardPoints removed').lean();
    if (!post || post.removed) return null;
    if ((post.status || 'published') !== 'published') return null;
    const already = Number(post.rewardPoints || 0);
    const perPostRoom = Math.max(0, PER_POST_CAP - already);
    if (perPostRoom <= 0) return null;

    // Wallet-first: check before writing the ledger, so a walletless author
    // leaves no reward record that looks paid but cannot convert.
    const author = await User.findById(authorId).select('walletAddress');
    if (!author) return null;
    const plainAuthor = User.decryptUserPii(author);
    const walletAddress = plainAuthor.walletAddress || null;
    if (!walletAddress) {
      logger.info('community-rewards', 'author has no linked wallet; engagement is not paid', {
        authorId: String(authorId),
        postId: String(postId),
        kind,
      });
      return null;
    }

    const since = new Date(Date.now() - DAY_MS);
    const [daily] = await CommunityReward.aggregate([
      { $match: { authorId: new Types.ObjectId(String(authorId)), createdAt: { $gte: since } } },
      { $group: { _id: null, total: { $sum: '$points' } } },
    ]);
    const dailyRoom = Math.max(0, DAILY_CAP - Number(daily?.total || 0));
    if (dailyRoom <= 0) return null;

    const points = Number(Math.min(rate, perPostRoom, dailyRoom).toFixed(4));
    if (points <= 0) return null;

    let ledger;
    try {
      ledger = await CommunityReward.create({
        postId,
        authorId,
        actorId,
        kind,
        points,
      });
    } catch (error) {
      // The unique (post, actor, kind) index is the exactly-once gate.
      if (error?.code === 11000) return null;
      throw error;
    }

    let rewardPoints;
    try {
      await syncMallPointAccount(walletAddress, points, null, {
        userId: String(authorId),
        flow: 'community_engagement',
        note: `community ${kind}`,
      });
      await User.updateOne({ _id: authorId }, { $inc: { mlpts_balance: points } });
      // Read the incremented total back rather than adding to the snapshot read
      // above: two engagements landing together would both compute from the
      // same stale value and the live push would under-report the post's total.
      const updated = await CommunityPost.findOneAndUpdate(
        { _id: postId },
        { $inc: { rewardPoints: points } },
        { new: true, projection: { rewardPoints: 1 } },
      ).lean();
      rewardPoints = Number(Number(updated?.rewardPoints ?? already + points).toFixed(4));
    } catch (error) {
      // Keep the ledger and the balance in step: remove the row and undo the
      // account credit if either side failed after it was written.
      await CommunityReward.deleteOne({ _id: ledger._id }).catch(() => {});
      await syncMallPointAccount(walletAddress, -points, null, {
        userId: String(authorId),
        flow: 'community_engagement_rollback',
      }).catch(() => {});
      throw error;
    }

    try {
      if (global.io) {
        global.io.to('community:feed').emit('community:reward', {
          id: String(postId),
          rewardPoints,
        });
      }
    } catch {
      // Live delivery is a convenience; the next read carries the number.
    }
    return { points, rewardPoints };
  } catch (error) {
    logger.warn('community-rewards', 'engagement reward failed (non-fatal)', {
      postId: String(postId),
      authorId: String(authorId),
      kind,
      error: error?.message || String(error),
    });
    return null;
  }
}

module.exports = { RATES, PER_POST_CAP, DAILY_CAP, award };
