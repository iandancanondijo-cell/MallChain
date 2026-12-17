/**
 * Chama / rotating savings circles (ROSCA).
 *
 * Non-custodial by construction: the service never holds or moves funds. A
 * circle is a schedule — every cycle, each member except that cycle's
 * recipient sends the fixed contribution directly to the recipient's address
 * with an ordinary signed transfer, then submits the transaction hash here.
 * The route reads the transaction back from the chain and only advances the
 * rotation once every payer for the cycle has a verified transfer.
 */
const express = require('express');
const crypto = require('crypto');
const axios = require('axios');
const mongoose = require('mongoose');
const router = express.Router();

const auth = require('../middleware/auth');
const User = require('../models/user');
const Chama = require('../models/Chama');
const PaymentRequest = require('../models/PaymentRequest');
const { config } = require('../config');
const { limiters } = require('../middleware/rateLimiter');
const { notify } = require('../services/notify');
const logger = require('../utils/logger');

const CHAIN_REST = (config.chain.rest || 'http://localhost:1317').replace(/\/$/, '');
const ADDRESS_RE = /^mall1[a-z0-9]{38,58}$/;
const TX_HASH_RE = /^[0-9a-f]{64}$/;
const CODE_RE = /^[A-Za-z0-9_-]{8,32}$/;
const ID_RE = /^[0-9a-fA-F]{24}$/;
const MAX_CONTRIBUTION = 1_000_000;
const MLCNS_DECIMALS = 6;
const BASE_UNITS = 10 ** MLCNS_DECIMALS;

