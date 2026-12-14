/**
 * The pre-publication review window.
 *
 * A new top-level post does not reach the stream immediately: it spends twelve
 * minutes in front of the accounts that are online right now, who can agree or
 * disagree. The threshold is a majority of the present accounts (at least two),
 * so the decision scales with the room rather than with a fixed number that
 * would be unreachable on a quiet evening.
 *
 * Three exits, all in one place so REST and the sweep cannot disagree:
 *  - enough agrees  -> published, immediately, with a live push;
 *  - enough disagrees -> rejected, author told the community voted it down;
 *  - the window closes -> published only if agrees outnumber disagrees and at
 *    least two accounts agreed; anything else is rejected.
 *
 * Replies, quotes and reposts are not reviewed: they answer something the room
 * already accepted, and gating them would let a post's opponents stop every
 * reply to it.
 */
const CommunityPost = require('../models/CommunityPost');
const presence = require('./communityPresence');
const { notify } = require('./notify');
const logger = require('../utils/logger');

const REVIEW_WINDOW_MS = 12 * 60 * 1000;
const MIN_AGREES = 2;

/**
 * Votes needed to decide, given how many accounts are online. The author is
 * excluded from the pool: they cannot vote on their own post, so counting them
 * as an available voter would raise the bar by one permanently.
 */
function neededVotes(online, { authorOnline = false } = {}) {
  const pool = Math.max(0, Number(online) - (authorOnline ? 1 : 0));
  return Math.max(MIN_AGREES, Math.ceil(pool / 2));
}

function neededForAuthor(authorId) {
  return neededVotes(presence.onlineCount(), { authorOnline: presence.isOnline(authorId) });
}

function tally(post) {
  const agree = post.review?.agree || [];
  const disagree = post.review?.disagree || [];
  return { agree: agree.length, disagree: disagree.length };
}

function hasVoted(post, userId) {
  const id = String(userId);
  return (post.review?.agree || []).some((voter) => String(voter) === id)
    || (post.review?.disagree || []).some((voter) => String(voter) === id);
}

/** The outcome this post's current state implies, or null while undecided. */
function decide(post, needed, now = Date.now()) {
  const { agree, disagree } = tally(post);
  if (agree >= needed) return 'published';
  if (disagree >= needed) return 'rejected';
  const endsAt = post.review?.endsAt ? new Date(post.review.endsAt).getTime() : 0;
  if (endsAt > 0 && endsAt <= now) {
    return agree > disagree && agree >= MIN_AGREES ? 'published' : 'rejected';
  }
  return null;
}

async function announce(post, outcome, counts, needed) {
  const authorId = String(post.authorId);
  const postId = String(post._id);
  try {
    const feed = require('./communityFeed');
    if (outcome === 'published') {
      const [shaped] = await feed.shapePosts([post], null);
      feed.publish('community:post', shaped);
    }
    feed.publish('community:review', {
      id: postId,
      status: outcome,
      agree: counts.agree,
      disagree: counts.disagree,
      needed,
    });
  } catch (error) {
    logger.error('community-review', 'outcome push failed', error);
  }
  try {
    if (outcome === 'published') {
      await notify(authorId, {
        kind: 'system',
        title: 'Your post is live',
        body: `The community agreed: ${counts.agree} in favour, ${counts.disagree} against. Your post is now in the stream.`,
        data: { postId, route: `/community/post/${postId}` },
      });
    } else {
      await notify(authorId, {
        kind: 'system',
        title: 'The community voted against your post',
        body: `Your post was not published — ${counts.agree} in favour, ${counts.disagree} against. You can edit your thoughts and post again.`,
        data: { postId, route: `/community/u/${authorId}` },
      });
    }
  } catch (error) {
    // The decision is already stored; a missing notification must not undo it.
    logger.warn('community-review', 'author notification failed', error);
  }
}

/**
 * Apply the implied outcome to a pending post. Saves and announces when the
 * post crosses a threshold or its window closes; otherwise returns null.
 */
async function resolve(post, needed) {
  if (!post || post.status !== 'pending') return null;
  const outcome = decide(post, needed);
  if (!outcome) return null;
  post.status = outcome;
  if (post.review) post.review.resolvedAt = new Date();
  await post.save();
  const counts = tally(post);
  await announce(post, outcome, counts, needed);
  return { outcome, ...counts };
}

/** Close every pending window that has run out. Called by jobs/communityReviewSweep. */
async function sweep({ limit = 50 } = {}) {
  const pending = await CommunityPost
    .find({ status: 'pending', 'review.endsAt': { $lte: new Date() } })
    .sort({ 'review.endsAt': 1 })
    .limit(limit);
  let published = 0;
  let rejected = 0;
  for (const post of pending) {
    // The threshold is read now, not when the post was created: the room that
    // was present for the window is the one whose majority decided.
    const needed = neededForAuthor(post.authorId);
    const result = await resolve(post, needed);
    if (result?.outcome === 'published') published += 1;
    if (result?.outcome === 'rejected') rejected += 1;
  }
  return { scanned: pending.length, published, rejected };
}

module.exports = {
  REVIEW_WINDOW_MS,
  MIN_AGREES,
  neededVotes,
  neededForAuthor,
  tally,
  hasVoted,
  decide,
  resolve,
  sweep,
};
