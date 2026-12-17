/**
 * Community routes — the X-style social timeline.
 *
 * Reads are unrestricted between accounts and writes are restricted to their
 * author. A post is addressed to Mallchain rather than to a person, so the only
 * gate on the read path is being signed in, and the only gate on the write path
 * is authorship. Nothing from a private thread (routes/messaging.js) is copied,
 * linked or projected into this space.
 *
 * The shape of the timeline, in X's terms:
 *  - posts, reposts and quotes are top-level rows (`parentId: null`);
 *  - replies hang under a root (`parentId`/`rootId`) and never enter the Home
 *    stream;
 *  - a plain repost is a pointer row (`repostOf`, empty text) so a follower sees
 *    it in time order, while the original's `reposts` array is the button state;
 *  - a quote is a row carrying `repostOf` *and* its author's own words.
 *
 * Three things a private thread can skip and an open space cannot:
 *  - a length cap and a per-account rate limit, because one oversized or
 *    machine-gun post is delivered to every socket on the platform;
 *  - removal by someone other than the author, so "any user can say anything"
 *    has an operator as its counterweight. Admin removals go through the
 *    tamper-evident audit chain like every other privileged action;
 *  - media restricted to this platform's own upload path, so a post cannot be
 *    used to make every reader load a third-party tracker.
 */
const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const { createUserLimiter } = require('../middleware/rateLimiter');
const CommunityPost = require('../models/CommunityPost');
const CommunityFollow = require('../models/CommunityFollow');
const CommunityEvent = require('../models/CommunityEvent');
const CommunityBlock = require('../models/CommunityBlock');
const User = require('../models/user');
const UserSettings = require('../models/UserSettings');
const feed = require('../services/communityFeed');
const presence = require('../services/communityPresence');
const review = require('../services/communityReview');
const rewards = require('../services/communityRewards');
const tips = require('../services/communityTips');
const { blockedIdsFor, isBlockedPair } = require('../services/communityBlocks');
const { getWalletBalance } = require('../services/mallcoinService');
const { appendAuditEvent } = require('../services/auditChainService');
const logger = require('../utils/logger');
const { respondDriverError } = require('../utils/respondFailure');
const { privacyByAccount, isDiscoverable } = require('../utils/profileVisibility');
const { usernameOf, usernameLabel } = require('../utils/publicIdentity');

const ID_RE = /^[0-9a-fA-F]{24}$/;

// Media has to have arrived through POST /api/upload/community, so it is always
// a path this server serves. An absolute form is accepted because the client may
// store the API origin, but the path itself is not negotiable: an external URL
// here would make every reader of the post fetch it from a third party.
const MEDIA_RE = /^(?:https?:\/\/[A-Za-z0-9.:-]+)?\/uploads\/community\/[A-Za-z0-9._-]+$/;

// Six posts a minute per account: generous for a person typing thoughts, far
// below what a script needs to bury the stream. createUserLimiter skips admins, so
// an operator posting announcements is not throttled.
const postLimiter = createUserLimiter({
  windowMs: 60 * 1000,
  max: 6,
  message: {
    error: 'rate_limit_exceeded',
    message: 'You are posting too quickly. Wait a minute before the next one.',
  },
});

// Likes, follows, votes and bookmarks are cheap single-row writes, but they are
// also the actions a script would hammer to inflate a count.
const actionLimiter = createUserLimiter({
  windowMs: 60 * 1000,
  max: 120,
  message: {
    error: 'rate_limit_exceeded',
    message: 'You are doing that too quickly. Give it a moment.',
  },
});

// A tip is the one Community action that moves money. It costs two balance
// writes and two on-chain syncs, so it gets its own, much tighter ceiling:
// twenty a minute is generous for a person thanking a post.
const tipLimiter = createUserLimiter({
  windowMs: 60 * 1000,
  max: 20,
  message: {
    error: 'rate_limit_exceeded',
    message: 'You are tipping too quickly. Give it a moment.',
  },
});

/**
 * Control characters go, line breaks stay.
 *
 * Written with \u escapes rather than literal characters because the range
 * contains them. A post carrying a bidi or zero-width sequence renders as text
 * the reader did not intend to follow, and this is the one surface where that
 * text reaches everyone — so the invisible set is dropped, not just the C0
 * controls: bidi embeds/overrides/isolates can reverse or hide part of a line
 * for every client that renders it, and zero-width characters let a name or a
 * moderation keyword be typed without matching a filter.
 *
 * U+200D (zero-width joiner) is deliberately kept: it is how multi-codepoint
 * emoji are composed, so stripping it would mangle ordinary posts to defend
 * against a character nobody can disguise text with on its own.
 *
 * Carriage returns become line feeds rather than being deleted, because the
 * client renders the stream with `white-space: pre-wrap` and a lone \r is
 * invisible there.
 */
const INVISIBLE =
  /[\u0080-\u009F\u00AD\u061C\u200B\u200C\u200E\u200F\u2060\u202A-\u202E\u2066-\u2069\uFEFF]/g;

