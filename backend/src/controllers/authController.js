const User = require('../models/user');
const UserSettings = require('../models/UserSettings');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const totp = require('../utils/totp');
const { config } = require('../config');
const { revokeToken, revokeAllUserTokens, isRevoked } = require('../middleware/tokenDenylist');
const { stampCurrentSession, checkLoginCooldown, handleExpiredToken, cooldownMinutes } = require('../middleware/sessionCooldown');
const getRedis = require('../mallwallet/queue/redis');
const { blindIndex, decryptField } = require('../utils/fieldEncryption');
const { normalizePhone } = require('../utils/phone');
const activityEvents = require('../services/activityEvents');
const EmailVerification = require('../models/emailVerification');
const brevoService = require('../services/brevoService');
const logger = require('../utils/logger');
const { effectiveSessionTtlMinutes } = require('../utils/sessionPolicy');
const {
  recordIssuedSession,
  recordFailedLoginAttempt,
  endSessionByJti,
  endAllSessions,
} = require('../services/sessionRegistry');

const LINK_WALLET_SIGNATURE_MAX_AGE_MS = 10 * 60 * 1000;
const ADR036_CONSUMED_TTL_SECONDS = 60 * 60;
const walletLinkAuthorizationService = require('../services/walletLinkAuthorizationService');

function validateWalletLinkProof(body = {}) {
  const { address, timestamp, pubKey, signature } = body;
  const { bech32 } = require('bech32');
  let decoded;
  try {
    decoded = bech32.decode(String(address || ''));
  } catch {
    const error = new Error('invalid address');
    error.status = 400;
    throw error;
  }
  if (decoded.prefix !== 'mall' || bech32.fromWords(decoded.words).length !== 20) {
    const error = new Error('invalid address');
    error.status = 400;
    throw error;
  }
  if (!timestamp || !pubKey || !signature) {
    const error = new Error('a wallet signature is required to link this address');
    error.status = 401;
    throw error;
  }
  const signedAtMs = Date.parse(timestamp);
  if (!Number.isFinite(signedAtMs) || Math.abs(Date.now() - signedAtMs) > LINK_WALLET_SIGNATURE_MAX_AGE_MS) {
    const error = new Error('signature expired — please try again');
    error.status = 401;
    throw error;
  }
  const { verifyLinkWalletSignature } = require('../mallwallet/security/verifyAdr036');
  if (!verifyLinkWalletSignature({ address, timestamp, pubKeyBase64: pubKey, signatureBase64: signature, addressPrefix: config.chain.prefix })) {
    const error = new Error('invalid signature — unable to verify you control this wallet');
    error.status = 401;
    throw error;
  }
  return { address, timestamp, pubKey, signature };
}
exports.validateWalletLinkProof = validateWalletLinkProof;

exports.requestWalletLinkAuthorization = async (req, res) => {
  try {
    const proof = validateWalletLinkProof(req.body || {});
    const result = await walletLinkAuthorizationService.requestWalletLinkAuthorization({ requester: req.user, proof });
    return res.json({ ok: true, ...result });
  } catch (error) {
    if (!error.expose) logger.error('auth', 'Wallet owner authorization failed', error);
    return res.status(error.status || 500).json({ error: error.code || 'wallet_link_authorization_failed', message: error.message, details: error.details });
  }
};

exports.verifyWalletLinkAuthorization = async (req, res) => {
  try {
    const result = await walletLinkAuthorizationService.verifyWalletLinkAuthorization({
      requester: req.user,
      challengeId: req.body?.challengeId,
      code: req.body?.code,
    });
    return res.json({ ok: true, ...result });
  } catch (error) {
    if (!error.expose) logger.error('auth', 'Wallet owner code verification failed', error);
    return res.status(error.status || 500).json({ error: error.code || 'wallet_link_code_invalid', message: error.message });
  }
};

// Account lockout after repeated failed logins. limiters.auth (rateLimiter.js)
// already throttles by IP, which an attacker defeats by rotating IPs; this
// is keyed by the account identifier itself so it can't be sidestepped that
// way. Backed by Redis. [B8 remediation] Fail CLOSED on Redis errors — if
// we can't verify lockout status, deny the login rather than bypassing the
// lockout check. An infra blip briefly blocking logins is far preferable to
// an attacker getting unlimited guesses during a Redis outage.
const FAILED_LOGIN_LIMIT = 10;
const FAILED_LOGIN_WINDOW_SECONDS = 15 * 60;

async function checkAccountLock(identifier) {
  const redis = getRedis();
  try {
    const key = `failed_login:${identifier}`;
    const count = Number(await redis.get(key) || 0);
    if (count >= FAILED_LOGIN_LIMIT) {
      const ttl = await redis.ttl(key);
      return { locked: true, retryAfterSeconds: ttl > 0 ? ttl : FAILED_LOGIN_WINDOW_SECONDS };
    }
  } catch (err) {
    const logger = require('../utils/logger');
    logger.error('authController', `Lockout check failed (failing closed for ${identifier}): ${err.message || err}`);
    return { locked: true, retryAfterSeconds: FAILED_LOGIN_WINDOW_SECONDS, reason: 'lockout_check_unavailable' };
  } finally {
    redis.quit().catch(() => {});
  }
  return { locked: false };
}

async function recordFailedLogin(identifier) {
  const redis = getRedis();
  try {
    const key = `failed_login:${identifier}`;
    const count = await redis.incr(key);
    if (count === 1) {
      await redis.expire(key, FAILED_LOGIN_WINDOW_SECONDS);
    }
  } catch (_) {
    /* best-effort only */
  } finally {
    redis.quit().catch(() => {});
  }
}

async function clearFailedLogins(identifier) {
  const redis = getRedis();
  try {
    await redis.del(`failed_login:${identifier}`);
  } catch (_) {
    /* best-effort only */
  } finally {
    redis.quit().catch(() => {});
  }
}

/**
 * If this account has real 2FA enabled (see settings.js's /2fa/enable),
 * require and verify a code before completing login. Previously nothing
 * here ever checked UserSettings at all — enabling "2FA" was purely
 * cosmetic and provided zero actual login protection.
 * Returns null if login can proceed, or a response object to send instead.
 * On the "login can proceed" path it returns { mfaUsed } rather than null,
 * because Login Activity has to say whether a second factor was actually
 * presented — "2FA is enabled on the account" is not the same claim, and the
 * panel used to have no way to tell them apart.
 */
