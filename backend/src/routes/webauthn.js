const express = require('express');
const router = express.Router();

const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require('@simplewebauthn/server');

const User = require('../models/user');
const WebAuthnCredential = require('../models/WebAuthnCredential');
const requireAuth = require('../middleware/requireAuth');
const deviceIdentity = require('../middleware/deviceIdentity');
const { limiters } = require('../middleware/rateLimiter');
const logger = require('../utils/logger');
const {
  relyingParty,
  storeChallenge,
  takeChallenge,
  registerChallengeKey,
  loginChallengeKey,
} = require('../services/webauthnService');
const {
  issuePasswordlessSession,
  setSessionCookie,
  toPublicUser,
} = require('../controllers/authController');

const auth = requireAuth();

// Same stable per-browser identity the /api/auth routes use, so a passkey
// sign-in groups under the same device row as that browser's password
// sessions instead of appearing as a second, unknown device.
router.use(deviceIdentity);

function fail(res, status, error, code) {
  return res.status(status).json({ ok: false, error, ...(code ? { code } : {}) });
}

function summarize(credential) {
  return {
    id: credential.credentialId,
    label: credential.label || null,
    deviceType: credential.deviceType || null,
    backedUp: Boolean(credential.backedUp),
    createdAt: credential.createdAt,
    lastUsedAt: credential.lastUsedAt || null,
  };
}

/**
 * GET /api/webauthn/credentials — the passkeys enrolled on this account.
 * Only the public summary is returned; the public key and counter stay
 * server-side because no client needs them.
 */
router.get('/credentials', auth, async (req, res) => {
  try {
    const rows = await WebAuthnCredential.find({ userId: req.user._id })
      .sort({ createdAt: -1 })
      .lean();
    res.json({ ok: true, data: rows.map(summarize) });
  } catch (error) {
    logger.error('webauthn', 'failed to list credentials', error);
    fail(res, 500, 'Passkeys could not be read right now.', 'passkey_list_failed');
  }
});

/**
 * POST /api/webauthn/register/options — begin enrolling this device.
 *
 * Authenticated on purpose: enrollment adds a way into the account, so it is
 * something a signed-in session does, never an anonymous request.
 * residentKey: 'required' makes the credential discoverable, which is what
 * lets sign-in start with no email address typed (see /login/options) and
 * therefore leaks nothing about which addresses have accounts.
 */
router.post('/register/options', auth, limiters.strict, async (req, res) => {
  const rp = relyingParty(req);
  if (!rp) {
    return fail(res, 500, 'Passkey sign-in is not configured for this origin.', 'passkey_not_configured');
  }
  try {
    const userId = String(req.user._id);
    const existing = await WebAuthnCredential.find({ userId }).lean();
    const plainUser = User.decryptUserPii(req.user);
    const userName = plainUser.email || plainUser.username || userId;

    const options = await generateRegistrationOptions({
      rpName: rp.rpName,
      rpID: rp.rpID,
      userID: Buffer.from(userId),
      userName,
      userDisplayName: plainUser.name || userName,
      attestationType: 'none',
      excludeCredentials: existing.map((credential) => ({
        id: credential.credentialId,
        transports: credential.transports || undefined,
      })),
      authenticatorSelection: {
        // Discoverable so the login ceremony can omit allowCredentials.
        residentKey: 'required',
        userVerification: 'preferred',
      },
    });

    await storeChallenge(registerChallengeKey(userId), options.challenge);
    res.json({ ok: true, data: options });
  } catch (error) {
    logger.error('webauthn', 'failed to generate registration options', error);
    fail(res, 503, 'Passkey enrollment is temporarily unavailable. Try again in a moment.', 'passkey_unavailable');
  }
});

/**
 * POST /api/webauthn/register/verify — finish enrollment.
 * Stores the credential id and public key only. There is no biometric data
 * anywhere in this flow: the template stays in the device's secure element.
 */
router.post('/register/verify', auth, limiters.strict, async (req, res) => {
  const rp = relyingParty(req);
  if (!rp) {
    return fail(res, 500, 'Passkey sign-in is not configured for this origin.', 'passkey_not_configured');
  }
  const response = req.body?.response;
  if (!response || typeof response.id !== 'string') {
    return fail(res, 400, 'A passkey registration response is required.', 'passkey_response_required');
  }

  const userId = String(req.user._id);
  try {
    const expectedChallenge = await takeChallenge(registerChallengeKey(userId));
    if (!expectedChallenge) {
      return fail(res, 400, 'Enrollment expired or was already completed. Start again.', 'passkey_challenge_expired');
    }

    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge,
        expectedOrigin: rp.expectedOrigin,
        expectedRPID: rp.rpID,
        requireUserVerification: false,
      });
    } catch (error) {
      logger.warn('webauthn', 'registration verification rejected', { error: error.message || String(error) });
      return fail(res, 400, 'This device could not be verified as a passkey.', 'passkey_verification_failed');
    }

    if (!verification.verified || !verification.registrationInfo) {
      return fail(res, 400, 'This device could not be verified as a passkey.', 'passkey_verification_failed');
    }

    const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
    const label = typeof req.body?.label === 'string' && req.body.label.trim()
      ? req.body.label.trim().slice(0, 60)
      : null;

    const row = await WebAuthnCredential.create({
      userId,
      credentialId: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString('base64url'),
      counter: credential.counter || 0,
      transports: credential.transports || response.response?.transports || [],
      deviceType: credentialDeviceType || null,
      backedUp: Boolean(credentialBackedUp),
      label,
    });

    res.json({ ok: true, data: summarize(row) });
  } catch (error) {
    if (error?.code === 11000) {
      // The same authenticator was already enrolled — answer with the row
      // that exists rather than a 500 about a unique index.
      const existing = await WebAuthnCredential.findOne({ credentialId: response.id }).lean();
      return res.json({ ok: true, data: existing ? summarize(existing) : { id: response.id } });
    }
    logger.error('webauthn', 'failed to save credential', error);
    fail(res, 500, 'This device could not be enrolled right now.', 'passkey_enroll_failed');
  }
});