function cleanText(raw) {
  return String(raw)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(INVISIBLE, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isModerator(user) {
  return user?.role === 'admin' || user?.role === 'superadmin';
}

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Keep only media this platform serves, newest wins, capped at MAX_MEDIA. */
function sanitizeMedia(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((url) => typeof url === 'string' && MEDIA_RE.test(url.trim()))
    .map((url) => url.trim())
    .slice(0, feed.MAX_MEDIA);
}

/**
 * A poll is 2–4 short options and a close time within the next week. The client
 * sends `{ options: string[], endsAtHours?: number }`; the close time is
 * computed here so a client clock cannot open a poll that never ends.
 */
function parsePoll(raw) {
  if (!raw) return { poll: null };
  const list = Array.isArray(raw.options) ? raw.options : [];
  const options = [];
  for (const entry of list) {
    const text = cleanText(typeof entry === 'string' ? entry : entry?.text ?? '');
    if (!text) continue;
    if (text.length > feed.MAX_POLL_OPTION_TEXT) {
      return { error: `Poll option too long — ${feed.MAX_POLL_OPTION_TEXT} characters maximum` };
    }
    options.push({ text });
  }
  if (options.length < 2) return { error: 'A poll needs at least two options' };
  if (options.length > feed.MAX_POLL_OPTIONS) {
    return { error: `A poll can have at most ${feed.MAX_POLL_OPTIONS} options` };
  }
  const hours = Number(raw.endsAtHours ?? raw.durationHours ?? 24);
  const span = Math.min(Math.max(Number.isFinite(hours) ? hours : 24, 1), 168);
  return { poll: { options, endsAt: new Date(Date.now() + span * 60 * 60 * 1000) } };
}

/**
 * Write one activity row, best effort.
 *
 * A social action has already succeeded by the time this runs, so a failed
 * notification write must not turn a like into an error the user sees. Self
 * events are never written: telling someone they liked their own post is noise.
 */
async function recordEvent(type, actorId, recipientId, postId, excerpt) {
  if (!recipientId || String(actorId) === String(recipientId)) return;
  try {
    await CommunityEvent.create({
      type,
      actorId,
      recipientId,
      postId: postId || null,
      excerpt: excerpt ? String(excerpt).slice(0, 140) : null,
    });
  } catch (error) {
    logger.warn('community', 'failed to record an activity event', error);
  }
}

/**
 * GET /api/community/posts — the Home timeline, newest first.
 * Query: `limit` (≤100), `before` (an ISO createdAt from the last row in hand),
 * `tab` (`following` narrows to accounts the viewer follows plus their own).
 */
router.get('/posts', auth, async (req, res) => {
  try {
    const posts = await feed.listPosts({
      limit: req.query.limit,
      before: req.query.before,
      tab: req.query.tab,
      viewerId: req.user._id,
    });
    res.json({ posts });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to read the stream', error);
    res.status(500).json({ error: 'Failed to load the community stream' });
  }
});

/**
 * GET /api/community/posts/:id — one post and every reply under its root.
 */
router.get('/posts/:id', auth, async (req, res) => {
  try {
    const { id } = req.params;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid post id' });
    const thread = await feed.getThread(id, req.user._id);
    if (!thread) return res.status(404).json({ error: 'Post not found' });
    res.json(thread);
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to read a thread', error);
    res.status(500).json({ error: 'Failed to load the thread' });
  }
});

/**
 * POST /api/community/posts — say something to everyone.
 *
 * Body: `{ text?, media?, poll?, parentId?, repostOf? }`.
 *  - `parentId` makes this a reply under that post's thread;
 *  - `repostOf` with no words is a plain repost pointer;
 *  - `repostOf` with words is a quote.
 */
router.post('/posts', auth, postLimiter, async (req, res) => {
  try {
    const text = cleanText(req.body?.text ?? '');
    const media = sanitizeMedia(req.body?.media);
    const pollParse = parsePoll(req.body?.poll);
    if (pollParse.error) return res.status(400).json({ error: pollParse.error });

    const parentId = req.body?.parentId;
    const repostOf = req.body?.repostOf;
    if (!text && !media.length && !pollParse.poll && !repostOf) {
      // Preserved from the original contract so existing clients still get the
      // same 400 for an empty post.
      return res.status(400).json({ error: 'Message text required' });
    }
    if (text.length > feed.MAX_TEXT) {
      return res.status(400).json({
        error: `Post too long — ${feed.MAX_TEXT} characters maximum`,
        limit: feed.MAX_TEXT,
      });
    }

    const me = req.user._id;
    let parent = null;
    let rootId = null;
    if (parentId) {
      if (!ID_RE.test(String(parentId))) return res.status(400).json({ error: 'Invalid parent id' });
      parent = await CommunityPost.findById(parentId);
      if (!parent || parent.removed || (parent.status || 'published') !== 'published') {
        return res.status(404).json({ error: 'Post not found' });
      }
      if (await isBlockedPair(me, parent.authorId)) {
        return res.status(403).json({ error: 'You cannot reply to this account' });
      }
      rootId = parent.rootId || parent._id;
    }

    let original = null;
    if (repostOf) {
      if (!ID_RE.test(String(repostOf))) return res.status(400).json({ error: 'Invalid post id' });
      original = await CommunityPost.findById(repostOf);
      if (!original || original.removed || (original.status || 'published') !== 'published') {
        return res.status(404).json({ error: 'Post not found' });
      }
      if (await isBlockedPair(me, original.authorId)) {
        return res.status(403).json({ error: "You cannot share this account's post" });
      }
    }

    // A new top-level post spends a review window in front of the accounts that
    // are online; replies, quotes and reposts answer something the room already
    // accepted, and an operator's announcements skip the queue entirely.
    const needsReview = !parent && !original && !isModerator(req.user);

    const post = await CommunityPost.create({
      authorId: me,
      text,
      media,
      hashtags: feed.extractHashtags(text),
      parentId: parent ? parent._id : null,
      rootId: parent ? rootId : null,
      repostOf: original ? original._id : null,
      poll: pollParse.poll,
      status: needsReview ? 'pending' : 'published',
      review: needsReview
        ? { endsAt: new Date(Date.now() + review.REVIEW_WINDOW_MS), agree: [], disagree: [] }
        : null,
    });

    const [shaped] = await feed.shapePosts([post], me);
    res.status(201).json({
      success: true,
      post: shaped,
      review: needsReview
        ? { needed: review.neededForAuthor(me), endsAt: post.review.endsAt }
        : null,
    });

    if (parent) {
      await CommunityPost.updateOne({ _id: parent._id }, { $inc: { replyCount: 1 } });
      if (String(rootId) !== String(parent._id)) {
        await CommunityPost.updateOne({ _id: rootId }, { $inc: { replyCount: 1 } });
      }
      recordEvent('reply', me, parent.authorId, post._id, text);
      void rewards.award({ postId: parent._id, authorId: parent.authorId, actorId: me, kind: 'reply' });
    }

    if (original) {
      const isQuote = Boolean(text || media.length);
      if (isQuote) {
        await CommunityPost.updateOne({ _id: original._id }, { $inc: { quoteCount: 1 } });
        recordEvent('quote', me, original.authorId, post._id, text);
        void rewards.award({ postId: original._id, authorId: original.authorId, actorId: me, kind: 'quote' });
      } else {
        const reposters = [...new Set([...(original.reposts || []).map(String), String(me)])];
        original.reposts = reposters;
        await original.save();
        recordEvent('repost', me, original.authorId, original._id, null);
        void rewards.award({ postId: original._id, authorId: original.authorId, actorId: me, kind: 'repost' });
      }
    }

    // After the response, and never allowed to fail it: the post is persisted,
    // so a socket layer that is down should cost live delivery only.
    if (needsReview) {
      feed.publish('community:review', {
        id: String(post._id),
        status: 'pending',
        agree: 0,
        disagree: 0,
        needed: review.neededForAuthor(me),
      });
    } else {
      feed.publish('community:post', shaped);
    }
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to publish a post', error);
    res.status(500).json({ error: 'Failed to post' });
  }
});

/**
 * DELETE /api/community/posts/:id — the author withdraws a post; an admin removes
 * it from the stream for everyone. Either way the row survives, flagged, and the
 * counters it contributed to are rolled back.
 */
router.delete('/posts/:id', auth, async (req, res) => {
  try {
    const { id } = req.params;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid post id' });

    const post = await CommunityPost.findById(id);
    if (!post) return res.status(404).json({ error: 'Post not found' });

    const own = String(post.authorId) === String(req.user._id);
    if (!own && !isModerator(req.user)) {
      return res.status(403).json({ error: 'Not your post' });
    }
    if (post.removed) return res.json({ success: true, alreadyRemoved: true });

    const byModerator = !own;
    const reason = byModerator
      ? String(req.body?.reason || '').trim().slice(0, 300) || null
      : null;

    post.removed = true;
    post.removedBy = req.user._id;
    post.removedReason = reason;
    post.removedAt = new Date();
    await post.save();

    if (post.parentId) {
      await CommunityPost.updateOne({ _id: post.parentId }, { $inc: { replyCount: -1 } });
      if (post.rootId && String(post.rootId) !== String(post.parentId)) {
        await CommunityPost.updateOne({ _id: post.rootId }, { $inc: { replyCount: -1 } });
      }
    }
    if (post.repostOf) {
      const isQuote = Boolean(post.text || (post.media && post.media.length));
      if (isQuote) {
        await CommunityPost.updateOne({ _id: post.repostOf }, { $inc: { quoteCount: -1 } });
      } else {
        await CommunityPost.updateOne({ _id: post.repostOf }, { $pull: { reposts: post.authorId } });
      }
    }

    // The room has to hear about the removal or the post stays on screen for
    // everyone until they reload.
    feed.publish('community:remove', { id: String(post._id) });

    if (byModerator) {
      // A moderator editing the public record is a privileged action, so it
      // belongs in the hash chain beside bans and role changes.
      appendAuditEvent(
        { id: String(req.user._id), role: String(req.user.role) },
        'admin_community_post_remove',
        `community_post:${post._id}`,
        { authorId: String(post.authorId), reason },
      );
    }

    res.json({ success: true, removed: true, byModerator });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to remove a post', error);
    res.status(500).json({ error: 'Failed to remove post' });
  }
});

/**
 * POST /api/community/posts/:id/like — one heart per account, toggled.
 */
router.post('/posts/:id/like', auth, actionLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid post id' });

    const post = await CommunityPost.findById(id);
    if (!post || post.removed || (post.status || 'published') !== 'published') {
      return res.status(404).json({ error: 'Post not found' });
    }
    if (await isBlockedPair(req.user._id, post.authorId)) {
      return res.status(404).json({ error: 'Post not found' });
    }

    const me = String(req.user._id);
    const likes = Array.isArray(post.likes) ? post.likes.map(String) : [];
    const already = likes.includes(me);
    post.likes = already ? likes.filter((u) => u !== me) : [...likes, me];
    await post.save();

    const count = post.likes.length;
    res.json({ success: true, id: String(post._id), liked: !already, likes: count });
    feed.publish('community:like', { id: String(post._id), likes: count });
    if (!already) {
      recordEvent('like', req.user._id, post.authorId, post._id, null);
      void rewards.award({ postId: post._id, authorId: post.authorId, actorId: req.user._id, kind: 'like' });
    }
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to record a like', error);
    res.status(500).json({ error: 'Failed to record the like' });
  }
});