async function checkTwoFactor(userId, otp) {
  const settings = await UserSettings.findOne({ userId })
    .select('+security.twoFactorSecret +security.twoFactorBackupCodeHashes');
  if (!settings?.security?.twoFactorEnabled) return { mfaUsed: false };

  if (!otp) return { requires2fa: true };

  if (totp.verifyToken(settings.security.twoFactorSecret, otp)) return { mfaUsed: true };

  const hashes = settings.security.twoFactorBackupCodeHashes || [];
  // Backup codes are lower-case letters+digits, but people retype them in
  // whatever case their keyboard suggests and paste spacing along with them.
  // Try every legitimate comparison form rather than rejecting a code that is
  // right on paper; the upper-case form also keeps codes issued before the
  // lower-case switch working.
  const candidates = totp.backupCodeCandidates(otp);
  for (const hash of hashes) {
    for (const candidate of candidates) {
      if (!(await bcrypt.compare(candidate, hash))) continue;
      // Backup codes are single-use and expire at first use. Consuming the
      // hash with a filtered $pull (rather than save()-ing a spliced array)
      // is what makes that true under concurrency: two sign-ins racing with
      // the same code both match the bcrypt compare, but only one update
      // matches the stored hash, so the loser is rejected as invalid.
      const consumed = await UserSettings.updateOne(
        { _id: settings._id, 'security.twoFactorBackupCodeHashes': hash },
        { $pull: { 'security.twoFactorBackupCodeHashes': hash } }
      );
      if (consumed.modifiedCount === 1) return { mfaUsed: true };
    }
  }

  return { error: 'invalid 2FA code', status: 400 };
}

function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET not configured');
  return secret;
}

async function signToken(user, req, { loginMethod = 'password', recordLogin = false, mfaUsed, deviceKey } = {}) {
  // Task 4.1: Generate JWT with correct payload: {userId, username, exp}
  // exp is set automatically by jsonwebtoken with expiresIn option
  // jti is a per-token id: logout revokes by jti (see routes/auth.js's
  // /logout and middleware/tokenDenylist.js) without needing to invalidate
  // every other token this user holds. It is also the primary key of a
  // session in services/sessionRegistry.js — the same id is what
  // GET /api/sessions matches "this is you" against, because the token value
  // itself is unreachable from the frontend (httpOnly cookie).
  // Platform security policy (2026-11): deployment sets SESSION_TTL_MIN=30 —
  // 30 minutes of use, then the session hard-ends and login enters a 15-minute
  // cooldown (see middleware/sessionCooldown.js). The 30-minute clamp floor in
  // utils/sessionPolicy.js intentionally matches the policy, and is the same
  // function GET /api/sessions reads so the panel cannot claim a different
  // lifetime than the one being signed into the token.
  //
  // `await`: the TTL is read from the account's own Settings > Security >
  // Session Timeout as well, which is a database read. utils/sessionPolicy.js
  // never throws for any reason that read can fail for, so this cannot turn a
  // valid password into a 500.
  const { ttlMinutes, requested, clamped } = await effectiveSessionTtlMinutes(user._id);
  if (clamped) {
    logger.warn('auth', 'SESSION_TTL_MIN clamped to safe bounds', { requested, clamped: ttlMinutes });
  }
  // A rotation (refresh) presented no credential, so it must not claim the
  // account has never used a second factor: `mfaUsed` is left undefined by
  // that caller and the `mfa` claim on the token being replaced answers here.
  // Explicit sign-ins pass a boolean and always win.
  const effectiveMfa = mfaUsed !== undefined ? Boolean(mfaUsed) : Boolean(req?.tokenPayload?.mfa);
  const jti = crypto.randomUUID();
  const token = jwt.sign(
    {
      userId: String(user._id),
      username: user.username || user.email,
      jti,
      ...(effectiveMfa ? { mfa: true } : {}),
    },
    getJwtSecret(),
    { expiresIn: `${ttlMinutes}m` }
  );
  const expiresAt = Math.floor(Date.now() / 1000) + ttlMinutes * 60;
  // Record this token's exp as the user's CURRENT session (fail-open,
  // best-effort — see middleware/sessionCooldown.js). Every issue path
  // (register, login, refresh rotation, googleCallback) goes through here,
  // which is what lets requireAuth ignore expired tokens from stale tabs
  // whose exp predates the newest stamp instead of re-locking the account.
  stampCurrentSession(String(user._id), expiresAt).catch(() => {});
  // Same fail-open contract, from the same reason: this is the ONLY place a
  // Session row is created, so routing every issuance through here is what
  // makes the Active Sessions list complete. recordIssuedSession never
  // rejects — see services/sessionRegistry.js.
  recordIssuedSession({
    userId: String(user._id),
    jti,
    token,
    expiresAt: new Date(expiresAt * 1000),
    req,
    loginMethod,
    recordLogin,
    mfaUsed: effectiveMfa,
    // Digest of the browser's device cookie (middleware/deviceIdentity), so
    // this token groups with the same browser's previous ones instead of
    // appearing as another device in Active Sessions.
    deviceKey: deviceKey || req?.deviceKey || null,
  });
  return { token, sessionTtlMin: ttlMinutes, expiresAt, jti };
}

// The JWT itself now lives ONLY in an httpOnly cookie — never in a JSON
// response body, and never in localStorage/JS-reachable storage on the
// frontend (see mallchain-os-v14/src/services/auth.ts). A script running
// via XSS can still make authenticated requests (the browser attaches the
// cookie automatically either way), but it can no longer read the token
// itself or make it usable somewhere the attacker actually controls, which
// closes the "steal it once, replay it from your own server" persistence
// XSS otherwise buys — CSRF protection (see requireAuth.js) is what closes
// the cookie's own new risk (a request auto-authenticating from anywhere).
const AUTH_COOKIE_NAME = 'auth_token';

function authCookieOptions(maxAgeMs) {
  // Cross-site cookies (frontend on mallchain.network, API on tunnel URL) require
  // sameSite: 'none' and secure: true. The secure flag requires HTTPS, which both
  // the production frontend and Quick Tunnel provide.
  const isCrossSite = process.env.NODE_ENV === 'production' || process.env.FORCE_CROSS_SITE_COOKIES === 'true';
  return {
    httpOnly: true,
    secure: isCrossSite,
    sameSite: isCrossSite ? 'none' : 'lax',
    path: '/',
    ...(maxAgeMs !== undefined ? { maxAge: maxAgeMs } : {}),
    ...(process.env.COOKIE_DOMAIN ? { domain: process.env.COOKIE_DOMAIN } : {}),
  };
}

function setAuthCookie(res, token, sessionTtlMin) {
  res.cookie(AUTH_COOKIE_NAME, token, authCookieOptions(sessionTtlMin * 60 * 1000));
}

function clearAuthCookie(res) {
  res.clearCookie(AUTH_COOKIE_NAME, authCookieOptions());
}

