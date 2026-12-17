/**
 * Payment requests — a shareable link that asks for a specific amount of MALL.
 *
 * This module never custodies anything. A request is a promise about what a
 * payment should look like (amount, note, pay-to address); the money moves in
 * the ordinary client-signed transfer the Send screen already broadcasts, and
 * `POST /:token/confirm` proves settlement by reading the transaction back from
 * the chain: success code, a mallcoin transfer from the caller's linked wallet
 * to the snapshotted address, at least the requested amount, mined after the
 * request was created. A hash already used for another request is refused, so
 * one transfer cannot settle two asks.
 *
 * The public read (`GET /token/:token`) is deliberately anonymous: the whole
 * point of the link is that a payer may not be signed in yet. It exposes the
 * request's amount, note, pay-to address and the requester's public handle —
 * never an email, phone or any other account data.
 */
const express = require('express');
const crypto = require('crypto');
const axios = require('axios');
const router = express.Router();

const auth = require('../middleware/auth');
const User = require('../models/user');
const PaymentRequest = require('../models/PaymentRequest');
const { config } = require('../config');
const { limiters } = require('../middleware/rateLimiter');
const { notify } = require('../services/notify');
const logger = require('../utils/logger');

const CHAIN_REST = (config.chain.rest || 'http://localhost:1317').replace(/\/$/, '');
const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const TX_HASH_RE = /^[0-9a-fA-F]{64}$/;
const MAX_AMOUNT = 100000;
const MAX_DAYS = 30;
const DEFAULT_DAYS = 7;
const MLCNS_DECIMALS = 6;

function cleanMemo(raw) {
  // Control characters go; the note is rendered in a page shared by link.
  return String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

function displayName(user) {
  if (!user) return 'Mallchain user';
  if (user.erasedAt) return 'Deleted account';
  return String(user.username || '').trim() || 'Mallchain user';
}

/** The status a reader sees, with an overdue open request reading `expired`. */
function effectiveStatus(doc, now = Date.now()) {
  if (doc.status === 'open' && new Date(doc.expiresAt).getTime() <= now) return 'expired';
  return doc.status;
}

function shape(doc, requester) {
  return {
    token: doc.token,
    amount: Number(doc.amount),
    memo: doc.memo || '',
    status: effectiveStatus(doc),
    expiresAt: doc.expiresAt,
    createdAt: doc.createdAt,
    payTo: doc.payTo,
    paidTxHash: doc.paidTxHash || null,
    paidAt: doc.paidAt || null,
    payerId: doc.payerId ? String(doc.payerId) : null,
    requester: requester
      ? {
        id: String(requester._id),
        name: displayName(requester),
        username: requester.erasedAt ? null : (requester.username || null),
        avatarUrl: requester.erasedAt ? null : (requester.avatarUrl || null),
        deleted: Boolean(requester.erasedAt),
      }
      : null,
  };
}

async function findRequester(id) {
  return User.findById(id).select('username name avatarUrl erasedAt').lean();
}

function randomToken() {
  return crypto.randomBytes(18).toString('base64url');
}

/**
 * Read one transaction from the chain's REST view.
 *
 * Returns `{ code, timestamp, memo, messages, height, txhash }` or null when
 * the node has not indexed the hash (yet). Throws only on an unreachable node,
 * which the route answers as 503 rather than pretending the tx is missing.
 */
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

/** The transfer in `tx` that pays `payTo` from `wallet`, if one exists. */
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
 * POST /api/payment-requests
 * Body: { amount, memo?, payerUsername?, expiresInDays? }
 */
router.post('/', auth, limiters.financial, async (req, res) => {
  try {
    const { amount, memo, payerUsername, expiresInDays } = req.body || {};

    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) {
      return res.status(400).json({ error: 'amount must be a positive number of MALL' });
    }
    if (value > MAX_AMOUNT) {
      return res.status(400).json({ error: `amount must be at most ${MAX_AMOUNT} MALL` });
    }
    const units = Math.round(value * 10 ** MLCNS_DECIMALS);
    if (Math.abs(units / 10 ** MLCNS_DECIMALS - value) > 1e-9) {
      return res.status(400).json({ error: 'amount supports at most 6 decimal places' });
    }

    const days = expiresInDays === undefined ? DEFAULT_DAYS : Number(expiresInDays);
    if (!Number.isFinite(days) || days < 1 || days > MAX_DAYS) {
      return res.status(400).json({ error: `expiresInDays must be between 1 and ${MAX_DAYS}` });
    }

    const requester = await User.findById(req.user._id);
    if (!requester) return res.status(404).json({ error: 'Account not found' });
    const plain = User.decryptUserPii(requester);
    if (!plain.walletAddress || !String(plain.walletAddress).startsWith('mall1')) {
      return res.status(409).json({
        error: 'wallet_required',
        message: 'Link a Mallchain wallet before requesting money — the link has to name the address that gets paid.',
      });
    }

    let payer = null;
    if (payerUsername) {
      const username = String(payerUsername).trim().replace(/^@/, '');
      if (!username) return res.status(400).json({ error: 'Invalid payer username' });
      payer = await User.findOne({ username });
      if (!payer) return res.status(404).json({ error: 'No account with that username' });
      if (String(payer._id) === String(requester._id)) {
        return res.status(400).json({ error: 'You cannot request money from yourself' });
      }
    }

    let doc = null;
    for (let attempt = 0; attempt < 3 && !doc; attempt += 1) {
      try {
        doc = await PaymentRequest.create({
          token: randomToken(),
          requesterId: requester._id,
          payTo: plain.walletAddress,
          amount: Number(value.toFixed(MLCNS_DECIMALS)),
          memo: cleanMemo(memo),
          payerId: payer ? payer._id : null,
          expiresAt: new Date(Date.now() + days * 24 * 60 * 60 * 1000),
        });
      } catch (error) {
        if (error?.code !== 11000) throw error;
      }
    }
    if (!doc) return res.status(500).json({ error: 'Could not allocate a request link — try again' });

    const requesterView = await findRequester(requester._id);
    return res.status(201).json({
      success: true,
      request: shape(doc, requesterView),
      sharePath: `/pay/${doc.token}`,
    });
  } catch (error) {
    if (error.status === 503) return res.status(503).json({ error: error.message });
    logger.error('payment-requests', 'failed to create a request', error);
    return res.status(500).json({ error: 'Failed to create the payment request' });
  }
});