/**
 * POST /api/community/posts/:id/tip — send MLPTS to a post's author.
 *
 * Body: { amount, memo?, key? }. The key is the client's idempotency token; a
 * retried submit reuses it and the second write is a no-op rather than a second
 * transfer (see services/communityTips.js).
 *
 * This route owns the post's public state — present, published, not between a
 * blocked pair — and the service owns the money. Splitting it that way keeps a
 * tip as visible to blocks and moderation as a like is, without letting the
 * route touch balances.
 */
router.post('/posts/:id/tip', auth, tipLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid post id' });

    const post = await CommunityPost.findById(id).select('authorId removed status').lean();
    if (!post || post.removed || (post.status || 'published') !== 'published') {
      return res.status(404).json({ error: 'Post not found' });
    }
    if (await isBlockedPair(req.user._id, post.authorId)) {
      return res.status(404).json({ error: 'Post not found' });
    }

    const result = await tips.tip({
      postId: id,
      authorId: post.authorId,
      tipperId: req.user._id,
      amount: req.body?.amount,
      memo: req.body?.memo,
      key: req.body?.key ?? req.body?.clientKey,
    });
    res.status(result.duplicate ? 200 : 201).json({
      success: true,
      id: String(id),
      duplicate: result.duplicate,
      amount: result.amount,
      tipId: result.tipId,
      tips: result.tips,
    });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    if (Number.isInteger(error?.status)) {
      return res.status(error.status).json({ error: error.code || 'tip_failed', message: error.message });
    }
    logger.error('community', 'failed to send a tip', error);
    res.status(500).json({ error: 'Failed to send the tip' });
  }
});

/**
 * GET /api/community/posts/:id/tip-target — where to send an on-chain MLCNS
 * tip for this post, and the memo that binds the transfer to it.
 */