function toPublicUser(user) {
  // Decrypt PII fields before exposing them. After B3, email/phone/
  // walletAddress are AES-256-GCM encrypted at rest — the raw document
  // fields hold ciphertext, not the values the frontend expects.
  const email = user.email ? decryptField(user.email) : null;
  const phone = user.phone ? decryptField(user.phone) : null;
  const walletAddress = user.walletAddress ? decryptField(user.walletAddress) : null;
  return {
    _id: user._id,
    id: user._id,
    email,
    name: user.name || null,
    username: user.username || null,
    phone,
    walletAddress,
    // Server-side wallet-age clock (see services/walletAgeService.js). The
    // wallet panel reads its "Wallet age" from this instead of from the
    // local store's `wallet.createdAt`, which only ever existed for wallets
    // created in this browser and reported "Unknown" for every linked one.
    walletLinkedAt: user.walletLinkedAt || null,
    avatarUrl: user.avatarUrl || null,
    bio: user.bio || null,
    role: user.role || 'user',
    creator_level: String(user.creator_level ?? 0),
    mlpts_balance: Number(user.mlpts_balance || 0),
    mallcoin_balance: Number(user.mallcoin_balance || 0),
    streak_count: Number(user.streak_count || 0),
    tasks_completed: Number(user.tasks_completed || 0),
    rank_points: Number(user.rank_points || 0),
    fraud_strikes: Number(user.fraud_strikes || 0),
    fraud_status: user.fraud_status || 'clear',
    banned: Boolean(user.banned),
    kycLevel: Number(user.kycLevel || 1),
    // Sent to admin clients so AdminApp can land category admins directly
    // in their category window. null/undefined for superadmins and
    // regular users.
    adminCategory: user.adminCategory || null,
    created_at: user.createdAt || new Date().toISOString(),
    updated_at: user.updatedAt || user.createdAt || new Date().toISOString(),
  };
}

function normalizeUsername(username) {
  return String(username || '').trim().toLowerCase();
}

// The Joi schema (middleware/inputValidation.js) declares .email().lowercase().trim()
// on register/login, but writes the normalized value to req.validatedBody —
// which these handlers never read (they read req.body directly). That left
// email lookups case-sensitive: "Foo@x.com" and "foo@x.com" could register as
// two separate accounts, and a user could get locked out of their own account
// by typing their email with different casing than they registered with.
function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

// Misspelled free-mail domains we saw real signups land in (2026-12-01:
// fabianmartin395@gmaip.com — a parked domain whose MX is a parking server,
// so every verification email disappeared). Registration only: an account
// that already exists on one of these domains must still be able to log in.
const EMAIL_DOMAIN_TYPOS = {
  'gmaip.com': 'gmail.com',
  'gmial.com': 'gmail.com',
  'gmai.com': 'gmail.com',
  'gmal.com': 'gmail.com',
  'gmil.com': 'gmail.com',
  'gmaiil.com': 'gmail.com',
  'gmail.con': 'gmail.com',
  'gmail.comm': 'gmail.com',
  'gmail.comn': 'gmail.com',
  'gmail.cim': 'gmail.com',
  'gmailco.com': 'gmail.com',
  'hotmial.com': 'hotmail.com',
  'hotmai.com': 'hotmail.com',
  'hotmal.com': 'hotmail.com',
  'homail.com': 'hotmail.com',
  'hotmail.con': 'hotmail.com',
  'yaho.com': 'yahoo.com',
  'yahooo.com': 'yahoo.com',
  'yhoo.com': 'yahoo.com',
  'yahool.com': 'yahoo.com',
  'yahoo.con': 'yahoo.com',
  'outlok.com': 'outlook.com',
  'outloo.com': 'outlook.com',
  'outllok.com': 'outlook.com',
  'outook.com': 'outlook.com',
  'outlook.con': 'outlook.com',
  'iclould.com': 'icloud.com',
  'icoud.com': 'icloud.com',
  'icloud.con': 'icloud.com',
  'protnmail.com': 'protonmail.com',
  'protonmai.com': 'protonmail.com',
  'protonmail.con': 'protonmail.com',
};

function emailTypoSuggestion(email) {
  const at = email.lastIndexOf('@');
  if (at < 0) return null;
  const corrected = EMAIL_DOMAIN_TYPOS[email.slice(at + 1)];
  return corrected ? `${email.slice(0, at + 1)}${corrected}` : null;
}

/**
 * Issue and send the signup verification code from the server.
 *
 * The routed signup wizard used to end at "check your email" without asking
 * the backend for a code (emailverifications stayed empty for every signup),
 * so delivery depended on which client build a person happened to install.
 * Doing it here makes the email independent of the client. Best effort by
 * design: a Brevo hiccup must not stop an account from being created — the
 * user can resend from Settings, and the route reports real delivery status.
 */
async function sendSignupVerification(userId, email, req) {
  try {
    const EmailVerification = require('../models/emailVerification');
    const { sendEmail } = require('../services/brevoService');
    const code = String(crypto.randomInt(100000, 1000000));
    const html = `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto;">
        <h2 style="color: #06b6d4;">Verify Your Email</h2>
        <p>Confirm this address to finish setting up your Mallchain account.</p>
        <p>Your verification code:</p>
        <div style="background: #f0f9ff; border: 1px solid #06b6d4; border-radius: 8px; padding: 16px; text-align: center; margin: 20px 0;">
          <code style="font-size: 22px; letter-spacing: 4px; color: #0e7490;">${code}</code>
        </div>
        <p style="color: #666; font-size: 13px;">This code expires in 24 hours and works only once. If you didn't request it, you can safely ignore this email.</p>
      </div>
    `;
    const result = await sendEmail(email, 'Verify your email for Mallchain', html);
    if (!result.success) {
      logger.warn('auth', 'signup verification email not delivered', {
        userId: String(userId),
        reason: result.error || 'unknown',
      });
      return false;
    }
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await EmailVerification.create({
      userId,
      purpose: 'signup',
      currentEmail: email,
      newEmail: email,
      newCodeHash: crypto.createHash('sha256').update(code).digest('hex'),
      codeExpiry: expiresAt,
      status: 'pending',
      expiresAt,
      ipAddress: req.ip || 'unknown',
      userAgent: req.headers['user-agent'] || 'unknown',
    });
    logger.info('auth', 'signup verification code sent', { userId: String(userId) });
    return true;
  } catch (error) {
    logger.warn('auth', 'signup verification issue failed', {
      userId: String(userId),
      error: error.message,
    });
    return false;
  }
}

function makeSyntheticEmail(username) {
  return `${username}@mines.mallchain.local`;
}

/**
 * Signup records WHO introduced this account, and nothing more.
 *
 * It used to also mint the new user's own referral code and pay the referrer on
 * the spot. The code moved to wallet linkage — see {@link activateReferralCode}
 * — because the product rule (owner, 2026-11-09) is that a code is earned by
 * connecting a wallet. The referrer's payout moved further still, to the
 * referred account's KYC approval (services/referralRewards.js), because the
 * owner's rule (2026-12-02) is that a commission is only worth paying once the
 * referred account has actually been verified — an unverified signup should
 * never mint a reward.
 *
 * The code that is entered here is still looked up in the database rather than
 * trusted, for the reason that created this function in the first place: the
 * old display-only fallback in routes/referrals.js showed a plausible
 * `MALL-…` string that was never stored, so people referring with it credited
 * nobody and were told nothing.
 */