function cleanText(raw, max) {
  return String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function displayName(user) {
  if (!user) return '';
  if (user.erasedAt) return 'Deleted account';
  return String(user.username || '').trim();
}

function randomInviteCode() {
  return crypto.randomBytes(9).toString('base64url');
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

function transferBaseUnits(transfer) {
  const raw = transfer?.amount;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return Number(raw.amount ?? raw.value ?? NaN);
  }
  if (Array.isArray(raw)) {
    const coin = raw.find((c) => {
      const denom = c?.denom || c?.denom_name || '';
      return /mlcns|mlcoin|mallcoin/i.test(denom);
    }) || raw[0];
    return Number(coin?.amount ?? NaN);
  }
  return Number(raw);
}

/** The transfer in `tx` that pays `to` from `from`, if one exists. */
function findMatchingTransfer(tx, { from, to }) {
  return (tx.messages || []).find((message) => {
    const type = String(message['@type'] || message.typeUrl || '');
    if (!/MsgTransferMallcoin$/.test(type)) return false;
    const creator = message.creator || message.from || message.from_address;
    const recipient = message.to || message.to_address;
    return String(creator || '') === from && String(recipient || '') === to;
  }) || null;
}

function isMember(doc, viewerId) {
  if (!viewerId) return false;
  return (doc.members || []).some((m) => String(m.userId) === String(viewerId));
}

function shape(doc, viewerId) {
  const members = (doc.members || []).map((m) => ({
    address: m.address,
    name: m.name || 'Mallchain member',
    joinedAt: m.joinedAt,
    isCreator: String(m.userId) === String(doc.creatorId),
    isMe: viewerId ? String(m.userId) === String(viewerId) : false,
  }));
  const cycles = doc.cycles || [];
  const activeCycle = cycles.find((c) => c.index === doc.currentCycle) || null;
  const viewerIsMember = isMember(doc, viewerId);
  return {
    id: String(doc._id),
    name: doc.name,
    description: doc.description || '',
    contributionMlcns: Number(doc.contributionMlcns),
    memberCap: doc.memberCap,
    cycleIntervalDays: doc.cycleIntervalDays,
    status: doc.status,
    inviteCode: viewerIsMember ? doc.inviteCode : null,
    memberCount: members.length,
    members,
    currentCycle: doc.currentCycle,
    totalCycles: members.length,
    currentRecipientAddress: activeCycle ? activeCycle.recipientAddress : null,
    cycleStartedAt: activeCycle ? activeCycle.startedAt : null,
    cycleContributions: activeCycle
      ? (activeCycle.contributions || []).map((c) => ({
        memberAddress: c.memberAddress,
        txHash: c.txHash,
        amount: Number(c.amount),
        paidAt: c.paidAt,
      }))
      : [],
    paidCount: activeCycle ? (activeCycle.contributions || []).length : 0,
    requiredCount: activeCycle ? Math.max(0, members.length - 1) : 0,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

function previewShape(doc, creatorName) {
  return {
    name: doc.name,
    description: doc.description || '',
    contributionMlcns: Number(doc.contributionMlcns),
    memberCap: doc.memberCap,
    memberCount: (doc.members || []).length,
    cycleIntervalDays: doc.cycleIntervalDays,
    status: doc.status,
    creatorName: creatorName || 'Mallchain user',
  };
}

async function memberNameFor(userId, fallback) {
  try {
    const user = await User.findById(userId).select('username name erasedAt').lean();
    return displayName(user) || fallback;
  } catch {
    return fallback;
  }
}

async function safeNotify(userId, payload) {
  try {
    await notify(userId, payload);
  } catch (error) {
    logger.warn('chamas', 'notification failed', error);
  }
}

function parseContribution(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  if (number > MAX_CONTRIBUTION) return null;
  const units = Math.round(number * BASE_UNITS);
  if (Math.abs(units / BASE_UNITS - number) > 1e-9) return null;
  return Number(number.toFixed(MLCNS_DECIMALS));
}

/**
 * POST /api/chamas
 * Body: { name, description?, contributionMlcns, memberCap?, cycleIntervalDays?, walletAddress }
 */
router.post('/', auth, limiters.financial, async (req, res) => {
  try {
    const body = req.body || {};
    const name = cleanText(body.name, 80);
    if (name.length < 2) return res.status(400).json({ error: 'name must be at least 2 characters' });
    const description = cleanText(body.description, 200);
    const contributionMlcns = parseContribution(body.contributionMlcns);
    if (contributionMlcns === null) {
      return res.status(400).json({ error: `contributionMlcns must be a positive number with at most 6 decimals (max ${MAX_CONTRIBUTION})` });
    }
    const memberCap = body.memberCap === undefined ? 10 : Number(body.memberCap);
    if (!Number.isInteger(memberCap) || memberCap < 2 || memberCap > 50) {
      return res.status(400).json({ error: 'memberCap must be an integer between 2 and 50' });
    }
    const cycleIntervalDays = body.cycleIntervalDays === undefined ? 30 : Number(body.cycleIntervalDays);
    if (!Number.isInteger(cycleIntervalDays) || cycleIntervalDays < 1 || cycleIntervalDays > 90) {
      return res.status(400).json({ error: 'cycleIntervalDays must be an integer between 1 and 90' });
    }
    const walletAddress = String(body.walletAddress || '').trim();
    if (!ADDRESS_RE.test(walletAddress)) {
      return res.status(400).json({ error: 'walletAddress must be a valid mall1… address' });
    }

    const nameForMember = await memberNameFor(req.user._id, 'Mallchain member');
    let doc = null;
    for (let attempt = 0; attempt < 3 && !doc; attempt += 1) {
      try {
        doc = await Chama.create({
          name,
          description,
          creatorId: req.user._id,
          contributionMlcns,
          memberCap,
          cycleIntervalDays,
          inviteCode: randomInviteCode(),
          status: 'open',
          members: [{
            userId: req.user._id,
            address: walletAddress,
            name: nameForMember,
            joinedAt: new Date(),
          }],
          currentCycle: 0,
          cycles: [],
        });
      } catch (error) {
        if (error?.code !== 11000) throw error;
      }
    }
    if (!doc) return res.status(500).json({ error: 'Could not allocate an invite code — try again' });
    return res.status(201).json({ success: true, chama: shape(doc, req.user._id) });
  } catch (error) {
    logger.error('chamas', 'failed to create circle', error);
    return res.status(500).json({ error: 'Failed to create the savings circle' });
  }
});

/**
 * GET /api/chamas/mine — circles the caller belongs to.
 */
router.get('/mine', auth, limiters.standard, async (req, res) => {
  try {
    const docs = await Chama.find({ 'members.userId': req.user._id })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    return res.json({ circles: docs.map((doc) => shape(doc, req.user._id)) });
  } catch (error) {
    logger.error('chamas', 'failed to list circles', error);
    return res.status(500).json({ error: 'Failed to load savings circles' });
  }
});

/**
 * POST /api/chamas/join
 * Body: { inviteCode, walletAddress, name? }
 */
router.post('/join', auth, limiters.financial, async (req, res) => {
  try {
    const body = req.body || {};
    const inviteCode = String(body.inviteCode || '').trim();
    if (!CODE_RE.test(inviteCode)) {
      return res.status(400).json({ error: 'Invalid invite code' });
    }
    const walletAddress = String(body.walletAddress || '').trim();
    if (!ADDRESS_RE.test(walletAddress)) {
      return res.status(400).json({ error: 'walletAddress must be a valid mall1… address' });
    }
    const existing = await Chama.findOne({ inviteCode });
    if (!existing) return res.status(404).json({ error: 'No savings circle uses that invite code' });
    if (existing.status !== 'open') {
      return res.status(409).json({ error: 'This circle has already started or been closed' });
    }
    if (existing.members.some((m) => m.address === walletAddress)) {
      return res.status(409).json({ error: 'That wallet is already a member of this circle' });
    }
    if (existing.members.some((m) => String(m.userId) === String(req.user._id))) {
      return res.status(409).json({ error: 'You are already a member of this circle' });
    }
    if (existing.members.length >= existing.memberCap) {
      return res.status(409).json({ error: 'This circle is full' });
    }
    const name = cleanText(body.name, 40) || await memberNameFor(req.user._id, 'Mallchain member');
    const updated = await Chama.findOneAndUpdate(
      {
        _id: existing._id,
        status: 'open',
        'members.address': { $ne: walletAddress },
        'members.userId': { $ne: req.user._id },
        $expr: { $lt: [{ $size: '$members' }, '$memberCap'] },
      },
      {
        $push: {
          members: {
            userId: req.user._id,
            address: walletAddress,
            name,
            joinedAt: new Date(),
          },
        },
      },
      { new: true },
    );
    if (!updated) return res.status(409).json({ error: 'This circle changed while joining — reload it' });
    return res.json({ success: true, chama: shape(updated, req.user._id) });
  } catch (error) {
    logger.error('chamas', 'failed to join circle', error);
    return res.status(500).json({ error: 'Failed to join the savings circle' });
  }
});

/**
 * GET /api/chamas/invite/:code — public preview of a circle before joining.
 * Never exposes member wallets or account identifiers.
 */
router.get('/invite/:code', limiters.standard, async (req, res) => {
  try {
    const code = String(req.params.code || '');
    if (!CODE_RE.test(code)) return res.status(400).json({ error: 'Invalid invite code' });
    const doc = await Chama.findOne({ inviteCode: code }).lean();
    if (!doc) return res.status(404).json({ error: 'No savings circle uses that invite code' });
    const creatorName = await memberNameFor(doc.creatorId, 'Mallchain user');
    return res.json({ circle: previewShape(doc, creatorName) });
  } catch (error) {
    logger.error('chamas', 'failed to read invite', error);
    return res.status(500).json({ error: 'Failed to load the savings circle' });
  }
});

/**
 * GET /api/chamas/:id — member detail with rotation and contribution state.
 */
router.get('/:id', auth, limiters.standard, async (req, res) => {
  try {
    if (!ID_RE.test(String(req.params.id || ''))) {
      return res.status(404).json({ error: 'Savings circle not found' });
    }
    const doc = await Chama.findById(req.params.id).lean();
    if (!doc) return res.status(404).json({ error: 'Savings circle not found' });
    if (!isMember(doc, req.user._id)) {
      return res.status(403).json({ error: 'You are not a member of this circle' });
    }
    return res.json({ chama: shape(doc, req.user._id) });
  } catch (error) {
    logger.error('chamas', 'failed to read circle', error);
    return res.status(500).json({ error: 'Failed to load the savings circle' });
  }
});

/**
 * POST /api/chamas/:id/start — creator starts the rotation once >= 2 members.
 */
router.post('/:id/start', auth, limiters.financial, async (req, res) => {
  try {
    if (!ID_RE.test(String(req.params.id || ''))) {
      return res.status(404).json({ error: 'Savings circle not found' });
    }
    const doc = await Chama.findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Savings circle not found' });
    if (String(doc.creatorId) !== String(req.user._id)) {
      return res.status(403).json({ error: 'Only the creator can start this circle' });
    }
    if (doc.status !== 'open') {
      return res.status(409).json({ error: 'This circle has already been started or closed' });
    }
    if (doc.members.length < 2) {
      return res.status(409).json({ error: 'At least two members are needed to start' });
    }
    const now = new Date();
    const updated = await Chama.findOneAndUpdate(
      { _id: doc._id, creatorId: req.user._id, status: 'open' },
      {
        $set: {
          status: 'active',
          currentCycle: 1,
          cycles: [{
            index: 1,
            recipientAddress: doc.members[0].address,
            startedAt: now,
            completedAt: null,
            contributions: [],
          }],
        },
      },
      { new: true },
    );
    if (!updated) return res.status(409).json({ error: 'This circle changed while starting — reload it' });
    for (const member of updated.members) {
      if (String(member.userId) === String(req.user._id)) continue;
      await safeNotify(member.userId, {
        kind: 'transaction',
        title: 'Your chama has started',
        body: `"${updated.name}" begins with ${updated.members.length} members — cycle 1 pays ${doc.members[0].name || 'the first member'}.`,
        data: { chamaId: String(updated._id), route: `/chamas/${updated._id}` },
      });
    }
    return res.json({ success: true, chama: shape(updated, req.user._id) });
  } catch (error) {
    logger.error('chamas', 'failed to start circle', error);
    return res.status(500).json({ error: 'Failed to start the savings circle' });
  }
});

/**
 * POST /api/chamas/:id/contributions
 * Body: { fromAddress, txHash } — verify this cycle's direct transfer and
 * advance the rotation once every required payer has settled.
 */
router.post('/:id/contributions', auth, limiters.financial, async (req, res) => {
  try {
    if (!ID_RE.test(String(req.params.id || ''))) {
      return res.status(404).json({ error: 'Savings circle not found' });
    }
    const body = req.body || {};
    const fromAddress = String(body.fromAddress || '').trim();
    if (!ADDRESS_RE.test(fromAddress)) {
      return res.status(400).json({ error: 'fromAddress must be a valid mall1… address' });
    }
    const txHash = String(body.txHash || '').replace(/^0x/i, '').toUpperCase();
    if (!TX_HASH_RE.test(txHash)) {
      return res.status(400).json({ error: 'txHash must be a 64-character hexadecimal transaction hash' });
    }
    const doc = await Chama.findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Savings circle not found' });
    if (doc.status !== 'active') {
      return res.status(409).json({ error: 'This circle is not currently collecting contributions' });
    }
    const pos = doc.cycles.findIndex((c) => c.index === doc.currentCycle);
    const cycle = pos >= 0 ? doc.cycles[pos] : null;
    if (!cycle) return res.status(409).json({ error: 'This circle has no active cycle' });

    const member = doc.members.find((m) => m.address === fromAddress);
    if (!member) return res.status(403).json({ error: 'That address is not a member of this circle' });
    if (String(member.userId) !== String(req.user._id)) {
      return res.status(403).json({ error: 'You can only submit your own contribution' });
    }
    if (fromAddress === cycle.recipientAddress) {
      return res.status(400).json({ error: 'This cycle pays you — you do not contribute to yourself' });
    }
    if (cycle.contributions.some((c) => c.memberAddress === fromAddress)) {
      return res.status(409).json({ error: 'You already paid your contribution for this cycle' });
    }
    if (doc.cycles.some((c) => c.contributions.some((x) => x.txHash === txHash))) {
      return res.status(409).json({ error: 'That transaction was already used in this circle' });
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
    const transfer = findMatchingTransfer(tx, { from: fromAddress, to: cycle.recipientAddress });
    if (!transfer) {
      return res.status(400).json({
        error: 'not_this_chama',
        message: 'That transaction did not send MALL from your wallet to this cycle\'s recipient.',
      });
    }
    const paidAmount = transferBaseUnits(transfer) / BASE_UNITS;
    if (!Number.isFinite(paidAmount) || paidAmount + 1e-9 < Number(doc.contributionMlcns)) {
      return res.status(400).json({
        error: 'amount_too_low',
        message: `That transfer sent ${Number.isFinite(paidAmount) ? paidAmount : 0} MALL, below the ${doc.contributionMlcns} MALL contribution.`,
      });
    }
    if (tx.timestamp) {
      const minedAt = new Date(tx.timestamp).getTime();
      const startedAt = new Date(cycle.startedAt).getTime();
      if (Number.isFinite(minedAt) && Number.isFinite(startedAt) && minedAt < startedAt - 5 * 60 * 1000) {
        return res.status(400).json({ error: 'Transfer predates this cycle' });
      }
    }
    let usedElsewhere = null;
    try {
      usedElsewhere = await PaymentRequest.findOne({ paidTxHash: txHash }).select('_id').lean();
    } catch {
      usedElsewhere = null;
    }
    if (usedElsewhere) {
      return res.status(409).json({ error: 'That transaction already settled another request' });
    }

    const contribution = {
      memberAddress: fromAddress,
      txHash,
      amount: paidAmount,
      paidAt: new Date(),
    };
    let latest = await Chama.findOneAndUpdate(
      {
        _id: doc._id,
        status: 'active',
        currentCycle: cycle.index,
        [`cycles.${pos}.contributions.memberAddress`]: { $ne: fromAddress },
      },
      { $push: { [`cycles.${pos}.contributions`]: contribution } },
      { new: true },
    );
    if (!latest) {
      return res.status(409).json({ error: 'This cycle changed while confirming — reload it' });
    }

    const updatedCycle = latest.cycles[pos];
    const required = latest.members
      .map((m) => m.address)
      .filter((address) => address !== updatedCycle.recipientAddress);
    const paid = new Set((updatedCycle.contributions || []).map((c) => c.memberAddress));
    const cycleComplete = required.every((address) => paid.has(address));

    if (cycleComplete) {
      const now = new Date();
      const claimed = await Chama.findOneAndUpdate(
        {
          _id: latest._id,
          status: 'active',
          currentCycle: cycle.index,
          [`cycles.${pos}.completedAt`]: null,
        },
        { $set: { [`cycles.${pos}.completedAt`]: now } },
        { new: true },
      );
      if (claimed) {
        if (cycle.index >= latest.members.length) {
          latest = await Chama.findOneAndUpdate(
            { _id: latest._id, status: 'active', currentCycle: cycle.index },
            { $set: { status: 'completed' } },
            { new: true },
          ) || claimed;
          for (const m of latest.members) {
            await safeNotify(m.userId, {
              kind: 'transaction',
              title: 'Chama completed',
              body: `"${latest.name}" completed all ${latest.members.length} cycles.`,
              data: { chamaId: String(latest._id), route: `/chamas/${latest._id}` },
            });
          }
        } else {
          const nextIndex = cycle.index + 1;
          const nextRecipient = latest.members[cycle.index];
          latest = await Chama.findOneAndUpdate(
            { _id: latest._id, status: 'active', currentCycle: cycle.index },
            {
              $set: { currentCycle: nextIndex },
              $push: {
                cycles: {
                  index: nextIndex,
                  recipientAddress: nextRecipient.address,
                  startedAt: now,
                  completedAt: null,
                  contributions: [],
                },
              },
            },
            { new: true },
          ) || claimed;
          for (const m of latest.members) {
            await safeNotify(m.userId, {
              kind: 'transaction',
              title: 'Chama cycle complete',
              body: `"${latest.name}" moved to cycle ${nextIndex} — ${nextRecipient.name || 'the next member'} receives next.`,
              data: { chamaId: String(latest._id), route: `/chamas/${latest._id}` },
            });
          }
        }
      }
    }

    return res.json({
      success: true,
      cycleComplete,
      chama: shape(latest, req.user._id),
    });
  } catch (error) {
    if (error.status === 503) return res.status(503).json({ error: error.message });
    logger.error('chamas', 'failed to confirm contribution', error);
    return res.status(500).json({ error: 'Failed to confirm the contribution' });
  }
});

/**
 * POST /api/chamas/:id/cancel — creator cancels a circle that has not started.
 */
router.post('/:id/cancel', auth, limiters.financial, async (req, res) => {
  try {
    if (!ID_RE.test(String(req.params.id || ''))) {
      return res.status(404).json({ error: 'Savings circle not found' });
    }
    const updated = await Chama.findOneAndUpdate(
      { _id: req.params.id, creatorId: req.user._id, status: 'open' },
      { $set: { status: 'cancelled' } },
      { new: true },
    );
    if (!updated) {
      const existing = await Chama.findById(req.params.id);
      if (!existing) return res.status(404).json({ error: 'Savings circle not found' });
      if (String(existing.creatorId) !== String(req.user._id)) {
        return res.status(403).json({ error: 'Only the creator can cancel this circle' });
      }
      return res.status(409).json({ error: 'Only an open circle that has not started can be cancelled' });
    }
    return res.json({ success: true, chama: shape(updated, req.user._id) });
  } catch (error) {
    logger.error('chamas', 'failed to cancel circle', error);
    return res.status(500).json({ error: 'Failed to cancel the savings circle' });
  }
});

/**
 * POST /api/chamas/:id/leave — a non-creator member leaves before the start.
 */
router.post('/:id/leave', auth, limiters.financial, async (req, res) => {
  try {
    if (!ID_RE.test(String(req.params.id || ''))) {
      return res.status(404).json({ error: 'Savings circle not found' });
    }
    const doc = await Chama.findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Savings circle not found' });
    if (doc.status !== 'open') {
      return res.status(409).json({ error: 'Only an open circle that has not started allows leaving' });
    }
    if (String(doc.creatorId) === String(req.user._id)) {
      return res.status(400).json({ error: 'The creator can cancel the circle instead of leaving' });
    }
    const member = doc.members.find((m) => String(m.userId) === String(req.user._id));
    if (!member) return res.status(403).json({ error: 'You are not a member of this circle' });
    const updated = await Chama.findOneAndUpdate(
      { _id: doc._id, status: 'open' },
      { $pull: { members: { userId: req.user._id } } },
      { new: true },
    );
    return res.json({ success: true, chama: updated ? shape(updated, req.user._id) : null });
  } catch (error) {
    logger.error('chamas', 'failed to leave circle', error);
    return res.status(500).json({ error: 'Failed to leave the savings circle' });
  }
});

router.__private = {
  cleanText,
  shape,
  previewShape,
  findMatchingTransfer,
  transferBaseUnits,
  parseContribution,
};

module.exports = router;
