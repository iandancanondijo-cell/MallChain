/**
 * A stable, server-issued device identity.
 *
 * The Active Sessions panel used to show one row per issued JWT, so a user
 * who signed in once and let the token rotate saw the same laptop listed two
 * or three times. Nothing in the request identifies a device reliably across
 * sign-ins: a User-Agent string is shared by millions of identical machines
 * and an IP address is shared by everyone behind one NAT, so grouping on
 * either would merge strangers and still split one person across a VPN flip.
 *
 * Instead the server mints an opaque 256-bit random id once and hands it back
 * as an httpOnly cookie. The cookie is not an authentication credential — it
 * proves nothing and grants nothing — it is only a stable label that lets
 * GET /api/sessions group this browser's tokens together. Only its SHA-256
 * digest is stored on Session rows, so a leaked database cannot be used to
 * reconstruct the cookie value, and the raw value never appears in a
 * response body.
 *
 * Rotation semantics: the cookie lives far longer than a session (400 days,
 * the practical browser maximum). Rotation of the JWT does not rotate this,
 * which is exactly what makes refresh look like the same device instead of a
 * new one.
 */

const crypto = require('crypto');

const DEVICE_COOKIE_NAME = 'mc_device';
// 32 random bytes -> 43 base64url characters. The pattern is checked before
// hashing so a malformed or attacker-chosen cookie cannot become a device
// key that collides with the shape of a real one.
const DEVICE_ID_BYTES = 32;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DEVICE_COOKIE_MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000;

function deviceCookieOptions(maxAgeMs = DEVICE_COOKIE_MAX_AGE_MS) {
  // Same cross-site rule as the auth cookie (authController.authCookieOptions):
  // in production the frontend and API can live on different hosts, which
  // requires SameSite=None + Secure. Kept in sync deliberately — a device
  // cookie the browser drops on a cross-site request would silently turn
  // every sign-in into "a new device" again.
  const isCrossSite = process.env.NODE_ENV === 'production' || process.env.FORCE_CROSS_SITE_COOKIES === 'true';
  return {
    httpOnly: true,
    secure: isCrossSite,
    sameSite: isCrossSite ? 'none' : 'lax',
    path: '/',
    maxAge: maxAgeMs,
    ...(process.env.COOKIE_DOMAIN ? { domain: process.env.COOKIE_DOMAIN } : {}),
  };
}

function hashDeviceId(deviceId) {
  if (!deviceId) return null;
  return crypto.createHash('sha256').update(String(deviceId)).digest('hex');
}

/** The raw cookie value, or null when absent or not the shape we issued. */
function readDeviceId(req) {
  const raw = req?.cookies?.[DEVICE_COOKIE_NAME];
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!DEVICE_ID_PATTERN.test(value)) return null;
  return value;
}

/**
 * Returns `{ deviceKey }` for this request — the digest stored on Session
 * rows. Mints and sets the cookie when the request did not carry a valid one.
 *
 * Cookie read/write is best-effort: a response that somehow cannot set the
 * cookie still gets a device key for THIS request's session row, it just
 * cannot be grouped with the next one.
 */
function ensureDeviceCookie(req, res) {
  const existing = readDeviceId(req);
  if (existing) return { deviceKey: hashDeviceId(existing), isNew: false };

  const deviceId = crypto.randomBytes(DEVICE_ID_BYTES).toString('base64url');
  if (res && typeof res.cookie === 'function') {
    res.cookie(DEVICE_COOKIE_NAME, deviceId, deviceCookieOptions());
    // Make the freshly minted value visible to anything later in this same
    // request without depending on cookie-parser having parsed a response
    // header (it has not — it only reads the request).
    if (req) {
      req.cookies = req.cookies || {};
      req.cookies[DEVICE_COOKIE_NAME] = deviceId;
    }
  }
  return { deviceKey: hashDeviceId(deviceId), isNew: true };
}

module.exports = {
  DEVICE_COOKIE_NAME,
  DEVICE_COOKIE_MAX_AGE_MS,
  hashDeviceId,
  readDeviceId,
  ensureDeviceCookie,
  deviceCookieOptions,
};