async function recordReferralAttribution(user, referralCodeInput) {
  let referrer = null;
  if (referralCodeInput) {
    referrer = await User.findOne({ referralCode: String(referralCodeInput).trim().toUpperCase() });
  }
  user.referredBy = referrer ? referrer._id : undefined;
  await user.save();
}

/**
 * A connected wallet is what makes an account able to earn and claim, so that
 * is the moment it gets a code of its own. Callers must save the user
 * afterwards — the code is set here, not written, so the address and the code
 * land in one document write rather than two that can disagree.
 *
 * Returns `newlyAssigned: false` (and the existing code) for an account that
 * already has one, which is what keeps a re-link — a new device, a rotated
 * wallet — from minting a second code. Paying the referrer is a separate,
 * later event: services/referralRewards.js does that once KYC is approved.
 *
 * The code is the WHOLE id, not a slice: referralCode carries a unique index
 * (models/user.js:100). An 8-hex-character tail is 32 bits, so once 100,000
 * codes exist a new account has roughly a 1-in-43,000 chance of hitting one
 * that is already taken — noticeable at scale, not a rounding error. A collision
 * on this path used to be harmless (a signup 500s, nobody loses anything); it
 * now lands inside wallet linkage, so E11000 on the code would fail a wallet
 * link the person proved with their own signature. The full id is unique by
 * construction, which is the only guarantee worth having here.
 */
function activateReferralCode(user) {
  if (user.referralCode) return { code: user.referralCode, newlyAssigned: false };
  user.referralCode = `MALL-${user._id.toString()}`.toUpperCase();
  return { code: user.referralCode, newlyAssigned: true };
}

exports.register = async (req, res) => {
  const { password, referralCode } = req.body;
  const email = normalizeEmail(req.body.email);
  if (!email || !password) return res.status(400).json({ error: 'email and password required' });
  const suggestion = emailTypoSuggestion(email);
  if (suggestion) {
    return res.status(400).json({
      error: `That email domain looks like a typo — did you mean ${suggestion}?`,
      details: { code: 'email_domain_typo', suggestion },
    });
  }
  const existing = await User.findOne({ email_blind: blindIndex(email) });
  if (existing) return res.status(400).json({ error: 'email exists' });
  const hash = await bcrypt.hash(password, 10);

  // Optional phone, normalized to E.164 by the register schema (re-normalize
  // here because this handler reads req.body). Without storing it the
  // SMS/WhatsApp channels in notificationDispatcher have no destination for
  // any account, ever — the schema field and the value were both being
  // dropped on this line.
  const phone = normalizePhone(req.body.phone);

  const u = await User.create({ email, password: hash, ...(phone ? { phone } : {}) });
  await recordReferralAttribution(u, referralCode);

  // Registration itself emails the code, so clients that never call
  // /api/email-management/send-signup-code (every build before 2026-12-01)
  // still deliver. Failures are logged, never raised.
  await sendSignupVerification(u._id, email, req);

  // Signing up is not signing in: the session row is recorded (so the Active
  // Sessions panel shows this device) but no Login Activity row is, because
  // the user did not authenticate against a credential.
  const { token, sessionTtlMin, expiresAt } = await signToken(u, req);
  setAuthCookie(res, token, sessionTtlMin);
  activityEvents.emitAccountCreated(u._id.toString(), {}).catch(() => {});
  res.json({ expiresAt, user: toPublicUser(u) });
};

exports.login = async (req, res) => {
  const { password, otp } = req.body;
  const email = normalizeEmail(req.body.email);
  if (!email || !password) return res.status(400).json({ error: 'email and password required' });

  const lock = await checkAccountLock(email);
  if (lock.locked) {
    if (lock.reason === 'lockout_check_unavailable') {
      return res.status(503).json({ error: 'service temporarily unavailable, please retry in a moment', retryAfterSeconds: lock.retryAfterSeconds });
    }
    return res.status(423).json({ error: 'account temporarily locked after repeated failed logins', retryAfterSeconds: lock.retryAfterSeconds });
  }

  const blindEmailIndex = blindIndex(email);
  const u = await User.findOne({ email_blind: blindEmailIndex }).select('+password');
  if (!u) {
    await recordFailedLogin(email);
    return res.status(400).json({ error: 'invalid credentials' });
  }

  // Session-expiry cooldown (middleware/sessionCooldown.js). ORDERING: the
  // key is userId-based because email is encrypted at rest — the only way
  // to resolve an identifier pre-auth is this email_blind lookup, so the
  // cooldown is checked AFTER the user is found but BEFORE password
  // verification. Unknown emails therefore never surface cooldown state
  // (they get the same plain 'invalid credentials' as any wrong account),
  // which is the desired information leak posture.
  const cooldown = await checkLoginCooldown(String(u._id));
  if (cooldown.locked) {
    if (cooldown.reason === 'lockout_check_unavailable') {
      return res.status(503).json({ error: 'service temporarily unavailable, please retry in a moment', retryAfterSeconds: cooldown.retryAfterSeconds });
    }
    return res.status(423).json({ error: 'login_cooldown', retryAfterSeconds: cooldown.retryAfterSeconds });
  }

  if (!u.password) return res.status(400).json({ error: 'use OAuth login' });

  const ok = await bcrypt.compare(password, u.password);
  if (!ok) {
    await recordFailedLogin(email);
    // Attributable to an account only once the account is found — an attempt
    // against an unknown email has no userId to file it under, and is already
    // answered with the same generic message for that reason.
    recordFailedLoginAttempt({ userId: u._id, req, failureReason: 'invalid_credentials' });
    return res.status(400).json({ error: 'invalid credentials' });
  }

  const twoFactorResult = await checkTwoFactor(u._id, otp);
  if (twoFactorResult?.requires2fa) return res.json({ requires2fa: true });
  if (twoFactorResult?.error) {
    recordFailedLoginAttempt({ userId: u._id, req, failureReason: 'mfa_failed' });
    return res.status(twoFactorResult.status).json({ error: twoFactorResult.error });
  }

  await clearFailedLogins(email);

  u.lastLoginAt = new Date();
  await u.save();

  const { token, sessionTtlMin, expiresAt } = await signToken(u, req, { recordLogin: true, mfaUsed: twoFactorResult.mfaUsed });
  setAuthCookie(res, token, sessionTtlMin);
  // signToken(recordLogin) already wrote the device Session (Active Sessions)
  // and LoginActivity (Login Activity) rows. A per-login notification on top of
  // that spammed users with a "new sign-in" email on every routine login, so the
  // record is the signal — no notification is emitted here.
  res.json({ expiresAt, user: toPublicUser(u) });
};

