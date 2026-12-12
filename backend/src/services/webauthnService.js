/**
 * WebAuthn (passkey) plumbing shared by routes/webauthn.js.
 *
 * Two jobs:
 *   1. Work out the relying-party id / expected origin from the request and
 *      deployment, because those two values must agree exactly between the
 *      browser and the verifier or every ceremony fails with an opaque
 *      SecurityError.
 *   2. Hold the one-time challenge for a ceremony. A challenge is the replay
 *      protection: the authenticator signs it, the server checks the
 *      signature, and the challenge is deleted so it can never be used twice.
 *
 * The challenge store is Redis with a 5-minute TTL. When Redis is unreachable
 * these functions throw — passkey ceremonies fail closed rather than being
 * verified against no challenge at all.
 */
const getRedis = require('../mallwallet/queue/redis');

const CHALLENGE_TTL_SECONDS = 300;
const REGISTER_PREFIX = 'webauthn:register:';
const LOGIN_PREFIX = 'webauthn:login:';

/**
 * The RP id is the registrable domain the passkey is bound to; the expected
 * origin is the exact page origin that ran the ceremony. In production the SPA
 * lives on mallchain.network and calls api.mallchain.network, so the API's own
 * hostname is the wrong RP id — WEBAUTHN_RP_ID / WEBAUTHN_ORIGINS exist for
 * that. Without configuration, the request's Origin header is used, which is
 * correct for any deployment where the API and SPA share an origin (including
 * the local Vite proxy on localhost:5173).
 */
function relyingParty(req) {
  const configuredOrigins = String(process.env.WEBAUTHN_ORIGINS || process.env.WEBAUTHN_ORIGIN || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const requestOrigin = String(req.get('origin') || '').trim();
  const expectedOrigin = configuredOrigins.length
    ? configuredOrigins
    : (requestOrigin ? [requestOrigin] : []);

  let rpID = process.env.WEBAUTHN_RP_ID ? String(process.env.WEBAUTHN_RP_ID).trim() : '';
  if (!rpID) {
    try {
      rpID = new URL(expectedOrigin[0]).hostname;
    } catch {
      rpID = '';
    }
  }
  if (!rpID || !expectedOrigin.length) return null;

  return {
    rpID,
    expectedOrigin,
    rpName: process.env.WEBAUTHN_RP_NAME || 'Mallchain',
  };
}

async function withRedis(work) {
  const redis = getRedis();
  try {
    return await work(redis);
  } finally {
    redis.quit().catch(() => {});
  }
}

async function storeChallenge(key, challenge) {
  await withRedis((redis) => redis.set(key, String(challenge), 'EX', CHALLENGE_TTL_SECONDS));
}

/**
 * Read-and-delete in one round trip. A challenge that has been seen (or that
 * expired) returns null, and the caller rejects the ceremony.
 */
async function takeChallenge(key) {
  return withRedis(async (redis) => {
    const value = await redis.get(key);
    if (value) await redis.del(key);
    return value || null;
  });
}

function registerChallengeKey(userId) {
  return `${REGISTER_PREFIX}${String(userId)}`;
}

function loginChallengeKey(challenge) {
  return `${LOGIN_PREFIX}${String(challenge)}`;
}

module.exports = {
  CHALLENGE_TTL_SECONDS,
  relyingParty,
  storeChallenge,
  takeChallenge,
  registerChallengeKey,
  loginChallengeKey,
};
