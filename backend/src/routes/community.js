/**
 * Community routes — the open, platform-wide stream.
 *
 * Reads are unrestricted between accounts and writes are restricted to their
 * author, which is the inverse of routes/messaging.js. There is no recipient and
 * no participant check: a post is addressed to Mallchain, so the only gate that
 * matters on the read path is being signed in (the stream is for members, not for
 * anonymous crawlers), and the only gate on the write path is authorship.
 *
 * Two things a private thread could afford to skip and an open space cannot:
 *  - a length cap and a per-account rate limit, because one oversized or
 *    machine-gun post is now delivered to every socket on the platform, not to
 *    one other person;
 *  - removal by someone other than the author, because "any user can say
 *    anything" needs a counterweight that is an operator rather than a
 *    moderation queue nobody reads. Admin removals go through the tamper-evident
 *    audit chain like every other privileged action.
 */
const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const { createUserLimiter } = require('../middleware/rateLimiter');
const CommunityPost = require('../models/CommunityPost');
const feed = require('../services/communityFeed');
const { appendAuditEvent } = require('../services/auditChainService');
const logger = require('../utils/logger');
const { respondDriverError } = require('../utils/respondFailure');

const ID_RE = /^[0-9a-fA-F]{24}$/;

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

/**
 * GET /api/community/posts — the stream, newest first.
 * Query: `limit` (≤100), `before` (an ISO createdAt from the last row in hand).
 */
router.get('/posts', auth, async (req, res) => {
  try {
    const posts = await feed.listPosts({ limit: req.query.limit, before: req.query.before, viewerId: req.user._id });
    res.json({ posts });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to read the stream', error);
    res.status(500).json({ error: 'Failed to load the community stream' });
  }
});

/**
 * POST /api/community/posts — say something to everyone.
 */
router.post('/posts', auth, postLimiter, async (req, res) => {
  try {
    const text = cleanText(req.body?.text ?? '');
    if (!text) return res.status(400).json({ error: 'Message text required' });
    if (text.length > feed.MAX_TEXT) {
      return res.status(400).json({
        error: `Post too long — ${feed.MAX_TEXT} characters maximum`,
        limit: feed.MAX_TEXT,
      });
    }

    const post = await CommunityPost.create({ authorId: req.user._id, text });
    const [shaped] = await feed.shapePosts([post], req.user._id);
    res.status(201).json({ success: true, post: shaped });

    // After the response, and never allowed to fail it: the post is persisted,
    // so a socket layer that is down should cost live delivery only.
    feed.publish('community:post', shaped);
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to publish a post', error);
    res.status(500).json({ error: 'Failed to post' });
  }
});

/**
 * DELETE /api/community/posts/:id — the author withdraws a post; an admin removes
 * it from the stream for everyone. Either way the row survives, flagged.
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
 *
 * A like is the reader's own mark on a post addressed to everyone, so it needs
 * none of the removal machinery: no reason, no audit chain, and the row is only
 * refused after removal because a removed post has left the stream entirely.
 * The room hears the new count (`community:like`) so every open feed agrees on
 * the number without a refetch; which accounts liked is never broadcast.
 */
router.post('/posts/:id/like', auth, async (req, res) => {
  try {
    const { id } = req.params;
    if (!ID_RE.test(id)) return res.status(400).json({ error: 'Invalid post id' });

    const post = await CommunityPost.findById(id);
    if (!post || post.removed) return res.status(404).json({ error: 'Post not found' });

    const me = String(req.user._id);
    const likes = Array.isArray(post.likes) ? post.likes.map(String) : [];
    const already = likes.includes(me);
    post.likes = already ? likes.filter((u) => u !== me) : [...likes, me];
    await post.save();

    const count = post.likes.length;
    res.json({ success: true, id: String(post._id), liked: !already, likes: count });
    feed.publish('community:like', { id: String(post._id), likes: count });
  } catch (error) {
    if (respondDriverError(res, error)) return;
    logger.error('community', 'failed to record a like', error);
    res.status(500).json({ error: 'Failed to record the like' });
  }
});

module.exports = router;