exports.registerUsername = async (req, res) => {
  const username = normalizeUsername(req.body?.username);
  const password = req.body?.password;

  if (!username || !password) {
    return res.status(400).json({ error: 'username and password required' });
  }
  if (!/^[a-z0-9_]{3,32}$/.test(username)) {
    return res.status(400).json({ error: 'username must be 3-32 chars using letters, numbers, or underscores' });
  }

  const existingUsername = await User.findOne({ username });
  if (existingUsername) return res.status(400).json({ error: 'username exists' });

  const syntheticEmail = makeSyntheticEmail(username);
  const existingEmail = await User.findOne({ email_blind: blindIndex(syntheticEmail) });
  if (existingEmail) return res.status(400).json({ error: 'username exists' });

  const hash = await bcrypt.hash(password, 10);
  const phone = normalizePhone(req.body?.phone);
  const u = await User.create({ username, email: syntheticEmail, password: hash, ...(phone ? { phone } : {}) });
  await recordReferralAttribution(u, req.body?.referralCode);

  const { token, sessionTtlMin, expiresAt } = await signToken(u, req);
  setAuthCookie(res, token, sessionTtlMin);
  res.json({ expiresAt, user: toPublicUser(u) });
};

exports.loginUsername = async (req, res) => {
  const username = normalizeUsername(req.body?.username);
  const password = req.body?.password;

  if (!username || !password) {
    return res.status(400).json({ error: 'username and password required' });
  }

  const lock = await checkAccountLock(username);
  if (lock.locked) {
    return res.status(423).json({ error: 'account temporarily locked after repeated failed logins', retryAfterSeconds: lock.retryAfterSeconds });
  }

  // `+password` is required, not optional: models/user.js declares the path
  // `select: false`, so a plain findOne hands back a document with no password
  // on it, and the `!u.password` guard below reads that as an OAuth-only
  // account. Every username+password sign-in answered "use OAuth login".
  const u = await User.findOne({ username }).select('+password');
  if (!u) { await recordFailedLogin(username); return res.status(400).json({ error: 'invalid credentials' }); }
  // Same post-lookup / pre-credential cooldown gate as login() above
  // (username signups are keyed to the same userId-based cooldown key).
  const cooldown = await checkLoginCooldown(String(u._id));
  if (cooldown.locked) {
    if (cooldown.reason === 'lockout_check_unavailable') {
      return res.status(503).json({ error: 'service temporarily unavailable, please retry in a moment', retryAfterSeconds: cooldown.retryAfterSeconds });
    }
    return res.status(423).json({ error: 'login_cooldown', retryAfterSeconds: cooldown.retryAfterSeconds });
  }
  if (!u.password) return res.status(400).json({ error: 'use OAuth login' });
  const ok = await bcrypt.compare(password, u.password);
  if (!ok) {
    await recordFailedLogin(username);
    recordFailedLoginAttempt({ userId: u._id, req, failureReason: 'invalid_credentials' });
    return res.status(400).json({ error: 'invalid credentials' });
  }

  const twoFactorResult = await checkTwoFactor(u._id, req.body?.otp);
  if (twoFactorResult?.requires2fa) return res.json({ requires2fa: true });
  if (twoFactorResult?.error) {
    recordFailedLoginAttempt({ userId: u._id, req, failureReason: 'mfa_failed' });
    return res.status(twoFactorResult.status).json({ error: twoFactorResult.error });
  }

  await clearFailedLogins(username);
  u.lastLoginAt = new Date();
  await u.save();

  const { token, sessionTtlMin, expiresAt } = await signToken(u, req, { recordLogin: true, mfaUsed: twoFactorResult.mfaUsed });
  setAuthCookie(res, token, sessionTtlMin);
  res.json({ expiresAt, user: toPublicUser(u) });
};

exports.me = async (req, res) => {
  // Prefers the Authorization header (still accepted for now — e.g. any
  // remaining direct API callers) but falls back to the httpOnly cookie,
  // which is the ONLY thing the web frontend sends since it no longer
  // holds the raw token in JS-reachable storage at all.
  const auth = req.headers.authorization
  const token = auth ? auth.split(' ')[1] : req.cookies?.[AUTH_COOKIE_NAME]
  if (!token) return res.status(401).json({ error: 'missing token' })
  try {
    const decoded = jwt.verify(token, getJwtSecret())
    // Check the token denylist — without this, logout and "sign out everywhere"
    // only clear the cookie, while the JWT itself stays valid until expiry.
    if (await isRevoked(decoded)) return res.status(401).json({ error: 'token revoked' })
    // Task 4.1: Handle both old (id) and new (userId) token formats for compatibility
    const userId = decoded.userId || decoded.id;
    const user = await User.findById(userId).select('-password')
    if (!user) return res.status(401).json({ error: 'user not found' })

    const publicUser = toPublicUser(user);
    // walletAddress is encrypted at rest — decrypt before the badge check
    // (getUserBadgeInfo queries the chain with the plaintext address).
    const plainWallet = user.walletAddress ? decryptField(user.walletAddress) : null;
    if (plainWallet) {
      const { getUserBadgeInfo } = require('../services/badgeService');
      const badge = await getUserBadgeInfo(plainWallet).catch(() => ({ exists: false }));
      publicUser.hasBadge = Boolean(badge.exists);
    } else {
      publicUser.hasBadge = false;
    }

    // decoded.exp lets the frontend refresh its non-secret `authedUntil` UI
    // marker (authService.setSession()) from a value the server actually
    // just verified, rather than only ever setting it once at login and
    // trusting it silently thereafter.
    return res.json({ user: publicUser, expiresAt: decoded.exp })
  } catch (e) {
    // Natural TTL expiry gets the same session_expired treatment (and
    // cooldown arming) as requireAuth.js — /me is what the frontend calls on
    // hydration, so an expired cookie must surface the policy, not a generic
    // 'invalid token'.
    if (e && e.name === 'TokenExpiredError' && await handleExpiredToken(req, res, token)) return;
    return res.status(401).json({ error: 'invalid token', code: 'invalid_token' })
  }
};

/**
 * POST /api/auth/link-wallet — associate this login with an on-chain
 * address. The only place a userId<->address link is created; badges (and
 * anything else keyed by address) can't otherwise be tied back to a login.
 * Idempotent: re-linking the same address is a no-op; linking a different
 * one overwrites (no verification of address ownership is done here, same
 * trust model as wallet connection elsewhere in this app — see
 * walletConnectionController.js's "derive locally, never send private keys"
 * comment. This only affects which address gets streak-earned badges;
 * it does not grant any spending/signing authority over that address).
 */
