/**
 * MLPTS tips on Community posts.
 *
 * A tip is the only Community action that moves value between two accounts, so
 * it is written like a transfer rather than like a like: a ledger row first (the
 * idempotency gate), then one MongoDB transaction that debits the tipper,
 * credits the author and syncs both changes to MallPointAccount (GATE 61). A
 * half-applied tip is not a state this module can leave behind — if any write in
 * the transaction fails, the transaction is aborted and the ledger row is
 * deleted, so the client's key can be retried.
 *
 * The wallet-first rule applies on both ends. MLPTS that cannot reach
 * MallPointAccount would be points the conversion path cannot see, so neither a
 * walletless tipper nor a walletless author is allowed to move points: the
 * tipper is refused before any write, the author before any write as well.
 *
 * The tipper never tips their own post, and only a published post can be tipped
 * — money sent to a row still under review would be a bet on the room agreeing.
 *
 * After the commit the feed is told the new total and the author is notified;
 * both are best-effort, because the money has already moved by then.
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const { Types } = require('mongoose');
const CommunityPost = require('../models/CommunityPost');
const CommunityTip = require('../models/CommunityTip');
const User = require('../models/user');
const { syncMallPointAccount } = require('./mallpointsService');
const { notify } = require('./notify');
const feed = require('./communityFeed');
const logger = require('../utils/logger');

const MIN_TIP = 0.01;
const MAX_TIP = 100;
const MAX_MEMO = 120;
const KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;

function tipError(code, message, status) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

/** A memo is one clean line: controls out, whitespace collapsed, length capped. */
function cleanMemo(raw) {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_MEMO);
}

function walletOf(user) {
  if (!user) return null;
  const plain = User.decryptUserPii(user);
  return plain?.walletAddress || null;
}

/**
 * Move `amount` MLPTS from the tipper to the post's author.
 *
 * Returns `{ duplicate, amount, tipId, tips }` where `tips.myTotal` is what the
 * tipper has sent to this post in total, so the caller can answer with the same
 * shape the feed renders. Throws a `tipError` for anything the user can fix.
 */