router.get('/posts/:id/tip-target', auth, async (req, res) => {
  try {
    const { id } = req.params;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid post id' });

    const post = await CommunityPost.findById(id).select('authorId removed status').lean();
    if (!post || post.removed || (post.status || 'published') !== 'published') {
      return res.status(404).json({ error: 'Post not found' });
    }
    if (await isBlockedPair(req.user._id, post.authorId)) {
      return res.status(404).json({ error: 'Post not found' });
    }

    const target = await tips.tipTarget({
      postId: id,
      authorId: post.authorId,
      tipperId: req.user._id,
    });
    res.json({ success: true, target });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    if (Number.isInteger(error?.status)) {
      return res.status(error.status).json({ error: error.code || 'tip_failed', message: error.message });
    }
    logger.error('community', 'failed to resolve a tip target', error);
    res.status(500).json({ error: 'Failed to prepare the tip' });
  }
});

/**
 * POST /api/community/posts/:id/tip-onchain — record a client-signed MLCNS
 * transfer as a tip. Body: { txHash, amount, memo?, key? }.
 *
 * The money already moved on chain; the service proves that against the chain
 * and writes the ledger row and the post's mirrored total.
 */
router.post('/posts/:id/tip-onchain', auth, tipLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid post id' });

    const post = await CommunityPost.findById(id).select('authorId removed status').lean();
    if (!post || post.removed || (post.status || 'published') !== 'published') {
      return res.status(404).json({ error: 'Post not found' });
    }
    if (await isBlockedPair(req.user._id, post.authorId)) {
      return res.status(404).json({ error: 'Post not found' });
    }

    const result = await tips.tipOnchain({
      postId: id,
      authorId: post.authorId,
      tipperId: req.user._id,
      amount: req.body?.amount,
      memo: req.body?.memo,
      key: req.body?.key ?? req.body?.clientKey,
      txHash: req.body?.txHash,
    });
    res.status(result.duplicate ? 200 : 201).json({
      success: true,
      id: String(id),
      duplicate: result.duplicate,
      amount: result.amount,
      tipId: result.tipId,
      txHash: result.txHash,
      tips: result.tips,
    });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    if (Number.isInteger(error?.status)) {
      return res.status(error.status).json({ error: error.code || 'tip_failed', message: error.message });
    }
    logger.error('community', 'failed to record an on-chain tip', error);
    res.status(500).json({ error: 'Failed to record the on-chain tip' });
  }
});

/**
 * POST /api/community/posts/:id/repost — toggle a plain repost.
 *
 * The pointer row is what a follower sees in time order; the original's
 * `reposts` array is what the button reads. Reposting a repost targets the
 * original, which is how X behaves.
 */
router.post('/posts/:id/repost', auth, actionLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid post id' });

    const found = await CommunityPost.findById(id);
    if (!found || found.removed || (found.status || 'published') !== 'published') {
      return res.status(404).json({ error: 'Post not found' });
    }

    let target = found;
    if (found.repostOf) {
      const original = await CommunityPost.findById(found.repostOf);
      if (original && !original.removed && (original.status || 'published') === 'published') target = original;
    }
    if (await isBlockedPair(req.user._id, target.authorId)) {
      return res.status(404).json({ error: 'Post not found' });
    }
    if (String(target.authorId) === String(req.user._id)) {
      return res.status(400).json({ error: 'You cannot repost your own post' });
    }

    const me = req.user._id;
    const pointer = await CommunityPost.findOne({ authorId: me, repostOf: target._id, text: '' });
    if (pointer) {
      await CommunityPost.deleteOne({ _id: pointer._id });
      target.reposts = (target.reposts || []).filter((user) => String(user) !== String(me));
      await target.save();
      res.json({ success: true, reposted: false, reposts: target.reposts.length });
      feed.publish('community:remove', { id: String(pointer._id) });
      return;
    }

    const row = await CommunityPost.create({ authorId: me, repostOf: target._id, text: '' });
    target.reposts = [...new Set([...(target.reposts || []).map(String), String(me)])];
    await target.save();

    const [shaped] = await feed.shapePosts([row], me);
    res.json({ success: true, reposted: true, reposts: target.reposts.length, post: shaped });
    feed.publish('community:post', shaped);
    recordEvent('repost', me, target.authorId, target._id, null);
    void rewards.award({ postId: target._id, authorId: target.authorId, actorId: me, kind: 'repost' });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to toggle a repost', error);
    res.status(500).json({ error: 'Failed to repost' });
  }
});

/**
 * POST /api/community/posts/:id/bookmark — private, toggled, never broadcast.
 * A bookmark is the reader's own shelf; the author is not told and no count is
 * public.
 */
router.post('/posts/:id/bookmark', auth, actionLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid post id' });

    const post = await CommunityPost.findById(id);
    if (!post || post.removed || (post.status || 'published') !== 'published') {
      return res.status(404).json({ error: 'Post not found' });
    }
    if (await isBlockedPair(req.user._id, post.authorId)) {
      return res.status(404).json({ error: 'Post not found' });
    }

    const me = String(req.user._id);
    const bookmarks = Array.isArray(post.bookmarks) ? post.bookmarks.map(String) : [];
    const already = bookmarks.includes(me);
    post.bookmarks = already ? bookmarks.filter((user) => user !== me) : [...bookmarks, me];
    await post.save();

    res.json({ success: true, id: String(post._id), bookmarked: !already, bookmarks: post.bookmarks.length });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to toggle a bookmark', error);
    res.status(500).json({ error: 'Failed to bookmark' });
  }
});

/** GET /api/community/bookmarks — the viewer's own shelf, newest first. */
router.get('/bookmarks', auth, async (req, res) => {
  try {
    const posts = await feed.listPosts({
      bookmarkedBy: req.user._id,
      viewerId: req.user._id,
      before: req.query.before,
      limit: req.query.limit,
    });
    res.json({ posts });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to read bookmarks', error);
    res.status(500).json({ error: 'Failed to load bookmarks' });
  }
});

/** GET /api/community/likes — posts the viewer has liked. */
router.get('/likes', auth, async (req, res) => {
  try {
    const posts = await feed.listPosts({
      likesOf: req.user._id,
      viewerId: req.user._id,
      before: req.query.before,
      limit: req.query.limit,
    });
    res.json({ posts });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to read likes', error);
    res.status(500).json({ error: 'Failed to load likes' });
  }
});