exports.linkWallet = async (req, res) => {
  // Auth (bearer or cookie), CSRF, denylist and banned-user checks all
  // already ran in the shared `auth` middleware (routes/auth.js) — it
  // populates req.user, which is all this handler needs.
  const userId = req.user._id;

  const { address, timestamp, pubKey, signature } = req.body || {};
  const { bech32 } = require('bech32');
  let decoded;
  try {
    decoded = bech32.decode(String(address || ''));
  } catch {
    return res.status(400).json({ error: 'invalid address' });
  }
  if (decoded.prefix !== 'mall' || bech32.fromWords(decoded.words).length !== 20) {
    return res.status(400).json({ error: 'invalid address' });
  }

  // Proves the caller actually holds the private key for `address` before
  // linking it — a well-formed address alone used to be enough, letting
  // anyone link a stranger's address to their own account (surfacing that
  // address's badge/KYC status via /me, and letting the linked-address
  // ownership check on socket wallet subscriptions be satisfied to watch
  // someone else's balance updates in real time).
  if (!timestamp || !pubKey || !signature) {
    return res.status(401).json({ error: 'a wallet signature is required to link this address' });
  }
  const signedAtMs = Date.parse(timestamp);
  if (!Number.isFinite(signedAtMs) || Math.abs(Date.now() - signedAtMs) > LINK_WALLET_SIGNATURE_MAX_AGE_MS) {
    return res.status(401).json({ error: 'signature expired — please try again' });
  }
  const sigKey = `adr036_consumed:link:${Buffer.from(String(signature || '').slice(0, 128)).toString('base64')}`;
  if (process.env.TEST_MODE !== 'true') {
    let rds;
    try {
      const getRedis = require('../mallwallet/queue/redis');
      rds = getRedis();
      const already = await rds.set(sigKey, '1', 'EX', ADR036_CONSUMED_TTL_SECONDS, 'NX');
      if (already === null) {
        return res.status(401).json({ error: 'signature already used — please sign a fresh message' });
      }
    } catch (_) {
      /* Redis unavailable — allow through; replay window + sequence replay on chain is still protection enough */
    } finally {
      if (rds) rds.quit().catch(() => {});
    }
  }
  // Lazy require: verifyAdr036.js pulls in @cosmjs/amino -> @cosmjs/crypto,
  // whose argon2 support is an ESM-only transitive dependency Jest's
  // default CJS resolution can't parse. Requiring it only when this handler
  // actually runs (instead of at module scope) means tests that exercise
  // other authController handlers don't have to load or mock it at all.
  const { verifyLinkWalletSignature } = require('../mallwallet/security/verifyAdr036');
  const ownsAddress = verifyLinkWalletSignature({
    address,
    timestamp,
    pubKeyBase64: pubKey,
    signatureBase64: signature,
    addressPrefix: config.chain.prefix,
  });
  if (!ownsAddress) {
    return res.status(401).json({ error: 'invalid signature — unable to verify you control this wallet' });
  }

  const owner = await User.findOne({ walletAddress_blind: blindIndex(address) }).select('_id kycLevel').lean();
  if (owner && String(owner._id) !== String(userId)) {
    try {
      await walletLinkAuthorizationService.consumeWalletLinkAuthorization({
        requester: req.user,
        proof: { address, timestamp, pubKey, signature },
        challengeId: req.body?.challengeId,
        approvalToken: req.body?.approvalToken,
      });
    } catch (error) {
      return res.status(error.status || 500).json({
        error: error.code || 'wallet_link_authorization_failed',
        message: error.message,
        details: error.details,
      });
    }
  }

  // find→set→save (not findByIdAndUpdate) so the pre-save hook fires —
  // it computes walletAddress_blind and encrypts the address at rest.
  const user = await User.findById(userId).select('-password');
  if (!user) return res.status(401).json({ error: 'user not found' });

  // Wallet-age clock for the withdrawal rule (services/walletAgeService.js).
  // Stamped only when this is a *different* address than the one on file:
  // re-attaching the wallet the cipher wall disconnected must not restart a
  // 29-day wait the person already served, while swapping to a new address
  // genuinely is a new wallet and starts a fresh clock.
  const previousAddress = user.walletAddress ? decryptField(user.walletAddress) : null;
  user.walletAddress = address;
  if (previousAddress !== address) user.walletLinkedAt = new Date();
  // This is the moment the account can earn and claim, so it is the moment it
  // earns a referral code (see activateReferralCode). Set before the save so
  // the address and the code go to disk in one write. The REFERRER is not paid
  // here: services/referralRewards.js pays them once this account passes KYC,
  // not merely when it connects a wallet.
  const referral = activateReferralCode(user);
  await user.save();
  // req.user is served from the 120s Redis auth cache, and the superadmin
  // presence mirror keeps refreshing that entry's TTL, so a stale cached copy
  // would outlive the link indefinitely — routes that read the linked wallet
  // straight off req.user (e.g. POST /api/receive/code's account fallback)
  // would never see it.
  const { invalidateCachedUser } = require('../middleware/authCache');
  await invalidateCachedUser(String(userId));

  // The linked address is where every future money notification is keyed to, so
  // the holder is emailed about it rather than only seeing it in-app.
  // eventId is the link itself (address, not a timestamp) so a double submit or
  // a retry of this request cannot email twice. Fire-and-forget: a notification
  // outage must not fail a successful link.
  activityEvents.emitWalletLinked(String(userId), {
    network_name: 'Mallchain',
    wallet_address_short: activityEvents.displayAddress(address),
    eventId: `wallet.linked:${userId}:${address}`,
    referenceId: address,
  }).catch(() => {});

  // `referralActivated` is the difference between "here is your code again" and
  // "you just earned one" — the frontend celebrates only the latter, so it must
  // not infer it from the code being present (a re-link returns the same code).
  return res.json({ ok: true, walletAddress: address, referralCode: referral.code, referralActivated: referral.newlyAssigned });
};

