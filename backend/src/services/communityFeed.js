/**
 * The Community stream's read model.
 *
 * One collection, one room, one list: every post is addressed to the platform
 * rather than to a person, so "who can see this" has exactly one answer —
 * everyone. That is the whole difference from routes/messaging.js, and it is why
 * the shaping lives here instead of in the route: the REST read and the live
 * socket push have to hand the client identical objects, or the row that arrives
 * from `community:post` re-renders as something different from the same row read
 * back after a refresh.
 *
 * The feed is shaped like a timeline rather than a message log:
 *  - top-level rows are posts, reposts and quotes (`parentId: null`);
 *  - replies live under their root and never appear in the main stream;
 *  - a repost row carries the original under `repostOf`, so the client can show
 *    "Reposted by @ada" above the same card everyone else sees.
 *
 * `market:feed` (services/marketActivityFeed.js) is the structural precedent:
 * join the room, receive a bounded backlog, then receive deltas.
 */
const { Types } = require('mongoose');
const CommunityPost = require('../models/CommunityPost');
const CommunityFollow = require('../models/CommunityFollow');
const CommunityTip = require('../models/CommunityTip');
const User = require('../models/user');
const logger = require('../utils/logger');
const { privacyByAccount, isDiscoverable } = require('../utils/profileVisibility');
const { usernameOf, usernameLabel } = require('../utils/publicIdentity');
const { blockedIdsFor } = require('./communityBlocks');

const ROOM = 'community:feed';
const MAX_TEXT = 800;
const MAX_MEDIA = 4;
const MAX_POLL_OPTIONS = 4;
const MAX_POLL_OPTION_TEXT = 40;
const MAX_HASHTAGS = 10;
const BACKLOG = 50;
const MAX_PAGE = 100;
const MAX_REPLIES = 200;

const HASHTAG_RE = /#([\p{L}\p{N}_]{1,40})/gu;

/** Lower-cased, de-duplicated topic tags in the order they were typed. */
function extractHashtags(text) {
  const tags = [];
  for (const match of String(text || '').matchAll(HASHTAG_RE)) {
    const tag = match[1].toLowerCase();
    if (!tags.includes(tag)) tags.push(tag);
    if (tags.length >= MAX_HASHTAGS) break;
  }
  return tags;
}

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The name a reader sees for an author.
 *
 * `isDiscoverable` fails closed — an unreadable settings document hides the name
 * rather than publishing it — because this is the one place a username that used
 * to be private becomes visible to every account on the chain. Email is never
 * consulted: it is encrypted at rest and is not a display name.
 *
 * An erased account is the one author whose name is answered without asking the
 * privacy settings: the post survives exactly as it was written, and the author
 * reads "deleted account" — the anonymized User row (or a missing one) is the
 * signal. That is a product rule, not a privacy one, so discoverability cannot
 * bring a name back.
 *
 * There is no `mine`/`from` field, following messaging.js: the room broadcasts to
 * every subscriber including the author's own other tabs, so any server-side
 * answer about ownership would be wrong for someone reading it. Clients compare
 * `authorId` to their own account id. `liked`/`bookmarked`/`reposted` are the
 * per-viewer fields and they are filled in only when a viewer id is passed (REST
 * reads, the socket join primer) — a broadcast cannot know who is listening, so
 * its rows carry `false` and clients keep their own truth after a toggle.
 */
function shapePoll(poll, viewerId) {
  if (!poll || !Array.isArray(poll.options) || poll.options.length === 0) return null;
  const options = poll.options.map((option) => ({
    text: option.text,
    votes: Array.isArray(option.votes) ? option.votes.length : 0,
  }));
  const total = options.reduce((sum, option) => sum + option.votes, 0);
  const myVote = viewerId
    ? poll.options.findIndex((option) => Array.isArray(option.votes)
      && option.votes.some((voter) => String(voter) === String(viewerId)))
    : -1;
  return {
    options,
    total,
    myVote: myVote >= 0 ? myVote : null,
    endsAt: poll.endsAt || null,
  };
}

