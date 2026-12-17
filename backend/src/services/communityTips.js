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
const axios = require('axios');
const mongoose = require('mongoose');
const { Types } = require('mongoose');
const CommunityPost = require('../models/CommunityPost');
const CommunityTip = require('../models/CommunityTip');
const User = require('../models/user');
const { config } = require('../config');
const { syncMallPointAccount } = require('./mallpointsService');
const { notify } = require('./notify');
const feed = require('./communityFeed');
const logger = require('../utils/logger');

const MIN_TIP = 0.01;
const MAX_TIP = 100;
const MAX_MEMO = 120;
const KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const TX_HASH_RE = /^[0-9a-fA-F]{64}$/;
const MLCNS_DECIMALS = 6;
const CHAIN_REST = (config.chain.rest || 'http://localhost:1317').replace(/\/$/, '');

function tipError(code, message, status) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function round6(value) {
  return Math.round(value * 10 ** MLCNS_DECIMALS) / 10 ** MLCNS_DECIMALS;
}

function tipMemoPrefix(postId) {
  return `tip-post:${postId}`;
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
      tips: await tipTotalsFor(postId, tipperId),
    };
  }

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const debited = await User.findOneAndUpdate(
        {
          _id: tipperId,
          $expr: {
            $gte: [
              { $subtract: [{ $ifNull: ['$mlpts_balance', 0] }, { $ifNull: ['$mlpts_purchased_balance', 0] }] },
              round2(amount),
            ],
          },
        },
        { $inc: { mlpts_balance: -round2(amount) } },
        { session, new: true },
      );
      if (!debited) {
        throw tipError('insufficient_mlpts', `You need ${round2(amount)} earned MLPTS to send this tip (purchased MLPTS are reserved for campaign funding)`, 409);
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
      if (!updated) throw tipError('post_not_found', 'Post not found', 404);
    });
  } catch (error) {
    // The transaction is aborted; drop the ledger row so the key can be reused
    // by a corrected retry instead of blocking it forever.
    await CommunityTip.deleteOne({ _id: ledger._id }).catch(() => {});
    throw error;
  } finally {
    await session.endSession().catch(() => {});
  }

  const totals = await postTipTotals(postId);
  const tips = {
    total: totals.total,
    myTotal: await tipperPostTotal(postId, tipperId),
    onchainTotal: totals.onchainTotal,
  };

  // The money has moved; everything below is delivery of the news.
  feed.publish('community:tip', { id: String(postId), tips: { total: totals.total } });
  try {
    const from = String(tipper.username || '').trim() ? `@${String(tipper.username).trim()}` : 'A reader';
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

/**
 * Where a tipper should send an on-chain MLCNS tip, and the memo that binds the
 * transfer to this post. Both sides must have a linked wallet: the chain can
 * only credit an address, and the server can only verify a transfer against
 * the tipper's linked address.
 */
async function tipTarget({ postId, authorId, tipperId }) {
  if (!Types.ObjectId.isValid(String(postId || ''))
    || !Types.ObjectId.isValid(String(authorId || ''))
    || !Types.ObjectId.isValid(String(tipperId || ''))) {
    throw tipError('invalid_tip_target', 'Invalid post id', 400);
  }
  if (String(authorId) === String(tipperId)) {
    throw tipError('self_tip', 'You cannot tip your own post', 400);
  }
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
    throw tipError('wallet_required', 'Link a Mallchain wallet before tipping on-chain', 409);
  }
  if (!authorWallet) {
    throw tipError('author_unavailable', 'The author has not linked a wallet, so they cannot receive tips yet', 409);
  }
  return {
    address: authorWallet,
    memoPrefix: tipMemoPrefix(postId),
    decimals: MLCNS_DECIMALS,
    min: MIN_TIP,
    max: MAX_TIP,
  };
}

async function fetchChainTx(txHash) {
  try {
    const { data } = await axios.get(
      `${CHAIN_REST}/cosmos/tx/v1beta1/txs/${encodeURIComponent(txHash)}`,
      { timeout: 6000 },
    );
    const txResponse = data?.tx_response || {};
    const body = txResponse.tx?.body || {};
    return {
      code: Number(txResponse.code ?? 0),
      txhash: txResponse.txhash || txHash,
      height: txResponse.height,
      timestamp: txResponse.timestamp || null,
      memo: body.memo || '',
      messages: Array.isArray(body.messages) ? body.messages : [],
    };
  } catch (error) {
    if (error.response?.status === 404) return null;
    const wrapped = new Error('The chain could not be reached to verify this transfer');
    wrapped.status = 503;
    throw wrapped;
  }
}