/**
 * GET /api/payment-requests/mine
 * Created by me, addressed to me, paid by me, or paid to me.
 */
router.get('/mine', auth, limiters.standard, async (req, res) => {
  try {
    const me = req.user._id;
    const [sent, incoming] = await Promise.all([
      PaymentRequest.find({ requesterId: me }).sort({ createdAt: -1 }).limit(50).lean(),
      PaymentRequest
        .find({ $or: [{ payerId: me }, { paidBy: me }] })
        .sort({ createdAt: -1 })
        .limit(50)
        .lean(),
    ]);

    const requesterIds = [...new Set([...sent, ...incoming].map((doc) => String(doc.requesterId)))];
    const users = requesterIds.length
      ? await User.find({ _id: { $in: requesterIds } }).select('username name avatarUrl erasedAt').lean()
      : [];
    const byId = new Map(users.map((user) => [String(user._id), user]));

    res.json({
      sent: sent.map((doc) => shape(doc, byId.get(String(doc.requesterId)))),
      received: incoming.map((doc) => shape(doc, byId.get(String(doc.requesterId)))),
    });
  } catch (error) {
    logger.error('payment-requests', 'failed to list requests', error);
    res.status(500).json({ error: 'Failed to load payment requests' });
  }
});

/**
 * GET /api/payment-requests/token/:token — public card for the pay landing.
 */
router.get('/token/:token', limiters.standard, async (req, res) => {
  try {
    const { token } = req.params;
    if (!TOKEN_RE.test(String(token || ''))) {
      return res.status(400).json({ error: 'Invalid payment request link' });
    }
    const doc = await PaymentRequest.findOne({ token }).lean();
    if (!doc) return res.status(404).json({ error: 'This payment request does not exist' });
    const requester = await findRequester(doc.requesterId);
    res.json({ request: shape(doc, requester) });
  } catch (error) {
    logger.error('payment-requests', 'failed to read a request', error);
    res.status(500).json({ error: 'Failed to load the payment request' });
  }
});

/**
 * POST /api/payment-requests/token/:token/cancel — requester only.
 */
router.post('/token/:token/cancel', auth, limiters.financial, async (req, res) => {
  try {
    const updated = await PaymentRequest.findOneAndUpdate(
      { token: req.params.token, requesterId: req.user._id, status: 'open' },
      { $set: { status: 'cancelled' } },
      { new: true },
    ).lean();
    if (updated) {
      const requester = await findRequester(updated.requesterId);
      return res.json({ success: true, request: shape(updated, requester) });
    }
    const existing = await PaymentRequest.findOne({ token: req.params.token }).lean();
    if (!existing) return res.status(404).json({ error: 'This payment request does not exist' });
    if (String(existing.requesterId) !== String(req.user._id)) {
      return res.status(403).json({ error: 'Only the requester can cancel this payment request' });
    }
    if (existing.status === 'paid') {
      return res.status(409).json({ error: 'This request has already been paid' });
    }
    const requester = await findRequester(existing.requesterId);
    return res.json({ success: true, request: shape(existing, requester) });
  } catch (error) {
    logger.error('payment-requests', 'failed to cancel a request', error);
    res.status(500).json({ error: 'Failed to cancel the payment request' });
  }
});

/**
 * POST /api/payment-requests/token/:token/confirm — body { txHash }
 *
 * The payer calls this after their transfer is broadcast. Everything is
 * checked against the chain, not against the request's own claims.
 */