exports.googleCallback = async (req, res) => {
  // passport attaches profile in req.user
  const profile = req.user;
  const email = normalizeEmail((profile.emails && profile.emails[0] && profile.emails[0].value) || `${profile.id}@google`);
  let user = await User.findOne({ googleId: profile.id });
  // 'returning' decides whether this lands in Login Activity: first Google
  // use creates the account, which is a signup, not a sign-in.
  const returning = Boolean(user);
  if (!user) {
    // New Google signup — the cooldown policy never applies to fresh
    // accounts (same as register/registerUsername).
    user = await User.create({ email, googleId: profile.id });
    // Recovered from the signed oauth-state cookie by requireOAuthState in
    // routes/auth.js, which proved it belongs to this same browser attempt.
    // Never req.query.state: that value is attacker-supplied until the nonce
    // check passes, and trusting it turned Google login into a login-CSF
    // vector that could pin someone else's referral code onto a new account.
    const referralCode = typeof req.oauthReferralCode === 'string' ? req.oauthReferralCode : undefined;
    await recordReferralAttribution(user, referralCode);
  } else {
    // Returning Google login — same cooldown gate as login()/loginUsername().
    // No credential to withhold here, so on lock we bounce back to the auth
    // page with the remaining seconds in the hash query; AuthPage reads
    // `cooldown=` and shows the countdown card.
    const cooldown = await checkLoginCooldown(String(user._id));
    if (cooldown.locked) {
      const frontend = process.env.FRONTEND_URL || 'http://localhost:5173';
      const seconds = cooldown.retryAfterSeconds || cooldownMinutes() * 60;
      return res.redirect(`${frontend}/#/auth?mode=login&cooldown=${seconds}`);
    }
  }
  const { token, sessionTtlMin } = await signToken(user, req, {
    loginMethod: 'google',
    recordLogin: returning,
  });
  setAuthCookie(res, token, sessionTtlMin);
  // Redirect with no token in the URL — it lives only in the cookie just
  // set above now. `?authed=1` is a non-secret signal so the frontend
  // knows to immediately hydrate session state (GET /api/auth/me) rather
  // than needing a token value to detect "did OAuth just complete".
  const frontend = process.env.FRONTEND_URL || 'http://localhost:5173';
  return res.redirect(`${frontend}/?authed=1`);
};

// POST /api/auth/logout — revokes just this token (by jti) and clears the
// cookie. Without the revoke, "logging out" only ever cleared the token
// client-side; the JWT itself stayed valid server-side until it naturally
// expired (SESSION_TTL_MIN).
// The Session row is closed in the same breath: sign-out that left the row
// active would keep listing this device under Active Sessions after the user
// had, in fact, signed out.
exports.logout = async (req, res) => {
  const payload = req.tokenPayload;
  if (payload?.jti && payload?.exp) {
    const ttlSeconds = payload.exp - Math.floor(Date.now() / 1000);
    await revokeToken(payload.jti, ttlSeconds);
  }
  if (payload?.jti) await endSessionByJti(payload.jti);
  clearAuthCookie(res);
  return res.json({ ok: true });
};

// POST /api/auth/refresh — issues a fresh session cookie (new JWT, new
// exp, new jti) for an already-authenticated caller. Retained for explicit,
// user-initiated use only: the frontend's silent auto-refresh loop was
// removed for the 30-min-session/15-min-cooldown security policy, so the
// session now hard-ends at SESSION_TTL_MIN unless this is called on purpose.
// signToken() re-stamps session:current:{userId} with the new exp (that is
// what keeps stale tabs' expired tokens from re-arming the cooldown).
// req.user/req.tokenPayload come from the shared auth middleware, so this
// gets the same cookie/CSRF/denylist/banned-user handling as every other
// protected route for free. The old jti is revoked immediately (not left
// to expire naturally) so a leaked pre-rotation token can't be replayed
// once a fresher one exists — same reasoning as logout(), just triggered
// by rotation instead of an explicit sign-out.
exports.refresh = async (req, res) => {
  const oldPayload = req.tokenPayload;
  // loginMethod 'refresh' rather than 'password': the user did not present a
  // credential again, so this belongs in Active Sessions but not in Login
  // Activity.
  const { token, sessionTtlMin, expiresAt } = await signToken(req.user, req, { loginMethod: 'refresh' });
  setAuthCookie(res, token, sessionTtlMin);

  if (oldPayload?.jti && oldPayload?.exp) {
    const ttlSeconds = oldPayload.exp - Math.floor(Date.now() / 1000);
    if (ttlSeconds > 0) await revokeToken(oldPayload.jti, ttlSeconds);
    await endSessionByJti(oldPayload.jti);
  }

  return res.json({ expiresAt });
};

// POST /api/auth/logout-everywhere — revokes every token issued to this
// user up to now. Backs the "Sign Out Everywhere" button, which previously
// only cleared the calling device's own local token despite its name —
// any other device holding a token for this account stayed fully logged in.
exports.logoutEverywhere = async (req, res) => {
  await revokeAllUserTokens(String(req.user._id));
  // revokeAllUserTokens rejects every token issued before this moment; the
  // rows are closed to match, otherwise Active Sessions would go on listing
  // devices that are already signed out.
  await endAllSessions(req.user._id);
  clearAuthCookie(res);
  return res.json({ ok: true });
};

// Password reset (forgot password). Deliberately reuses the EmailVerification
// collection with purpose 'reset': the code is a single-use, hashed-at-rest,
// TTL'd challenge exactly like the signup/backup ones, so there is no second
// secret store to keep honest. Two differences from those flows, both
// deliberate:
//   - TTL is 15 minutes, not 24 hours. A reset code is enough to take over an
//     account, so the window is the shortest in the system.
//   - The response is ALWAYS the same generic message, whether or not the
//     address has an account and whether or not the email actually left. That
//     stops this endpoint from being an account-existence oracle.
const RESET_CODE_TTL_MS = 15 * 60 * 1000;
const RESET_MAX_ATTEMPTS = 5;
const RESET_RESEND_WINDOW_MS = 60 * 1000;
const RESET_GENERIC_MESSAGE = 'If an account exists for that address, a reset code is on its way.';