function shapeRow(p, viewerId, ctx) {
  const author = ctx.authors.get(String(p.authorId)) || {};
  const authorId = String(p.authorId);
  const erased = !ctx.authors.has(authorId) || Boolean(author.erasedAt);
  const named = erased ? false : isDiscoverable(ctx.privacy, authorId);
  const likes = Array.isArray(p.likes) ? p.likes : [];
  const bookmarks = Array.isArray(p.bookmarks) ? p.bookmarks : [];
  const reposts = Array.isArray(p.reposts) ? p.reposts : [];
  const media = Array.isArray(p.media) ? p.media : [];
  const repostOf = p.repostOf ? ctx.originals.get(String(p.repostOf)) || null : null;
  const kind = repostOf
    ? (p.text || media.length || p.poll ? 'quote' : 'repost')
    : (p.parentId ? 'reply' : 'post');
  const status = p.status || 'published';
  const agree = Array.isArray(p.review?.agree) ? p.review.agree : [];
  const disagree = Array.isArray(p.review?.disagree) ? p.review.disagree : [];
  const myVote = viewerId
    ? (agree.some((id) => String(id) === String(viewerId))
      ? 'agree'
      : disagree.some((id) => String(id) === String(viewerId)) ? 'disagree' : null)
    : null;

  return {
    id: String(p._id),
    text: p.text || '',
    ts: p.createdAt,
    authorId,
    author: erased ? 'Deleted account' : named ? usernameLabel(author, 'Member') : 'Member',
    username: erased || !named ? null : usernameOf(author),
    avatarUrl: erased ? null : (named ? author.avatarUrl || null : null),
    deleted: erased,
    likes: likes.length,
    liked: viewerId ? likes.some((id) => String(id) === String(viewerId)) : false,
    bookmarked: viewerId ? bookmarks.some((id) => String(id) === String(viewerId)) : false,
    reposted: viewerId ? reposts.some((id) => String(id) === String(viewerId)) : false,
    replies: Number(p.replyCount || 0),
    reposts: reposts.length,
    quotes: Number(p.quoteCount || 0),
    media,
    hashtags: Array.isArray(p.hashtags) ? p.hashtags : [],
    poll: shapePoll(p.poll, viewerId),
    parentId: p.parentId ? String(p.parentId) : null,
    rootId: p.rootId ? String(p.rootId) : null,
    kind,
    status,
    rewardPoints: Number(p.rewardPoints || 0),
    // Tips are the one Community number that is money. The total rides on the
    // post; the viewer's own contribution is filled only when a viewer id was
    // passed, because a broadcast row cannot know who is reading it — the same
    // rule liked/bookmarked/reposted follow.
    tips: {
      total: Number(p.tipPoints || 0),
      myTotal: viewerId ? Math.round((ctx.myTips?.get(String(p._id)) || 0) * 100) / 100 : 0,
      onchainTotal: Number(p.tipMlcns || 0),
    },
    // Only a post under review carries the tally; a published row's history is
    // not a public vote record.
    review: status === 'pending'
      ? {
        agree: agree.length,
        disagree: disagree.length,
        myVote,
        endsAt: p.review?.endsAt || null,
      }
      : null,
    repostOf,
  };
}

