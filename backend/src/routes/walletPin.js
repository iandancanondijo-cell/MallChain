/**
 * Wallet secret enrollment, verification, and rotation.
 *
 * POST /api/wallet/pin/verify-pin — compare one PIN or cipher with rate limiting
 * POST /api/wallet/pin/set-pin     — initial enrollment, or keyless recovery
 *                                    (recoveryEnrollment: true replaces the
 *                                    server hash for a device that re-imports
 *                                    its recovery phrase and holds no keys)
 * POST /api/wallet/pin/rotate      — current-secret-proofed, versioned rotation
 * GET  /api/wallet/pin/pin-status  — enrolled methods, active method, version
 *
 * Secrets never leave the device. The client sends bcrypt hashes for new
 * credentials; only a rotation's current-secret proof is sent for comparison.
 */
const express = require('express');
const router = express.Router();
const { requireAuth } = require('../middleware/auth');
const { requireVerifiedKyc } = require('../middleware/requireKyc');
const {
  WalletProtectionError,
  publicState,
  enrollWalletProtection,
  rotateWalletProtection,
  verifyWalletSecret,
} = require('../services/walletProtectionService');

function sendResult(res, result) {
  return res.status(result.status).json(result.body);
}

function sendError(res, error, req) {
  if (error instanceof WalletProtectionError) {
    return res.status(error.status).json({
      ok: false,
      code: error.code,
      error: error.message,
      ...error.details,
    });
  }
  const logger = require('../utils/logger');
  logger.error('wallet', 'Wallet protection request failed', error, {
    userId: req.user && (req.user._id || req.user.id),
    path: req.path,
  });
  return res.status(500).json({ ok: false, code: 'wallet_protection_failed', error: 'Wallet protection request failed. Please try again.' });
}

/**
 * Verify one enrolled secret. Body: { pin: string, method?: 'pin'|'cipher' }.
 * When method is omitted both enrolled hashes are compared in parallel and the
 * response names the one that matched. The user is never prompted twice.
 */
router.post('/verify-pin', requireAuth, async (req, res) => {
  try {
    const result = await verifyWalletSecret(req.user._id || req.user.id, req.body || {});
    return sendResult(res, result);
  } catch (error) {
    return sendError(res, error, req);
  }
});

/**
 * Initial enrollment only. Body:
 * { pinHash, method: 'pin'|'cipher', expectedVersion: 0, idempotencyKey }.
 * An account that already has either hash must use /rotate with proof of its
 * current secret; this endpoint can no longer overwrite a credential.
 */
router.post('/set-pin', requireAuth, requireVerifiedKyc({ allowExistingWallet: true }), async (req, res) => {
  try {
    const result = await enrollWalletProtection(req.user._id || req.user.id, req.body || {}, req);
    return sendResult(res, result);
  } catch (error) {
    return sendError(res, error, req);
  }
});

/**
 * Rotate or add a credential after proving any currently enrolled secret.
 * Body:
 * {
 *   currentSecret, currentMethod, newMethod, newPinHash,
 *   expectedVersion, idempotencyKey
 * }
 * The new method becomes the single active method. The other enrolled hash is
 * retained, so the user may keep both and unlock with either one.
 */
router.post('/rotate', requireAuth, requireVerifiedKyc({ allowExistingWallet: true }), async (req, res) => {
  try {
    const result = await rotateWalletProtection(req.user._id || req.user.id, req.body || {}, req);
    return sendResult(res, result);
  } catch (error) {
    return sendError(res, error, req);
  }
});

/** Enrolled methods and version, never the hashes themselves. */
router.get('/pin-status', requireAuth, async (req, res) => {
  try {
    const User = require('../models/user');
    const PinAttempt = require('../models/PinAttempt');
    const userId = req.user._id || req.user.id;
    const user = await User.findById(userId)
      .select('+wallet.pinHash +wallet.cipherHash')
      .lean();
    if (!user) return res.status(404).json({ ok: false, code: 'user_not_found', error: 'User not found' });

    const isLocked = await PinAttempt.isLocked(userId);
    let lockStatus = null;
    if (isLocked) {
      const doc = await PinAttempt.findOne({ userId });
      lockStatus = {
        locked: true,
        remainingSeconds: doc && doc.lockedUntil
          ? Math.max(0, Math.ceil((doc.lockedUntil.getTime() - Date.now()) / 1000))
          : 0,
      };
    }
    return res.json({ ...publicState(user), locked: !!lockStatus, lockStatus });
  } catch (error) {
    return sendError(res, error, req);
  }
});

module.exports = router;