function microToMlcns(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n / 10 ** MLCNS_DECIMALS : NaN;
}

function findPayingTransfer(tx, { wallet, payTo }) {
  return tx.messages.find((message) => {
    const type = String(message['@type'] || message.typeUrl || '');
    if (!/MsgTransferMallcoin$/.test(type)) return false;
    const creator = message.creator || message.from || message.from_address;
    const to = message.to || message.to_address;
    return String(creator || '') === wallet && String(to || '') === payTo;
  }) || null;
}

/**
 * Record an already-broadcast MLCNS tip after proving it on chain.
 *
 * The transfer is the payer's own client-signed MsgTransferMallcoin; this
 * function never moves MLPTS or touches MallPointAccount. What it does is
 * verify the chain's record of `txHash` — success, a transfer from the tipper's
 * linked wallet to the author's, at least the claimed amount, carrying this
 * post's memo — and then write the ledger row and the post's mirrored total.
 * The hash and the idempotency key are each one-use, so neither a retried
 * confirm nor a recycled transfer can record a second tip.
 */
async function tipOnchain({ postId, authorId, tipperId, amount: rawAmount, memo, key, clientKey, txHash: rawTxHash }) {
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
    throw tipError('invalid_amount', `A tip must be between ${MIN_TIP} and ${MAX_TIP} MLCNS`, 400);
  }
  if (Math.abs(round6(amount) - amount) > 1e-9) {
    throw tipError('invalid_amount', 'An on-chain tip supports at most 6 decimal places', 400);
  }

  const txHash = String(rawTxHash || '').trim().replace(/^0x/i, '').toUpperCase();
  if (!TX_HASH_RE.test(txHash)) {
    throw tipError('invalid_tx_hash', 'txHash must be a 64-character hexadecimal transaction hash', 400);
  }

  const suppliedKey = String(key ?? clientKey ?? '').trim();
  if (suppliedKey && !KEY_RE.test(suppliedKey)) {
    throw tipError('invalid_key', 'The idempotency key must be 8-64 letters, digits, dashes or underscores', 400);
  }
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
    throw tipError('wallet_required', 'Link a Mallchain wallet before tipping — the transfer must come from your linked wallet', 409);
  }
  if (!authorWallet) {
    throw tipError('author_unavailable', 'The author has not linked a wallet, so they cannot receive tips yet', 409);
  }

  // A retried confirm of the same tip returns the recorded result before
  // touching the chain or consuming anything else.
  const existingByKey = await CommunityTip.findOne({ tipperId, key: idemKey }).lean();
  if (existingByKey) {
    if (String(existingByKey.postId) === String(postId)
      && existingByKey.rail === 'mcns'
      && String(existingByKey.txHash || '').toUpperCase() === txHash) {
      return {
        duplicate: true,
        amount: Number(existingByKey.amount),
        tipId: String(existingByKey._id),
        txHash,
        tips: await tipTotalsFor(postId, tipperId),
      };
    }
    throw tipError('key_reused', 'That request key was already used for a different tip', 409);
  }

  const existingByTx = await CommunityTip.findOne({ txHash }).lean();
  if (existingByTx) {
    throw tipError('tx_already_used', 'That transaction has already been recorded as a tip', 409);
  }

  const tx = await fetchChainTx(txHash);
  if (!tx) {
    throw tipError('tx_not_found', 'The chain has not indexed that transaction yet — try again in a few seconds.', 409);
  }
  if (tx.code !== 0) {
    throw tipError('tx_failed', 'That transaction failed on chain and moved no funds', 400);
  }
  const transfer = findPayingTransfer(tx, { wallet: tipperWallet, payTo: authorWallet });
  if (!transfer) {
    throw tipError('not_this_tip', 'That transaction did not send MALL from your linked wallet to the author\'s wallet.', 400);
  }
  const paidAmount = microToMlcns(transfer.amount);
  if (!Number.isFinite(paidAmount) || paidAmount + 1e-9 < round6(amount)) {
    throw tipError(
      'amount_too_low',
      `That transfer sent ${Number.isFinite(paidAmount) ? paidAmount : 0} MALL, below the ${round6(amount)} MALL tip.`,
      400,
    );
  }
  const expectedMemo = tipMemoPrefix(postId);
  if (!String(tx.memo || '').trim().toLowerCase().startsWith(expectedMemo.toLowerCase())) {
    throw tipError('not_this_tip', 'That transfer does not carry this post\'s tip memo.', 400);
  }

  let ledger;
  try {
    ledger = await CommunityTip.create({
      postId,
      authorId,
      tipperId,
      rail: 'mcns',
      amount: round6(amount),
      memo: note,
      key: idemKey,
      txHash,
      payerAddress: tipperWallet,
      payeeAddress: authorWallet,
    });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const existing = await CommunityTip.findOne({ tipperId, key: idemKey }).lean();
    if (existing
      && String(existing.postId) === String(postId)
      && existing.rail === 'mcns'
      && String(existing.txHash || '').toUpperCase() === txHash) {
      return {
        duplicate: true,
        amount: Number(existing.amount),
        tipId: String(existing._id),
        txHash,
        tips: await tipTotalsFor(postId, tipperId),
      };
    }
    if (existing) throw tipError('key_reused', 'That request key was already used for a different tip', 409);
    const byTx = await CommunityTip.findOne({ txHash }).lean();
    if (byTx) throw tipError('tx_already_used', 'That transaction has already been recorded as a tip', 409);
    throw error;
  }

  let totals;
  try {
    const updated = await CommunityPost.findOneAndUpdate(
      { _id: postId },
      { $inc: { tipMlcns: round6(amount) } },
      { new: true, projection: { tipPoints: 1, tipMlcns: 1 } },
    ).lean();
    if (!updated) {
      await CommunityTip.deleteOne({ _id: ledger._id }).catch(() => {});
      throw tipError('post_not_found', 'Post not found', 404);
    }
    totals = {
      total: round2(Number(updated.tipPoints || 0)),
      onchainTotal: round6(Number(updated.tipMlcns ?? round6(amount))),
    };
  } catch (error) {
    if (!Number.isInteger(error?.status)) {
      await CommunityTip.deleteOne({ _id: ledger._id }).catch(() => {});
    }
    throw error;
  }

  const tips = {
    total: totals.total,
    myTotal: await tipperPostTotal(postId, tipperId),
    onchainTotal: totals.onchainTotal,
  };

  feed.publish('community:tip', { id: String(postId), tips: { onchainTotal: totals.onchainTotal } });
  try {
    const from = String(tipper.username || '').trim() ? `@${String(tipper.username).trim()}` : 'A reader';
    await notify(authorId, {
      kind: 'transaction',
      title: 'You received an on-chain tip',
      body: `${from} tipped ${round6(amount)} MLCNS on-chain${note ? ` — "${note}"` : ''}.`,
      data: { postId: String(postId), amount: round6(amount), asset: 'MLCNS', txHash, route: `/community/post/${postId}` },
    });
  } catch (error) {
    logger.warn('community-tips', 'on-chain tip recorded but the author notification failed', error);
  }

  return { duplicate: false, amount: round6(amount), tipId: String(ledger._id), txHash, tips };
}

async function postTipTotals(postId) {
  const post = await CommunityPost.findById(postId).select('tipPoints tipMlcns').lean();
  return {
    total: Number(round2(Number(post?.tipPoints || 0))),
    onchainTotal: Number(round6(Number(post?.tipMlcns || 0))),
  };
}

async function tipTotalsFor(postId, tipperId) {
  const totals = await postTipTotals(postId);
  return {
    total: totals.total,
    myTotal: await tipperPostTotal(postId, tipperId),
    onchainTotal: totals.onchainTotal,
  };
}

async function tipperPostTotal(postId, tipperId) {
  const [row] = await CommunityTip.aggregate([
    {
      $match: {
        postId: new Types.ObjectId(String(postId)),
        tipperId: new Types.ObjectId(String(tipperId)),
        rail: { $ne: 'mcns' },
      },
    },
    { $group: { _id: null, total: { $sum: '$amount' } } },
  ]);
  return Number(round2(Number(row?.total || 0)));
}

module.exports = {
  MIN_TIP, MAX_TIP, MAX_MEMO, cleanMemo, tip, tipOnchain, tipTarget, tipMemoPrefix,
  __private: { fetchChainTx, findPayingTransfer, microToMlcns },
};