/**
 * POST /api/community/posts/:id/vote — cast or change a poll vote.
 * `option` is the index of the chosen option. Moving a vote removes it from the
 * option it was on first, so the totals stay exact.
 */
router.post('/posts/:id/vote', auth, actionLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid post id' });

    const option = Number(req.body?.option);
    if (!Number.isInteger(option) || option < 0) {
      return res.status(400).json({ error: 'Invalid poll option' });
    }

    const post = await CommunityPost.findById(id);
    if (!post || post.removed || (post.status || 'published') !== 'published') {
      return res.status(404).json({ error: 'Post not found' });
    }
    if (await isBlockedPair(req.user._id, post.authorId)) {
      return res.status(404).json({ error: 'Post not found' });
    }
    if (!post.poll || !Array.isArray(post.poll.options) || !post.poll.options.length) {
      return res.status(400).json({ error: 'This post has no poll' });
    }
    if (post.poll.endsAt && post.poll.endsAt.getTime() < Date.now()) {
      return res.status(400).json({ error: 'This poll has closed' });
    }
    if (option >= post.poll.options.length) {
      return res.status(400).json({ error: 'Invalid poll option' });
    }

    const me = String(req.user._id);
    post.poll.options.forEach((entry) => {
      entry.votes = (entry.votes || []).filter((voter) => String(voter) !== me);
    });
    post.poll.options[option].votes.push(req.user._id);
    post.markModified('poll');
    await post.save();

    const [shaped] = await feed.shapePosts([post], req.user._id);
    res.json({ success: true, id: String(post._id), poll: shaped.poll });
    feed.publish('community:poll', { id: String(post._id), poll: shaped.poll });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to record a vote', error);
    res.status(500).json({ error: 'Failed to record the vote' });
  }
});

/**
 * GET /api/community/users/:id — one account's profile header.
 *
 * The balance block is the one field here that depends on the viewer's
 * relationship to the account: it appears only when the account opted in
 * (Settings → Privacy → show balance), the two accounts are connected in
 * either direction, no block is in force, and the viewer is not on the
 * account's per-person opt-out list. Everything else is the public header.
 */
router.get('/users/:id', auth, async (req, res) => {
  try {
    const { id } = req.params;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid user id' });

    const raw = await User.findById(id)
      .select('username name avatarUrl bio erasedAt createdAt mlpts_balance walletAddress')
      .lean();
    if (!raw) return res.status(404).json({ error: 'User not found' });
    const user = User.decryptUserPii(raw);

    const privacy = await privacyByAccount([id]);
    const erased = Boolean(user.erasedAt);
    const named = !erased && isDiscoverable(privacy, id);
    const [followers, following, posts, isFollowing, followsViewer, settings, viewerBlocked, blockedByThem] = await Promise.all([
      CommunityFollow.countDocuments({ followingId: id }),
      CommunityFollow.countDocuments({ followerId: id }),
      CommunityPost.countDocuments({ authorId: id, removed: false, parentId: null }),
      CommunityFollow.exists({ followerId: req.user._id, followingId: id }),
      CommunityFollow.exists({ followerId: id, followingId: req.user._id }),
      UserSettings.findOne({ userId: id }).select('privacy.showBalance privacy.balanceHiddenFrom').lean(),
      CommunityBlock.exists({ blockerId: req.user._id, blockedId: id }),
      CommunityBlock.exists({ blockerId: id, blockedId: req.user._id }),
    ]);

    const isSelf = String(user._id) === String(req.user._id);
    const connected = isSelf || Boolean(isFollowing) || Boolean(followsViewer);
    const blocked = Boolean(viewerBlocked) || Boolean(blockedByThem);
    const shareEnabled = Boolean(settings?.privacy?.showBalance);
    const hiddenFrom = (settings?.privacy?.balanceHiddenFrom || []).map(String);
    const canSeeBalance = !erased
      && named
      && !blocked
      && (isSelf || (shareEnabled && connected && !hiddenFrom.includes(String(req.user._id))));

    let balance = null;
    if (canSeeBalance) {
      let mlcns = null;
      if (user.walletAddress) {
        try {
          const chain = await Promise.race([
            getWalletBalance(user.walletAddress),
            new Promise((_, reject) => setTimeout(() => reject(new Error('chain timeout')), 3000)),
          ]);
          mlcns = Number(chain?.balanceDisplay ?? 0);
        } catch {
          // The point balance is still honest; the chain figure is omitted
          // rather than shown as zero when the node could not be reached.
          mlcns = null;
        }
      }
      balance = { mlpts: Number(user.mlpts_balance || 0), mlcns };
    }

    res.json({
      user: {
        id: String(user._id),
        name: erased ? 'Deleted account' : named ? usernameLabel(user, 'Member') : 'Member',
        username: erased || !named ? null : usernameOf(user),
        avatarUrl: erased || !named ? null : (user.avatarUrl || null),
        bio: erased || !named ? null : (user.bio || null),
        deleted: erased,
        joinedAt: user.createdAt,
        followers,
        following,
        posts,
        isSelf,
        isFollowing: Boolean(isFollowing),
        connection: connected,
        isBlocked: Boolean(viewerBlocked),
        blockedByThem: Boolean(blockedByThem),
        sharesBalance: shareEnabled,
        balance,
      },
    });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to read a profile', error);
    res.status(500).json({ error: 'Failed to load the profile' });
  }
});

/**
 * GET /api/community/users/:id/posts — one account's tab.
 * `tab` is `posts` (default), `replies`, `media` or `likes` (self only).
 */
router.get('/users/:id/posts', auth, async (req, res) => {
  try {
    const { id } = req.params;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid user id' });

    const tab = String(req.query.tab || 'posts');
    if (!['posts', 'replies', 'media', 'likes'].includes(tab)) {
      return res.status(400).json({ error: 'Invalid tab' });
    }
    if (tab === 'likes' && String(id) !== String(req.user._id)) {
      return res.status(403).json({ error: 'Likes are private' });
    }

    const posts = await feed.listUserPosts({
      authorId: id,
      tab,
      viewerId: req.user._id,
      before: req.query.before,
      limit: req.query.limit,
    });
    res.json({ posts });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to read a profile timeline', error);
    res.status(500).json({ error: 'Failed to load the timeline' });
  }
});