async function shapePosts(posts, viewerId = null, { withOriginals = true } = {}) {
  const authorIds = [...new Set(posts.map((p) => String(p.authorId)))];
  const [authors, privacy] = await Promise.all([
    authorIds.length
      ? User.find({ _id: { $in: authorIds } }).select('username name avatarUrl erasedAt').lean()
      : [],
    privacyByAccount(authorIds),
  ]);
  const ctx = {
    authors: new Map(authors.map((u) => [String(u._id), u])),
    privacy,
    originals: new Map(),
  };

  if (withOriginals) {
    const originIds = [...new Set(posts.filter((p) => p.repostOf).map((p) => String(p.repostOf)))];
    if (originIds.length) {
      const originals = await CommunityPost.find({ _id: { $in: originIds } }).lean();
      const shaped = await shapePosts(originals, viewerId, { withOriginals: false });
      shaped.forEach((row) => ctx.originals.set(row.id, row));
    }
  }

  // One aggregate for the whole page rather than per row: the viewer's own
  // tipped total on each post. Broadcast shaping (no viewer id) skips it.
  if (viewerId && posts.length && Types.ObjectId.isValid(String(viewerId))) {
    const rows = await CommunityTip.aggregate([
      {
        $match: {
          postId: { $in: posts.map((p) => p._id) },
          tipperId: new Types.ObjectId(String(viewerId)),
          // Only the MLPTS rail contributes to `myTotal`; a chain transfer is
          // already recorded on-chain and is denominated differently.
          rail: { $ne: 'mcns' },
        },
      },
      { $group: { _id: '$postId', total: { $sum: '$amount' } } },
    ]);
    ctx.myTips = new Map(rows.map((row) => [String(row._id), Number(row.total) || 0]));
  }

  return posts.map((p) => shapeRow(p, viewerId, ctx));
}

/** Newest first. `before` is the createdAt of the last row the client already has. */
async function listPosts({
  before = null,
  limit = BACKLOG,
  viewerId = null,
  tab = null,
  authorId = null,
  tag = null,
  q = null,
  parentId = undefined,
  likesOf = null,
  bookmarkedBy = null,
  mediaOnly = false,
} = {}) {
  const size = Math.min(Math.max(Number(limit) || BACKLOG, 1), MAX_PAGE);
  // A pending or rejected post is not part of the stream; `$nin` also matches
  // rows written before the status field existed, which are published by
  // definition (the schema default).
  const query = { removed: false, status: { $nin: ['pending', 'rejected'] } };

  // The main stream is top-level rows only; a thread read names its parent.
  if (parentId !== undefined) {
    query.parentId = parentId;
  } else {
    query.parentId = null;
  }

  if (before) {
    const since = new Date(before);
    if (!Number.isNaN(since.getTime())) query.createdAt = { $lt: since };
  }
  const blocked = await blockedIdsFor(viewerId);

  let authorConstraint = null;
  if (authorId) {
    if (blocked.includes(String(authorId))) return [];
    authorConstraint = String(authorId);
  }
  if (tab === 'following' && viewerId) {
    const edges = await CommunityFollow.find({ followerId: viewerId }).select('followingId').lean();
    const allowed = [String(viewerId), ...edges.map((edge) => String(edge.followingId))]
      .filter((id) => !blocked.includes(id));
    authorConstraint = { $in: allowed };
  }
  if (!authorConstraint && blocked.length) authorConstraint = { $nin: blocked };
  if (authorConstraint) query.authorId = authorConstraint;

  if (tag) query.hashtags = String(tag).toLowerCase();
  if (q) query.text = new RegExp(escapeRegex(q).slice(0, 120), 'i');
  if (likesOf) query.likes = String(likesOf);
  if (bookmarkedBy) query.bookmarks = String(bookmarkedBy);
  if (mediaOnly) query['media.0'] = { $exists: true };

  const posts = await CommunityPost.find(query).sort({ createdAt: -1 }).limit(size).lean();
  return shapePosts(posts, viewerId);
}

/** One post and every reply under its root, oldest first so threads read down. */
async function getThread(postId, viewerId = null) {
  const post = await CommunityPost.findById(postId).lean();
  if (!post || post.removed) return null;
  // A row still under review (or one the room rejected) has no thread to read.
  if ((post.status || 'published') !== 'published') return null;
  const blocked = await blockedIdsFor(viewerId);
  if (blocked.includes(String(post.authorId))) return null;
  const [shaped] = await shapePosts([post], viewerId);
  const rootId = post.rootId ? String(post.rootId) : String(post._id);
  const replies = await CommunityPost
    .find({
      rootId,
      removed: false,
      parentId: { $ne: null },
      status: { $nin: ['pending', 'rejected'] },
      ...(blocked.length ? { authorId: { $nin: blocked } } : {}),
    })
    .sort({ createdAt: 1 })
    .limit(MAX_REPLIES)
    .lean();
  return { post: shaped, replies: await shapePosts(replies, viewerId) };
}