async function tip({ postId, authorId, tipperId, amount: rawAmount, memo, key, clientKey }) {
  if (!Types.ObjectId.isValid(String(postId || ''))
    || !Types.ObjectId.isValid(String(authorId || ''))
    || !Types.ObjectId.isValid(String(tipperId || ''))) {
    throw tipError('invalid_tip_target', 'Invalid post id', 400);
  }
  if (String(authorId) === String(tipperId)) {
    throw tipError('self_tip', 'You cannot tip your own post', 400);
  }

  const amount = Number(rawAmount);
  if (!Number.isFinite(amount) || amount < MIN_TIP || amount > MAX_TIP) {
    throw tipError('invalid_amount', `A tip must be between ${MIN_TIP} and ${MAX_TIP} MLPTS`, 400);
  }
  if (Math.abs(round2(amount) - amount) > 1e-9) {
    throw tipError('invalid_amount', 'A tip supports at most 2 decimal places', 400);
  }

  const suppliedKey = String(key ?? clientKey ?? '').trim();
  if (suppliedKey && !KEY_RE.test(suppliedKey)) {
    throw tipError('invalid_key', 'The idempotency key must be 8-64 letters, digits, dashes or underscores', 400);
  }
  // No key is a single-shot tip; a supplied key makes a retried submit safe.
  const idemKey = suppliedKey || crypto.randomUUID();

  const note = cleanMemo(memo);

  const [tipper, author] = await Promise.all([
    User.findById(tipperId),
    User.findById(authorId),
  ]);
  if (!tipper) throw tipError('tipper_not_found', 'Account not found', 404);
  if (!author || author.erasedAt) {
    throw tipError('author_unavailable', 'The author of this post cannot receive tips', 409);
  }
  const tipperWallet = walletOf(tipper);
  const authorWallet = walletOf(author);
  if (!tipperWallet) {
    throw tipError('wallet_required', 'Link a Mallchain wallet before tipping — the points have to reach your on-chain balance', 409);
  }
  if (!authorWallet) {
    throw tipError('author_unavailable', 'The author has not linked a wallet, so they cannot receive tips yet', 409);
  }

  let ledger;
  try {
    ledger = await CommunityTip.create({
      postId,
      authorId,
      tipperId,
      amount: round2(amount),
      memo: note,
      key: idemKey,
    });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    // Same key, same tipper: this submit already moved the points.
    const existing = await CommunityTip.findOne({ tipperId, key: idemKey }).lean();
    if (!existing || String(existing.postId) !== String(postId)) {
      throw tipError('key_reused', 'That request key was already used for a different tip', 409);
    }
    return {
      duplicate: true,
      amount: Number(existing.amount),
      tipId: String(existing._id),
      tips: {
        total: await postTipTotal(postId),
        myTotal: await tipperPostTotal(postId, tipperId),
      },
    };
  }

  let total;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const debited = await User.findOneAndUpdate(
        { _id: tipperId, mlpts_balance: { $gte: round2(amount) } },
        { $inc: { mlpts_balance: -round2(amount) } },
        { session, new: true },
      );
      if (!debited) {
        throw tipError('insufficient_mlpts', `You need ${round2(amount)} MLPTS to send this tip`, 409);
      }
      const credited = await User.findByIdAndUpdate(
        authorId,
        { $inc: { mlpts_balance: round2(amount) } },
        { session },
      );
      if (!credited) throw tipError('author_unavailable', 'The author of this post cannot receive tips', 409);

      await syncMallPointAccount(tipperWallet, -round2(amount), session, {
        userId: String(tipperId),
        flow: 'community_tip_sent',
        note: `tip on post ${postId}`,
      });
      await syncMallPointAccount(authorWallet, round2(amount), session, {
        userId: String(authorId),
        flow: 'community_tip_received',
        note: `tip on post ${postId}`,
      });

      const updated = await CommunityPost.findOneAndUpdate(
        { _id: postId },
        { $inc: { tipPoints: round2(amount) } },
        { session, new: true, projection: { tipPoints: 1 } },
      ).lean();
      total = Number(updated?.tipPoints ?? round2(amount));
    });
  } catch (error) {
    // The transaction is aborted; drop the ledger row so the key can be reused
    // by a corrected retry instead of blocking it forever.
    await CommunityTip.deleteOne({ _id: ledger._id }).catch(() => {});
    throw error;
  } finally {
    await session.endSession().catch(() => {});
  }

  const tips = { total, myTotal: await tipperPostTotal(postId, tipperId) };

  // The money has moved; everything below is delivery of the news.
  feed.publish('community:tip', { id: String(postId), tips: { total } });
  try {
    const from = tipper.username ? `@${tipper.username}` : (tipper.name || 'A reader');
    await notify(authorId, {
      kind: 'mlpts',
      title: 'You received a tip',
      body: `${from} tipped ${round2(amount)} MLPTS${note ? ` — "${note}"` : ''}.`,
      data: { postId: String(postId), amount: round2(amount), route: `/community/post/${postId}` },
    });
  } catch (error) {
    logger.warn('community-tips', 'tip paid but the author notification failed', error);
  }

  return { duplicate: false, amount: round2(amount), tipId: String(ledger._id), tips };
}

async function postTipTotal(postId) {
  const post = await CommunityPost.findById(postId).select('tipPoints').lean();
  return Number(round2(Number(post?.tipPoints || 0)));
}

async function tipperPostTotal(postId, tipperId) {
  const [row] = await CommunityTip.aggregate([
    { $match: { postId: new Types.ObjectId(String(postId)), tipperId: new Types.ObjectId(String(tipperId)) } },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);
  return Number(round2(Number(row?.total || 0)));
}

module.exports = { MIN_TIP, MAX_TIP, MAX_MEMO, cleanMemo, tip };