/** POST /api/community/users/:id/follow — toggle a follow edge. */
router.post('/users/:id/follow', auth, actionLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid user id' });
    if (String(id) === String(req.user._id)) {
      return res.status(400).json({ error: 'You cannot follow yourself' });
    }

    const target = await User.exists({ _id: id });
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (await isBlockedPair(req.user._id, id)) {
      return res.status(403).json({ error: 'You cannot connect with this account' });
    }

    const existing = await CommunityFollow.findOne({ followerId: req.user._id, followingId: id });
    if (existing) {
      await CommunityFollow.deleteOne({ _id: existing._id });
    } else {
      await CommunityFollow.create({ followerId: req.user._id, followingId: id });
    }
    const followers = await CommunityFollow.countDocuments({ followingId: id });

    res.json({ success: true, following: !existing, followers });
    if (!existing) recordEvent('follow', req.user._id, id, null, null);
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to toggle a follow', error);
    res.status(500).json({ error: 'Failed to follow' });
  }
});

/** A row with no username is a wallet shell, not a person to show. */
function hasIdentity(user) {
  return Boolean(String(user.username || '').trim());
}

/**
 * GET /api/community/suggested — people to connect with.
 *
 * Ordered by follower count, which is the only signal this platform has that
 * is not an ad. Only accounts that chose a username are
 * suggested: an identity-less row would render as "Member", which reads as a
 * fabricated person. When the follow graph is empty (or only contains such
 * rows) it falls back to the most recent named accounts; if the viewer has
 * already connected with everyone, the rail is honestly empty.
 */
router.get('/suggested', auth, async (req, res) => {
  try {
    const me = String(req.user._id);
    const blocked = await blockedIdsFor(me);
    const followed = await CommunityFollow.find({ followerId: me }).select('followingId').lean();
    const exclude = [...new Set([me, ...blocked, ...followed.map((edge) => String(edge.followingId))])];

    const ranked = await CommunityFollow.aggregate([
      { $group: { _id: '$followingId', followers: { $sum: 1 } } },
      { $sort: { followers: -1, _id: 1 } },
      { $limit: 30 },
    ]);
    const ids = ranked.map((row) => String(row._id)).filter((id) => !exclude.includes(id));

    let users = ids.length
      ? await User.find({ _id: { $in: ids }, erasedAt: null }).select('username name avatarUrl bio erasedAt').lean()
      : [];
    if (ids.length) {
      const byId = new Map(users.map((user) => [String(user._id), user]));
      users = ids.map((id) => byId.get(id)).filter(Boolean);
    }
    if (!users.some(hasIdentity)) {
      users = await User.find({
        _id: { $nin: exclude },
        erasedAt: null,
        username: { $type: 'string', $nin: ['', null] },
      })
        .sort({ createdAt: -1 })
        .limit(12)
        .select('username name avatarUrl bio erasedAt')
        .lean();
    }

    const privacy = await privacyByAccount(users.map((user) => String(user._id)));
    const counts = new Map(ranked.map((row) => [String(row._id), row.followers]));
    res.json({
      users: users
        .filter(hasIdentity)
        .filter((user) => isDiscoverable(privacy, user._id))
        .slice(0, 12)
        .map((user) => ({
          id: String(user._id),
          name: usernameLabel(user, 'Member'),
          username: usernameOf(user),
          avatarUrl: user.avatarUrl || null,
          bio: user.bio || null,
          followers: counts.get(String(user._id)) || 0,
          isFollowing: false,
        })),
    });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to read suggestions', error);
    res.status(500).json({ error: 'Failed to load suggestions' });
  }
});

/** GET /api/community/trends — hashtag counts over a recent window. */
router.get('/trends', auth, async (req, res) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 30);
    const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 20);
    const rows = await feed.trends({ days, limit, viewerId: req.user._id });
    res.json({ trends: rows });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to read trends', error);
    res.status(500).json({ error: 'Failed to load trends' });
  }
});

/**
 * GET /api/community/search?q= — posts matching the text and accounts matching
 * the handle or name. Posts are regex-matched on the cleaned text; accounts are
 * filtered through the same privacy gate as every other public surface.
 */
router.get('/search', auth, async (req, res) => {
  try {
    const raw = String(req.query.q || '').trim().slice(0, 120);
    if (!raw) return res.json({ query: '', posts: [], users: [] });

    const pattern = new RegExp(escapeRegex(raw), 'i');
    const blocked = await blockedIdsFor(req.user._id);
    const userFilter = { erasedAt: null, username: pattern };
    if (blocked.length) userFilter._id = { $nin: blocked };
    const [posts, matches] = await Promise.all([
      feed.listPosts({ q: raw, viewerId: req.user._id, limit: 25 }),
      User.find(userFilter)
        .select('username name avatarUrl bio erasedAt')
        .limit(12)
        .lean(),
    ]);
    const privacy = await privacyByAccount(matches.map((user) => String(user._id)));

    res.json({
      query: raw,
      posts,
      users: matches
        .filter((user) => isDiscoverable(privacy, user._id))
        .map((user) => ({
          id: String(user._id),
          name: usernameLabel(user, 'Member'),
          username: usernameOf(user),
          avatarUrl: user.avatarUrl || null,
          bio: user.bio || null,
        })),
    });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'search failed', error);
    res.status(500).json({ error: 'Search failed' });
  }
});