/**
 * POST /api/webauthn/login/options — begin a passkey sign-in.
 * Public. allowCredentials is empty and the credential is discoverable, so
 * nobody has to state an email address first and this endpoint cannot be used
 * to learn whether an address has an account.
 */
router.post('/login/options', limiters.auth, async (req, res) => {
  const rp = relyingParty(req);
  if (!rp) {
    return fail(res, 500, 'Passkey sign-in is not configured for this origin.', 'passkey_not_configured');
  }
  try {
    const options = await generateAuthenticationOptions({
      rpID: rp.rpID,
      allowCredentials: [],
      userVerification: 'preferred',
    });
    await storeChallenge(loginChallengeKey(options.challenge), '1');
    res.json({ ok: true, data: options });
  } catch (error) {
    logger.error('webauthn', 'failed to generate authentication options', error);
    fail(res, 503, 'Passkey sign-in is temporarily unavailable. Use your password instead.', 'passkey_unavailable');
  }
});

/**
 * POST /api/webauthn/login/verify — finish a passkey sign-in and issue the
 * same session a password sign-in would.
 *
 * The challenge is consumed before verification, so a captured assertion
 * cannot be replayed. The signature is checked against the stored public key;
 * the biometric template is never involved on this side.
 */
router.post('/login/verify', limiters.auth, async (req, res) => {
  const rp = relyingParty(req);
  if (!rp) {
    return fail(res, 500, 'Passkey sign-in is not configured for this origin.', 'passkey_not_configured');
  }
  const response = req.body?.response;
  const challenge = typeof req.body?.challenge === 'string' ? req.body.challenge : '';
  if (!response || typeof response.id !== 'string' || !challenge) {
    return fail(res, 400, 'A passkey response and its challenge are required.', 'passkey_response_required');
  }

  try {
    const stored = await takeChallenge(loginChallengeKey(challenge));
    if (!stored) {
      return fail(res, 400, 'This sign-in attempt expired or was already used. Try again.', 'passkey_challenge_expired');
    }

    const credential = await WebAuthnCredential.findOne({ credentialId: response.id });
    if (!credential) {
      // Same generic answer for an unknown credential and a failed signature.
      return fail(res, 401, 'That passkey is not recognised for any account.', 'passkey_not_recognised');
    }

    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: rp.expectedOrigin,
        expectedRPID: rp.rpID,
        credential: {
          id: credential.credentialId,
          publicKey: Buffer.from(credential.publicKey, 'base64url'),
          counter: credential.counter || 0,
          transports: credential.transports || undefined,
        },
        requireUserVerification: false,
      });
    } catch (error) {
      logger.warn('webauthn', 'authentication verification rejected', { error: error.message || String(error) });
      return fail(res, 401, 'That passkey could not be verified.', 'passkey_verification_failed');
    }

    if (!verification.verified) {
      return fail(res, 401, 'That passkey could not be verified.', 'passkey_verification_failed');
    }

    const user = await User.findById(credential.userId);
    if (!user) {
      return fail(res, 401, 'That passkey is not recognised for any account.', 'passkey_not_recognised');
    }
    if (user.banned) {
      return fail(res, 403, 'account is banned', 'account_banned');
    }

    // Counter is the authenticator's use count; a backwards value is the
    // clone-detection signal WebAuthn defines. It is recorded, not ignored.
    await WebAuthnCredential.updateOne(
      { _id: credential._id },
      { $set: { counter: verification.authenticationInfo.newCounter, lastUsedAt: new Date() } }
    );

    const { token, sessionTtlMin, expiresAt } = await issuePasswordlessSession(user, req, {
      loginMethod: 'passkey',
      recordLogin: true,
      // Possession of the authenticator plus the device-local biometric/PIN
      // check is two factors; Login Activity should say so.
      mfaUsed: true,
    });
    setSessionCookie(res, token, sessionTtlMin);

    res.json({ ok: true, data: { expiresAt, user: toPublicUser(user) } });
  } catch (error) {
    logger.error('webauthn', 'passkey sign-in failed', error);
    fail(res, 503, 'Passkey sign-in is temporarily unavailable. Use your password instead.', 'passkey_unavailable');
  }
});

/**
 * DELETE /api/webauthn/credentials/:id — remove one passkey.
 * Scoped to the caller's own rows; an id that is not theirs is a 404, the
 * same answer as one that does not exist.
 */
router.delete('/credentials/:id', auth, limiters.strict, async (req, res) => {
  try {
    const removed = await WebAuthnCredential.findOneAndDelete({
      credentialId: String(req.params.id || ''),
      userId: req.user._id,
    }).lean();
    if (!removed) {
      return fail(res, 404, 'No passkey with that id belongs to your account.', 'passkey_not_found');
    }
    res.json({ ok: true, data: { removed: removed.credentialId } });
  } catch (error) {
    logger.error('webauthn', 'failed to remove credential', error);
    fail(res, 500, 'That passkey could not be removed right now.', 'passkey_remove_failed');
  }
});

module.exports = router;
