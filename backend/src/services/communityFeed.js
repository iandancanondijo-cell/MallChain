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
 * `market:feed` (services/marketActivityFeed.js) is the structural precedent:
 * join the room, receive a bounded backlog, then receive deltas.
 */
const CommunityPost = require('../models/CommunityPost');
const User = require('../models/user');
const logger = require('../utils/logger');
const { privacyByAccount, isDiscoverable } = require('../utils/profileVisibility');

const ROOM = 'community:feed';
const MAX_TEXT = 800;
const BACKLOG = 50;
const MAX_PAGE = 100;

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
 * `authorId` to their own account id. `liked` is the one per-viewer field and it
 * is filled in only when a viewer id is passed (REST reads, the socket join
 * primer) — a broadcast cannot know who is listening, so its rows carry
 * `liked: false` and clients keep their own truth after a toggle.
 */
async function shapePosts(posts, viewerId = null) {
  const authorIds = [...new Set(posts.map((p) => String(p.authorId)))];
  const [authors, privacy] = await Promise.all([
    authorIds.length
      ? User.find({ _id: { $in: authorIds } }).select('username name avatarUrl erasedAt').lean()
      : [],
    privacyByAccount(authorIds),
  ]);
  const byId = new Map(authors.map((u) => [String(u._id), u]));

  return posts.map((p) => {
    const author = byId.get(String(p.authorId)) || {};
    const erased = !byId.has(String(p.authorId)) || Boolean(author.erasedAt);
    const named = erased ? false : isDiscoverable(privacy, p.authorId);
    const likes = Array.isArray(p.likes) ? p.likes : [];
    return {
      id: String(p._id),
      text: p.text,
      ts: p.createdAt,
      authorId: String(p.authorId),
      author: erased ? 'Deleted account' : (named && (author.username || author.name)) || 'Member',
      avatarUrl: erased ? null : (named ? author.avatarUrl || null : null),
      deleted: erased,
      likes: likes.length,
      liked: viewerId ? likes.some((id) => String(id) === String(viewerId)) : false,
    };
  });
}

/** Newest first. `before` is the createdAt of the last row the client already has. */
async function listPosts({ before = null, limit = BACKLOG, viewerId = null } = {}) {
  const size = Math.min(Math.max(Number(limit) || BACKLOG, 1), MAX_PAGE);
  const query = { removed: false };
  if (before) {
    const since = new Date(before);
    if (!Number.isNaN(since.getTime())) query.createdAt = { $lt: since };
  }
  const posts = await CommunityPost.find(query).sort({ createdAt: -1 }).limit(size).lean();
  return shapePosts(posts, viewerId);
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

module.exports = { ROOM, MAX_TEXT, BACKLOG, MAX_PAGE, shapePosts, listPosts, publish };
