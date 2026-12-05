/**
 * Puts `req.deviceKey` (the digest of this browser's device cookie) on every
 * request that runs through a router that uses it, minting the cookie when it
 * is absent.
 *
 * This is deliberately a separate middleware rather than something signToken
 * does itself: token issuance has no `res`, and the cookie has to be set on
 * the response of the request that revealed there wasn't one. Running it on
 * the auth and sessions routers means a user who predates the cookie gets one
 * on their next /api/auth/me, and their backfilled Session row is already
 * grouped by it.
 */
const { ensureDeviceCookie } = require('../utils/deviceCookie');

function deviceIdentity(req, res, next) {
  const { deviceKey } = ensureDeviceCookie(req, res);
  req.deviceKey = deviceKey;
  next();
}

module.exports = deviceIdentity;