/** GET /api/community/notifications — the viewer's activity tab. */
router.get('/notifications', auth, async (req, res) => {
  try {
    const me = req.user._id;
    const blocked = await blockedIdsFor(me);
    const eventFilter = { recipientId: me };
    if (blocked.length) eventFilter.actorId = { $nin: blocked };
    const [events, unread] = await Promise.all([
      CommunityEvent.find(eventFilter).sort({ createdAt: -1 }).limit(50).lean(),
      CommunityEvent.countDocuments({ ...eventFilter, readAt: null }),
    ]);

    const actorIds = [...new Set(events.map((event) => String(event.actorId)))];
    const actors = actorIds.length
      ? await User.find({ _id: { $in: actorIds } }).select('username name avatarUrl erasedAt').lean()
      : [];
    const privacy = await privacyByAccount(actorIds);
    const byId = new Map(actors.map((actor) => [String(actor._id), actor]));

    res.json({
      unread,
      events: events.map((event) => {
        const actorId = String(event.actorId);
        const actor = byId.get(actorId);
        const erased = !actor || Boolean(actor.erasedAt);
        const named = erased ? false : isDiscoverable(privacy, actorId);
        return {
          id: String(event._id),
          type: event.type,
          ts: event.createdAt,
          read: Boolean(event.readAt),
          actor: {
            id: actorId,
            name: erased ? 'Deleted account' : named ? usernameLabel(actor, 'Member') : 'Member',
            username: erased || !named ? null : usernameOf(actor),
            avatarUrl: erased || !named ? null : (actor.avatarUrl || null),
          },
          postId: event.postId ? String(event.postId) : null,
          excerpt: event.excerpt || null,
        };
      }),
    });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to read activity', error);
    res.status(500).json({ error: 'Failed to load activity' });
  }
});

/** POST /api/community/notifications/read — mark every unread event read. */
router.post('/notifications/read', auth, actionLimiter, async (req, res) => {
  try {
    await CommunityEvent.updateMany(
      { recipientId: req.user._id, readAt: null },
      { $set: { readAt: new Date() } },
    );
    res.json({ success: true });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to mark activity read', error);
    res.status(500).json({ error: 'Failed to update activity' });
  }
});

/**
 * PATCH /api/community/me — edit the profile shown on the timeline.
 *
 * `bio` is the community blurb. `name` and `username` are the account's own
 * display identity — the same fields registration writes — so a profile can be
 * refreshed from the details the account signed up with (GET /me/account
 * returns exactly those for the import control). Email and phone are never
 * accepted here and never returned by any community read.
 */
router.patch('/me', auth, actionLimiter, async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (req.body?.bio !== undefined) {
      const bio = cleanText(req.body.bio ?? '').slice(0, 160);
      user.bio = bio || null;
    }

    if (req.body?.name !== undefined) {
      const name = cleanText(String(req.body.name ?? '')).replace(/\n+/g, ' ').slice(0, 50).trim();
      user.name = name || null;
    }

    if (req.body?.username !== undefined) {
      const username = String(req.body.username ?? '').trim().toLowerCase();
      if (username) {
        if (!/^[a-z0-9_]{3,32}$/.test(username)) {
          return res.status(400).json({ error: 'username must be 3-32 chars using letters, numbers, or underscores' });
        }
        const taken = await User.exists({ username, _id: { $ne: user._id } });
        if (taken) return res.status(400).json({ error: 'That username is taken' });
      }
      user.username = username || null;
    }

    await user.save();
    res.json({
      success: true,
      bio: user.bio,
      name: user.name,
      username: user.username,
    });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to update the profile', error);
    res.status(500).json({ error: 'Failed to update the profile' });
  }
});

/**
 * GET /api/community/me/account — the registration details a profile may
 * import. Deliberately only the fields the community already displays:
 * email/phone are encrypted PII and are never part of a social profile.
 */
router.get('/me/account', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user._id)
      .select('name username avatarUrl bio createdAt')
      .lean();
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json({
      account: {
        name: user.name || null,
        username: user.username || null,
        avatarUrl: user.avatarUrl || null,
        bio: user.bio || null,
        joinedAt: user.createdAt,
      },
    });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to read account details', error);
    res.status(500).json({ error: 'Failed to read account details' });
  }
});

/**
 * GET /api/community/me/balance-sharing — the switch plus the connection list
 * it applies to. The list is the union of both follow directions, because the
 * profile reveals a balance to a connection in either direction; the per-person
 * opt-outs are the same ids stored in privacy.balanceHiddenFrom.
 */
router.get('/me/balance-sharing', auth, async (req, res) => {
  try {
    const me = String(req.user._id);
    const [settings, following, followers] = await Promise.all([
      UserSettings.findOne({ userId: me }).select('privacy.showBalance privacy.balanceHiddenFrom').lean(),
      CommunityFollow.find({ followerId: me }).select('followingId').lean(),
      CommunityFollow.find({ followingId: me }).select('followerId').lean(),
    ]);
    const ids = [...new Set([
      ...following.map((edge) => String(edge.followingId)),
      ...followers.map((edge) => String(edge.followerId)),
    ])].filter((id) => id !== me);
    const users = ids.length
      ? await User.find({ _id: { $in: ids }, erasedAt: null })
        .select('username name avatarUrl')
        .sort({ username: 1, name: 1 })
        .limit(200)
        .lean()
      : [];
    const hidden = new Set((settings?.privacy?.balanceHiddenFrom || []).map(String));
    res.json({
      enabled: Boolean(settings?.privacy?.showBalance),
      connections: users.map((user) => ({
        id: String(user._id),
        name: usernameLabel(user, 'Member'),
        username: usernameOf(user),
        avatarUrl: user.avatarUrl || null,
        hidden: hidden.has(String(user._id)),
      })),
    });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to read balance sharing', error);
    res.status(500).json({ error: 'Failed to read balance sharing' });
  }
});

/** PUT /api/community/me/balance-sharing — { enabled?, hiddenFrom?: string[] }. */
router.put('/me/balance-sharing', auth, actionLimiter, async (req, res) => {
  try {
    const update = {};
    if (typeof req.body?.enabled === 'boolean') update['privacy.showBalance'] = req.body.enabled;
    if (Array.isArray(req.body?.hiddenFrom)) {
      const ids = [...new Set(req.body.hiddenFrom.map(String).filter((id) => ID_RE.test(id)))].slice(0, 500);
      const existing = ids.length
        ? await User.find({ _id: { $in: ids } }).select('_id').lean()
        : [];
      update['privacy.balanceHiddenFrom'] = existing.map((user) => user._id);
    }
    if (Object.keys(update).length === 0) {
      return res.status(400).json({ error: 'Nothing to update' });
    }
    const settings = await UserSettings.findOneAndUpdate(
      { userId: req.user._id },
      { $set: update },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    );
    res.json({
      success: true,
      enabled: Boolean(settings.privacy?.showBalance),
      hiddenFrom: (settings.privacy?.balanceHiddenFrom || []).map(String),
    });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to update balance sharing', error);
    res.status(500).json({ error: 'Failed to update balance sharing' });
  }
});

