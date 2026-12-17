const express = require('express');
const router = express.Router();
const auth = require('../middleware/auth');
const { limiters } = require('../middleware/rateLimiter');
const logger = require('../utils/logger');
const guard = require('../services/walletGuardrailsService');
const { GuardError } = guard;

const ADDRESS_RE = /^mall1[a-z0-9]{38,58}$/;

function ok(data) {
  return { ok: true, data };
}

function userIdOf(req) {
  return req.user?._id || req.user?.id || null;
}

function addressOf(req) {
  const raw = req.body?.address ?? req.query?.address ?? '';
  return String(raw || '').trim().toLowerCase();
}

function requireAddress(req, res) {
  const address = addressOf(req);
  if (!ADDRESS_RE.test(address)) {
    res.status(400).json({ ok: false, error: 'A valid mall1… wallet address is required.' });
    return null;
  }
  return address;
}

function respondError(res, err) {
  if (err instanceof GuardError) {
    return res.status(err.status).json({ ok: false, error: err.message, code: err.code });
  }
  logger.error('walletGuardrails', 'request failed', err);
  return res.status(500).json({ ok: false, error: 'Request failed' });
}

// GET /api/wallet-guardrails?address=mall1… — buckets, split, health, held
router.get('/', auth, limiters.standard, async (req, res) => {
  try {
    const address = requireAddress(req, res);
    if (!address) return;
    const profile = await guard.getProfile({ userId: userIdOf(req), walletAddress: address });
    return res.json(ok(profile));
  } catch (err) {
    return respondError(res, err);
  }
});

// PUT /api/wallet-guardrails/split — update auto-split percentages (sum = 100)
router.put('/split', auth, limiters.standard, async (req, res) => {
  try {
    const address = requireAddress(req, res);
    if (!address) return;
    const splitInput = req.body?.split ?? {
      essentials: req.body?.essentials,
      savings: req.body?.savings,
      safeToSpend: req.body?.safeToSpend,
    };
    await guard.setSplit({ userId: userIdOf(req), walletAddress: address, split: splitInput });
    const profile = await guard.getProfile({ userId: userIdOf(req), walletAddress: address });
    return res.json(ok(profile));
  } catch (err) {
    return respondError(res, err);
  }
});

// PUT /api/wallet-guardrails/obligations — log recurring bills / rent (KES)
router.put('/obligations', auth, limiters.standard, async (req, res) => {
  try {
    const address = requireAddress(req, res);
    if (!address) return;
    await guard.setObligations({ userId: userIdOf(req), walletAddress: address, obligations: req.body?.obligations });
    const profile = await guard.getProfile({ userId: userIdOf(req), walletAddress: address });
    return res.json(ok(profile));
  } catch (err) {
    return respondError(res, err);
  }
});

// POST /api/wallet-guardrails/split/preview — preview how an amount would split
router.post('/split/preview', auth, limiters.standard, async (req, res) => {
  try {
    const address = requireAddress(req, res);
    if (!address) return;
    const result = await guard.previewSplit({
      userId: userIdOf(req),
      walletAddress: address,
      amount: req.body?.amount,
      split: req.body?.split,
    });
    return res.json(ok(result));
  } catch (err) {
    return respondError(res, err);
  }
});

// POST /api/wallet-guardrails/impact — pre-sign impact check for an outgoing amount
router.post('/impact', auth, limiters.standard, async (req, res) => {
  try {
    const address = requireAddress(req, res);
    if (!address) return;
    const result = await guard.evaluateImpact({
      userId: userIdOf(req),
      walletAddress: address,
      amount: req.body?.amount,
    });
    return res.json(ok(result));
  } catch (err) {
    return respondError(res, err);
  }
});

// POST /api/wallet-guardrails/freeze — panic freeze (24h / 7d / 30d, non-reversible)
router.post('/freeze', auth, limiters.standard, async (req, res) => {
  try {
    const address = requireAddress(req, res);
    if (!address) return;
    await guard.freezeWallet({
      userId: userIdOf(req),
      walletAddress: address,
      hours: req.body?.hours,
      reason: req.body?.reason,
    });
    const profile = await guard.getProfile({ userId: userIdOf(req), walletAddress: address });
    return res.json(ok(profile));
  } catch (err) {
    return respondError(res, err);
  }
});

// GET /api/wallet-guardrails/held — transfers currently in 24h cooling-off hold
router.get('/held', auth, limiters.standard, async (req, res) => {
  try {
    const rawAddress = String(req.query?.address || '').trim().toLowerCase();
    const walletAddress = rawAddress && ADDRESS_RE.test(rawAddress) ? rawAddress : null;
    const held = await guard.listHeldTransfers({ userId: userIdOf(req), walletAddress });
    return res.json(ok(held.map(guard.serializeHeld)));
  } catch (err) {
    return respondError(res, err);
  }
});

// POST /api/wallet-guardrails/held/:id/cancel — cancel a held transfer before release
router.post('/held/:id/cancel', auth, limiters.standard, async (req, res) => {
  try {
    const rawAddress = String(req.body?.address || '').trim().toLowerCase();
    const walletAddress = rawAddress && ADDRESS_RE.test(rawAddress) ? rawAddress : null;
    const updated = await guard.cancelHeldTransfer({
      userId: userIdOf(req),
      id: req.params.id,
      walletAddress,
    });
    return res.json(ok({ cancelled: true, id: String(updated._id || req.params.id), status: updated.status }));
  } catch (err) {
    return respondError(res, err);
  }
});

module.exports = router;