/** An author's own posts still inside a review window, oldest first. */
async function listPending(authorId, viewerId = null) {
  const rows = await CommunityPost
    .find({ authorId: String(authorId), status: 'pending', removed: false })
    .sort({ createdAt: 1 })
    .limit(20)
    .lean();
  return shapePosts(rows, viewerId);
}

/**
 * Posts waiting on the room: everyone else's pending rows, oldest window
 * first. Blocked authors and the viewer's own posts are excluded — the author
 * does not vote on their own post, and a blocked pair never sees each other.
 */
async function listReviewQueue({ viewerId, limit = 20 } = {}) {
  const blocked = await blockedIdsFor(viewerId);
  const exclude = [String(viewerId), ...blocked];
  const rows = await CommunityPost
    .find({ status: 'pending', removed: false, authorId: { $nin: exclude } })
    .sort({ 'review.endsAt': 1 })
    .limit(Math.min(Math.max(Number(limit) || 20, 1), 50))
    .lean();
  return shapePosts(rows, viewerId);
}

/** The Newest-first rows that belong to one account, by tab. */
async function listUserPosts({ authorId, tab = 'posts', viewerId = null, before = null, limit = BACKLOG } = {}) {
  if (tab === 'replies') {
    const rows = await listPosts({ parentId: { $ne: null }, authorId, viewerId, before, limit });
    return rows;
  }
  if (tab === 'likes') {
    if (!viewerId) return [];
    return listPosts({ likesOf: viewerId, viewerId, before, limit });
  }
  if (tab === 'media') {
    return listPosts({ authorId, viewerId, before, limit, mediaOnly: true });
  }
  return listPosts({ authorId, viewerId, before, limit });
}

/**
 * Push one already-shaped payload to everyone watching the stream.
 *
 * Callers run this after the response is sent, so a socket layer that is missing
 * costs live delivery only — never a post that persisted fine. The try/catch is
 * what makes that claim true rather than aspirational: `global.io` exists for the
 * whole process lifetime once index.js wires it, but `.to().emit()` can still
 * throw on a server mid-shutdown, and the route's own catch would then try to
 * answer a request that is already answered. messaging.js sets the same
 * precedent with `global.io`.
 */
function publish(event, payload) {
  if (!global.io) return;
  try {
    global.io.to(ROOM).emit(event, payload);
  } catch (error) {
    logger.error('community', 'live delivery failed; the post is still stored', error);
  }
}

/** Hashtag counts over the recent window, most-used first. */
async function trends({ days = 7, limit = 10, viewerId = null } = {}) {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const blocked = await blockedIdsFor(viewerId);
  const match = {
    removed: false,
    status: { $nin: ['pending', 'rejected'] },
    createdAt: { $gte: since },
    hashtags: { $exists: true, $ne: [] },
  };
  if (blocked.length) match.authorId = { $nin: blocked };
  const rows = await CommunityPost.aggregate([
    { $match: match },
    { $unwind: '$hashtags' },
    { $group: { _id: '$hashtags', posts: { $sum: 1 } } },
    { $sort: { posts: -1, _id: 1 } },
    { $limit: limit },
  ]);
  return rows.map((row) => ({ tag: row._id, posts: row.posts }));
}

module.exports = {
  ROOM,
  MAX_TEXT,
  MAX_MEDIA,
  MAX_POLL_OPTIONS,
  MAX_POLL_OPTION_TEXT,
  MAX_HASHTAGS,
  BACKLOG,
  MAX_PAGE,
  MAX_REPLIES,
  extractHashtags,
  shapePosts,
  listPosts,
  getThread,
  listUserPosts,
  listPending,
  listReviewQueue,
  trends,
  publish,
};
