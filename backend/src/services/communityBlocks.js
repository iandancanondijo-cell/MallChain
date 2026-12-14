/**
 * Block edges, read as a mutual refusal.
 *
 * `models/CommunityBlock.js` stores who acted; every caller of this service
 * gets the pair view, because no product surface wants the asymmetric one:
 * "who is in a block with me" is the only question the feed, suggestions,
 * search, notifications and messaging ask. Keeping the translation here means
 * a future surface cannot accidentally enforce half of a block.
 */
const CommunityBlock = require('../models/CommunityBlock');
const logger = require('../utils/logger');

const ID_RE = /^[a-f0-9]{24}$/i;

function usable(id) {
  return ID_RE.test(String(id || ''));
}

/**
 * Every account in a block with `userId`, either side. Empty for anonymous
 * viewers and for accounts that have never blocked or been blocked.
 */
async function blockedIdsFor(userId) {
  if (!usable(userId)) return [];
  try {
    const rows = await CommunityBlock
      .find({ $or: [{ blockerId: userId }, { blockedId: userId }] })
      .select('blockerId blockedId')
      .lean();
    return [...new Set(rows.map((row) => (
      String(row.blockerId) === String(userId) ? String(row.blockedId) : String(row.blockerId)
    )))];
  } catch (error) {
    // Fail closed for safety features: if the block list cannot be read, the
    // caller should not proceed as though nothing is blocked. Returning [] here
    // would leak blocked content during a database blip, so the read surfaces
    // an empty list only to callers that explicitly tolerate it (none today) —
    // for the feed path the failure is caught one level up and answers 500.
    logger.error('community-blocks', 'blocked list read failed', error);
    throw error;
  }
}

/** True when either account has blocked the other. */
async function isBlockedPair(a, b) {
  if (!usable(a) || !usable(b) || String(a) === String(b)) return false;
  try {
    const row = await CommunityBlock.exists({
      $or: [
        { blockerId: a, blockedId: b },
        { blockerId: b, blockedId: a },
      ],
    });
    return Boolean(row);
  } catch (error) {
    // Messaging calls this on its write path; an unreadable block list must not
    // silently permit delivery, so the error propagates to a 500.
    logger.error('community-blocks', 'block pair read failed', error);
    throw error;
  }
}

module.exports = { blockedIdsFor, isBlockedPair };