/** POST /api/community/users/:id/block — toggle a block, in either direction. */
router.post('/users/:id/block', auth, actionLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid user id' });
    if (String(id) === String(req.user._id)) {
      return res.status(400).json({ error: 'You cannot block yourself' });
    }
    const target = await User.exists({ _id: id });
    if (!target) return res.status(404).json({ error: 'User not found' });

    const existing = await CommunityBlock.findOne({ blockerId: req.user._id, blockedId: id });
    if (existing) {
      await CommunityBlock.deleteOne({ _id: existing._id });
      return res.json({ success: true, blocked: false });
    }

    await CommunityBlock.create({ blockerId: req.user._id, blockedId: id });
    // Blocking is a refusal of the relationship, not just of the feed: drop
    // both follow edges so the pair stops being each other's connection.
    await CommunityFollow.deleteMany({
      $or: [
        { followerId: req.user._id, followingId: id },
        { followerId: id, followingId: req.user._id },
      ],
    });
    res.json({ success: true, blocked: true });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to toggle a block', error);
    res.status(500).json({ error: 'Failed to update the block' });
  }
});

/** GET /api/community/blocks — accounts this viewer has blocked. */
router.get('/blocks', auth, async (req, res) => {
  try {
    const rows = await CommunityBlock.find({ blockerId: req.user._id })
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();
    const ids = rows.map((row) => String(row.blockedId));
    const users = ids.length
      ? await User.find({ _id: { $in: ids } }).select('username name avatarUrl erasedAt').lean()
      : [];
    const byId = new Map(users.map((user) => [String(user._id), user]));
    res.json({
      users: rows
        .map((row) => {
          const user = byId.get(String(row.blockedId));
          if (!user) return null;
          return {
            id: String(row.blockedId),
            name: user.erasedAt ? 'Deleted account' : usernameLabel(user, 'Member'),
            username: user.erasedAt ? null : usernameOf(user),
            avatarUrl: user.erasedAt ? null : (user.avatarUrl || null),
            blockedAt: row.createdAt,
          };
        })
        .filter(Boolean),
    });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to read blocks', error);
    res.status(500).json({ error: 'Failed to load blocked accounts' });
  }
});

/** GET /api/community/pending — the viewer's own posts still under review. */
router.get('/pending', auth, async (req, res) => {
  try {
    const posts = await feed.listPending(req.user._id, req.user._id);
    res.json({
      posts,
      online: presence.onlineCount(),
      needed: review.neededForAuthor(req.user._id),
    });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to read pending posts', error);
    res.status(500).json({ error: 'Failed to load pending posts' });
  }
});

/** GET /api/community/review — other accounts' posts waiting on the room. */
router.get('/review', auth, async (req, res) => {
  try {
    // Close any window that ran out first, so the queue never shows a post whose
    // countdown already reached zero as if it were still votable.
    await review.sweep({ limit: 20 });
    const posts = await feed.listReviewQueue({ viewerId: req.user._id });
    res.json({
      posts: posts.map((post) => ({ ...post, needed: review.neededForAuthor(post.authorId) })),
      online: presence.onlineCount(),
    });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to read the review queue', error);
    res.status(500).json({ error: 'Failed to load the review queue' });
  }
});

/**
 * POST /api/community/posts/:id/community-vote — agree or disagree on a post
 * that is still inside its review window.
 *
 * Only accounts with a live socket may vote: the requirement is that the room
 * decides while it is present, so the presence registry — not a session cookie
 * alone — is the gate. One vote per account; voting again replaces the previous
 * choice.
 */
router.post('/posts/:id/community-vote', auth, actionLimiter, async (req, res) => {
  try {
    const { id } = req.params;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid post id' });
    const vote = String(req.body?.vote || '');
    if (!['agree', 'disagree'].includes(vote)) {
      return res.status(400).json({ error: 'vote must be agree or disagree' });
    }

    const post = await CommunityPost.findById(id);
    if (!post || post.removed || post.status !== 'pending') {
      return res.status(404).json({ error: 'This post is not under review' });
    }
    if (String(post.authorId) === String(req.user._id)) {
      return res.status(403).json({ error: 'You cannot vote on your own post' });
    }
    if (await isBlockedPair(req.user._id, post.authorId)) {
      return res.status(404).json({ error: 'This post is not under review' });
    }
    if (!presence.isOnline(req.user._id)) {
      return res.status(403).json({
        error: 'Only accounts that are online can vote. Reconnect and try again.',
        code: 'online_only',
      });
    }

    const endsAt = post.review?.endsAt ? new Date(post.review.endsAt).getTime() : 0;
    if (!endsAt || endsAt <= Date.now()) {
      await review.resolve(post, review.neededForAuthor(post.authorId));
      return res.status(409).json({ error: 'The review window has closed' });
    }

    const me = String(req.user._id);
    post.review = post.review || {};
    post.review.agree = (post.review.agree || []).filter((voter) => String(voter) !== me);
    post.review.disagree = (post.review.disagree || []).filter((voter) => String(voter) !== me);
    post.review[vote].push(req.user._id);
    post.markModified('review');

    const needed = review.neededForAuthor(post.authorId);
    const resolved = await review.resolve(post, needed);
    if (!resolved) await post.save();

    const counts = review.tally(post);
    res.json({
      success: true,
      id: String(post._id),
      status: post.status,
      agree: counts.agree,
      disagree: counts.disagree,
      needed,
      endsAt: post.review.endsAt,
    });
    if (!resolved) {
      feed.publish('community:review', {
        id: String(post._id),
        status: post.status,
        agree: counts.agree,
        disagree: counts.disagree,
        needed,
      });
    }
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to record a review vote', error);
    res.status(500).json({ error: 'Failed to record the vote' });
  }
});

module.exports = router;