router.post('/token/:token/confirm', auth, limiters.financial, async (req, res) => {
  try {
    const { token } = req.params;
    const txHash = String(req.body?.txHash || '').replace(/^0x/i, '').toUpperCase();
    if (!TX_HASH_RE.test(txHash)) {
      return res.status(400).json({ error: 'txHash must be a 64-character hexadecimal transaction hash' });
    }

    const doc = await PaymentRequest.findOne({ token });
    if (!doc) return res.status(404).json({ error: 'This payment request does not exist' });

    if (doc.status === 'paid') {
      const requester = await findRequester(doc.requesterId);
      if (doc.paidTxHash && doc.paidTxHash.toUpperCase() === txHash) {
        return res.json({ success: true, alreadySettled: true, request: shape(doc, requester) });
      }
      return res.status(409).json({ error: 'This request was already settled by another transfer' });
    }
    if (doc.status === 'cancelled') {
      return res.status(409).json({ error: 'This request was cancelled' });
    }
    if (effectiveStatus(doc) === 'expired') {
      return res.status(409).json({ error: 'This request has expired' });
    }
    if (doc.payerId && String(doc.payerId) !== String(req.user._id)) {
      return res.status(403).json({ error: 'This request was addressed to someone else' });
    }

    const payer = await User.findById(req.user._id);
    if (!payer) return res.status(404).json({ error: 'Account not found' });
    const wallet = User.decryptUserPii(payer).walletAddress;
    if (!wallet) {
      return res.status(409).json({
        error: 'wallet_required',
        message: 'Link the wallet that sent this transfer before confirming the payment.',
      });
    }

    const tx = await fetchChainTx(txHash);
    if (!tx) {
      return res.status(409).json({
        error: 'tx_not_found',
        message: 'The chain has not indexed that transaction yet — try again in a few seconds.',
      });
    }
    if (tx.code !== 0) {
      return res.status(400).json({ error: 'That transaction failed on chain and moved no funds' });
    }

    const transfer = findPayingTransfer(tx, { wallet, payTo: doc.payTo });
    if (!transfer) {
      return res.status(400).json({
        error: 'not_this_request',
        message: 'That transaction did not send MALL from your wallet to the address this request names.',
      });
    }
    const paidAmount = microToMlcns(transfer.amount);
    if (!Number.isFinite(paidAmount) || paidAmount + 1e-9 < Number(doc.amount)) {
      return res.status(400).json({
        error: 'amount_too_low',
        message: `That transfer sent ${Number.isFinite(paidAmount) ? paidAmount : 0} MALL, below the ${doc.amount} MALL requested.`,
      });
    }

    // A transfer mined before the request existed cannot be its payment.
    if (tx.timestamp) {
      const minedAt = new Date(tx.timestamp).getTime();
      const createdAt = new Date(doc.createdAt).getTime();
      if (Number.isFinite(minedAt) && minedAt < createdAt - 5 * 60 * 1000) {
        return res.status(400).json({ error: 'Transfer predates this request' });
      }
    }

    // One transfer settles one request: a reused hash is a second claim.
    const reused = await PaymentRequest.findOne({
      paidTxHash: txHash,
      _id: { $ne: doc._id },
    }).select('_id').lean();
    if (reused) {
      return res.status(409).json({ error: 'That transaction already settled another payment request' });
    }

    const settled = await PaymentRequest.findOneAndUpdate(
      { _id: doc._id, status: 'open' },
      { $set: { status: 'paid', paidBy: req.user._id, paidTxHash: txHash, paidAt: new Date() } },
      { new: true },
    ).lean();
    if (!settled) {
      const latest = await PaymentRequest.findById(doc._id).lean();
      if (latest?.status === 'paid' && String(latest.paidTxHash).toUpperCase() === txHash) {
        const requester = await findRequester(latest.requesterId);
        return res.json({ success: true, alreadySettled: true, request: shape(latest, requester) });
      }
      return res.status(409).json({ error: 'This request changed while confirming — reload it' });
    }

    const requester = await findRequester(settled.requesterId);
    try {
      await notify(settled.requesterId, {
        kind: 'transaction',
        title: 'Payment received',
        body: `${paidAmount} MALL arrived for your payment request${settled.memo ? ` — "${settled.memo}"` : ''}.`,
        data: { token: settled.token, txHash, route: `/pay/${settled.token}` },
      });
    } catch (notifyError) {
      logger.warn('payment-requests', 'payer confirmed but notification failed', notifyError);
    }
    try {
      if (global.io) {
        global.io.to(`user:${settled.requesterId}`).emit('payment:request:paid', {
          token: settled.token,
          txHash,
          amount: paidAmount,
        });
      }
    } catch {
      // Live delivery is a convenience; the next read carries the status.
    }

    return res.json({ success: true, request: shape(settled, requester) });
  } catch (error) {
    if (error.status === 503) return res.status(503).json({ error: error.message });
    logger.error('payment-requests', 'failed to confirm a payment', error);
    return res.status(500).json({ error: 'Failed to confirm the payment' });
  }
});

// Exposed for tests that pin the verification rules without a live node.
router.__private = { cleanMemo, effectiveStatus, shape, findPayingTransfer, microToMlcns };

module.exports = router;