function hashResetCode(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

function resetCodesMatch(candidate, storedHash) {
  if (!storedHash || typeof candidate !== 'string') return false;
  const a = Buffer.from(hashResetCode(candidate), 'hex');
  let b;
  try {
    b = Buffer.from(String(storedHash), 'hex');
  } catch (_) {
    return false;
  }
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function generateResetCode() {
  // crypto.randomInt, not Math.random: this six-digit value is the only thing
  // between an attacker and an account takeover.
  return String(crypto.randomInt(100000, 1000000));
}

async function deliverResetCode(email, code) {
  const html = `
    <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto;">
      <h2 style="color: #06b6d4;">Reset Your Mallchain Password</h2>
      <p>Someone asked to reset the password on your Mallchain account. Enter this code to choose a new one:</p>
      <div style="background: #f0f9ff; border: 1px solid #06b6d4; border-radius: 8px; padding: 16px; text-align: center; margin: 20px 0;">
        <code style="font-size: 22px; letter-spacing: 4px; color: #0e7490;">${code}</code>
      </div>
      <p style="color: #666; font-size: 13px;">This code expires in 15 minutes and works only once. If you didn't ask for a reset, you can ignore this email — your password stays as it is.</p>
    </div>
  `;
  const result = await brevoService.sendEmail(email, 'Reset your Mallchain password', html);
  return !!(result && result.success);
}

/**
 * POST /api/auth/forgot-password
 * Issues a single-use reset code to the account's verified address. Answers
 * with the same generic message for known and unknown addresses alike, and
 * whether or not delivery succeeded, so it cannot be used to probe which
 * emails are registered.
 */
exports.forgotPassword = async (req, res) => {
  const body = req.validatedBody || req.body || {};
  const email = normalizeEmail(body.email);
  const generic = { success: true, message: RESET_GENERIC_MESSAGE };
  try {
    if (!email) return res.json(generic);

    const user = await User.findOne({ email_blind: blindIndex(email) }).select('_id email').lean();
    if (!user) return res.json(generic);

    const recipient = User.decryptUserPii(user).email;
    if (!recipient) return res.json(generic);

    // One resend per minute: a double-clicked "Send code" must not deliver a
    // second email whose code silently invalidates the one already in the
    // user's inbox.
    const recent = await EmailVerification.findOne({
      userId: user._id,
      purpose: 'reset',
      status: 'pending',
      createdAt: { $gte: new Date(Date.now() - RESET_RESEND_WINDOW_MS) },
    }).lean();
    if (recent) return res.json(generic);

    const code = generateResetCode();
    await EmailVerification.updateMany(
      { userId: user._id, purpose: 'reset', status: 'pending' },
      { $set: { status: 'expired' } }
    );

    const delivered = await deliverResetCode(recipient, code);
    if (!delivered) {
      // Log without the address: whether a given account exists is exactly
      // what this endpoint is built not to reveal.
      logger.warn('auth', 'password reset code was not delivered', { userId: String(user._id) });
      return res.json(generic);
    }

    await EmailVerification.create({
      userId: user._id,
      purpose: 'reset',
      currentEmail: recipient,
      newEmail: recipient,
      newCodeHash: hashResetCode(code),
      codeExpiry: new Date(Date.now() + RESET_CODE_TTL_MS),
      status: 'pending',
      expiresAt: new Date(Date.now() + RESET_CODE_TTL_MS),
      ipAddress: req.ip || 'unknown',
      userAgent: req.headers['user-agent'] || 'unknown',
    });

    logger.info('auth', 'password reset code sent', { userId: String(user._id) });
    return res.json(generic);
  } catch (error) {
    logger.error('auth', 'forgot-password failed', error);
    // Still generic: a 500 here would tell an attacker the address is special.
    return res.json(generic);
  }
};

/**
 * POST /api/auth/reset-password
 * Completes a reset: proves the code, stores the new password, and ends every
 * existing session. Wrong codes answer 400 with `details.code` = 'invalid_reset'
 * rather than 401 — a 401 would trip the SPA's session-expiry handler and log
 * the (already signed-out) user out of a flow they are mid-way through.
 */
exports.resetPassword = async (req, res) => {
  const body = req.validatedBody || req.body || {};
  const email = normalizeEmail(body.email);
  const code = String(body.code || '');
  const newPassword = body.newPassword;

  const invalid = () => res.status(400).json({
    error: 'This reset code is invalid or has expired. Request a new one.',
    details: { code: 'invalid_reset' },
  });

  try {
    const user = await User.findOne({ email_blind: blindIndex(email) }).select('_id');
    if (!user) return invalid();

    const challenge = await EmailVerification.findOne({
      userId: user._id,
      purpose: 'reset',
      status: 'pending',
    }).select('+newCodeHash').sort('-createdAt').lean();
    if (!challenge) return invalid();

    if (new Date(challenge.codeExpiry).getTime() < Date.now()) {
      await EmailVerification.updateOne({ _id: challenge._id }, { $set: { status: 'expired' } });
      return res.status(410).json({
        error: 'This code has expired. Request a new one.',
        details: { code: 'code_expired' },
      });
    }

    const attempts = Number(challenge.attempts?.newEmailAttempts) || 0;
    if (attempts >= RESET_MAX_ATTEMPTS) {
      await EmailVerification.updateOne({ _id: challenge._id }, { $set: { status: 'expired' } });
      return res.status(429).json({
        error: 'Too many incorrect attempts. Request a new code.',
        details: { code: 'too_many_attempts' },
      });
    }

    if (!resetCodesMatch(code, challenge.newCodeHash)) {
      const next = attempts + 1;
      const exhausted = next >= RESET_MAX_ATTEMPTS;
      await EmailVerification.updateOne(
        { _id: challenge._id },
        exhausted ? { $set: { status: 'expired' } } : { $inc: { 'attempts.newEmailAttempts': 1 } }
      );
      return res.status(exhausted ? 429 : 400).json({
        error: exhausted
          ? 'Too many incorrect attempts. Request a new code.'
          : 'This reset code is not correct.',
        details: {
          code: exhausted ? 'too_many_attempts' : 'invalid_reset',
          attemptsRemaining: Math.max(0, RESET_MAX_ATTEMPTS - next),
        },
      });
    }

    // updateOne, not save(): the pre-save hook re-encrypts modified PII, and
    // this write only touches the (already-bcrypt'd) password field.
    const passwordHash = await bcrypt.hash(newPassword, 10);
    await User.updateOne({ _id: user._id }, { $set: { password: passwordHash } });
    await EmailVerification.updateOne(
      { _id: challenge._id },
      { $set: { status: 'completed', newEmailVerifiedAt: new Date(), completedAt: new Date() } }
    );

    // A password reset must end every existing session: any device still
    // holding a token for the old password is exactly what the owner is
    // trying to evict (lost/stolen device, compromised credentials).
    await revokeAllUserTokens(String(user._id));
    await endAllSessions(user._id);
    await clearFailedLogins(email);

    // Clear the sign-in cooldown too, or the owner could reset the password
    // and still be refused at login for the remaining cooldown window.
    const redis = getRedis();
    try {
      await redis.del(`login_cooldown:user:${user._id}`);
    } catch (_) {
      /* best-effort: login still works once the cooldown elapses */
    } finally {
      redis.quit().catch(() => {});
    }

    logger.info('auth', 'password reset completed', { userId: String(user._id) });
    return res.json({
      success: true,
      message: 'Your password has been reset. Sign in with your new password.',
    });
  } catch (error) {
    logger.error('auth', 'reset-password failed', error);
    return res.status(500).json({ error: 'We could not reset your password right now. Please try again.' });
  }
};

// Shared with routes/webauthn.js. A passkey sign-in is an alternative way to
// prove the same account, so it must issue exactly the same session row,
// cookie and token claims as a password sign-in — duplicating signToken()
// there is how the two paths would drift (wrong TTL, missing jti, a session
// the Active Sessions panel cannot see).
exports.issuePasswordlessSession = signToken;
exports.setSessionCookie = setAuthCookie;
exports.toPublicUser = toPublicUser;
// Exported for the regression tests that pin the single-use backup-code
// contract (two sign-ins racing the same code: exactly one succeeds). It is
// not called from anywhere else.
exports.checkTwoFactor = checkTwoFactor;
