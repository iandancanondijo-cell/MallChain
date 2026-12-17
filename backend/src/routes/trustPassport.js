/**
 * Portable Trust Passport — a revocable, public share link that summarizes an
 * account's standing (KYC, badge, completed work, reviewer reputation, fraud
 * status) without naming the person or exposing their wallet. Every view reads
 * the live aggregate; nothing is cached in the passport document except the
 * token and view count.
 */
const express = require('express');
const crypto = require('crypto');
const router = express.Router();

const auth = require('../middleware/auth');
const User = require('../models/user');
const BadgeIssuance = require('../models/BadgeIssuance');
const MinesReviewer = require('../models/MinesReviewer');
const TrustPassport = require('../models/TrustPassport');
const { limiters } = require('../middleware/rateLimiter');
const logger = require('../utils/logger');

const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

function accountAgeDays(createdAt) {
  const started = new Date(createdAt).getTime();
  if (!Number.isFinite(started)) return 0;
  return Math.max(0, Math.floor((Date.now() - started) / 86400000));
}

function computeTrustScore({ verifiedKyc, badgeCount, tasksCompleted, reviewer, fraudStatusClear }) {
  let score = 0;
  if (verifiedKyc) score += 30;
  if (badgeCount > 0) score += 15;
  score += Math.min(20, Math.max(0, Number(tasksCompleted) || 0));
  if (reviewer) {
    const reputation = Math.max(0, Math.min(100, Number(reviewer.reputation) || 0));
    score += Math.round((reputation / 100) * 25);
  }
  if (fraudStatusClear) score += 10;
  return Math.max(0, Math.min(100, score));
}

function buildClaims(user, badgeCount, reviewer) {
  const verifiedKyc = Number(user.kycLevel) >= 2;
  const tasksCompleted = Number(user.tasks_completed) || 0;
  const fraudStatusClear = (user.fraud_status || 'clear') === 'clear';
  const reviewerClaims = reviewer ? {
    active: Boolean(reviewer.active),
    reputation: Number(reviewer.reputation) || 0,
    votes: Number(reviewer.votes) || 0,
    approvalRate: Number(reviewer.approvalRate) || 0,
  } : null;
  const trustScore = computeTrustScore({
    verifiedKyc,
    badgeCount,
    tasksCompleted,
    reviewer: reviewerClaims,
    fraudStatusClear,
  });
  return {
    verifiedKyc,
    kycLevel: Number(user.kycLevel) || 1,
    accountAgeDays: accountAgeDays(user.createdAt),
    tasksCompleted,
    badgeCount,
    reviewer: reviewerClaims,
    fraudStatusClear,
    trustScore,
    scoreBasis: 'KYC 30 + badge 15 + completed tasks up to 20 + reviewer reputation up to 25 + clean fraud status 10',
  };
}

async function loadAggregate(userId) {
  const [user, badgeCount, reviewer] = await Promise.all([
    User.findById(userId).select('kycLevel tasks_completed fraud_status createdAt erasedAt').lean(),
    BadgeIssuance.countDocuments({ userId }),
    MinesReviewer.findOne({ validator_id: { $in: [userId, String(userId)] } })
      .select('stakeStatus mining_reputation tasks_voted approval_rate')
      .lean(),
  ]);
  if (!user || user.erasedAt) return { user: null, badgeCount: 0, reviewer: null };
  const normalizedReviewer = reviewer ? {
    active: reviewer.stakeStatus === 'active',
    reputation: reviewer.mining_reputation,
    votes: reviewer.tasks_voted,
    approvalRate: reviewer.approval_rate,
  } : null;
  return { user, badgeCount: Number(badgeCount) || 0, reviewer: normalizedReviewer };
}

/** GET /api/trust-passport/me — the owner's live claims and share status. */
router.get('/me', auth, limiters.standard, async (req, res) => {
  try {
    const { user, badgeCount, reviewer } = await loadAggregate(req.user._id);
    if (!user) return res.status(404).json({ error: 'Account not found' });
    const passport = await TrustPassport.findOne({ userId: req.user._id }).lean();
    const activeShare = passport && !passport.revokedAt ? `/trust/${passport.token}` : null;
    return res.json({
      claims: buildClaims(user, badgeCount, reviewer),
      sharePath: activeShare,
      views: passport?.views || 0,
      sharedAt: activeShare ? (passport.rotatedAt || passport.createdAt) : null,
    });
  } catch (error) {
    logger.error('trust-passport', 'failed to load own passport', error);
    return res.status(500).json({ error: 'Failed to load your trust passport' });
  }
});

/** POST /api/trust-passport/share — mint or rotate the public share link. */
router.post('/share', auth, limiters.standard, async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('erasedAt').lean();
    if (!user || user.erasedAt) return res.status(404).json({ error: 'Account not found' });
    const token = crypto.randomBytes(16).toString('base64url');
    const now = new Date();
    const passport = await TrustPassport.findOneAndUpdate(
      { userId: req.user._id },
      {
        $set: { token, revokedAt: null, rotatedAt: now },
        $setOnInsert: { userId: req.user._id, views: 0 },
      },
      { new: true, upsert: true },
    ).lean();
    return res.json({ success: true, token: passport.token, sharePath: `/trust/${passport.token}`, sharedAt: now });
  } catch (error) {
    logger.error('trust-passport', 'failed to create share link', error);
    return res.status(500).json({ error: 'Failed to create a share link' });
  }
});

/** DELETE /api/trust-passport/share — revoke the current link. */
router.delete('/share', auth, limiters.standard, async (req, res) => {
  try {
    await TrustPassport.updateOne({ userId: req.user._id }, { $set: { revokedAt: new Date() } });
    return res.json({ success: true, revoked: true });
  } catch (error) {
    logger.error('trust-passport', 'failed to revoke share link', error);
    return res.status(500).json({ error: 'Failed to revoke the share link' });
  }
});

/** GET /api/trust-passport/:token — public, aggregate-only view. */
router.get('/:token', limiters.standard, async (req, res) => {
  try {
    const token = String(req.params.token || '');
    if (!TOKEN_RE.test(token)) return res.status(404).json({ error: 'Passport not found' });
    const passport = await TrustPassport.findOne({ token, revokedAt: null }).lean();
    if (!passport) return res.status(404).json({ error: 'Passport not found or revoked' });
    const { user, badgeCount, reviewer } = await loadAggregate(passport.userId);
    if (!user) return res.status(404).json({ error: 'Passport not found' });
    try {
      await TrustPassport.updateOne({ _id: passport._id }, { $inc: { views: 1 } });
    } catch {
      // View counting is informational; never fail a valid passport over it.
    }
    return res.json({
      passport: {
        ...buildClaims(user, badgeCount, reviewer),
        sharedAt: passport.rotatedAt || passport.createdAt,
        views: (Number(passport.views) || 0) + 1,
        scope: 'Aggregate standing only — no name, email, wallet address or account id is included.',
      },
    });
  } catch (error) {
    logger.error('trust-passport', 'failed to read public passport', error);
    return res.status(500).json({ error: 'Failed to load the trust passport' });
  }
});

router.__private = { buildClaims, computeTrustScore, accountAgeDays };

module.exports = router;
