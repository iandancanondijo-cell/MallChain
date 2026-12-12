/**
 * Resolves the OAuth 2.0 redirect_uri for Google sign-in.
 *
 * The strategy used to hardcode BACKEND_URL with a localhost fallback, so a
 * deployment reached at https://api.example.com still told Google to redirect
 * back to http://localhost:4000/api/auth/google/callback. Google rejects an
 * unregistered redirect_uri, and even a permissive console entry would have
 * sent the browser to the caller's own machine.
 *
 * Precedence:
 *   1. GOOGLE_CALLBACK_URL — one explicit value, for deployments with a single
 *      public origin (also what the Google console is registered against).
 *   2. BACKEND_PUBLIC_URL — the same public base already used for the M-Pesa
 *      callbacks — for any request that did not arrive on a loopback host.
 *   3. The request's own scheme/host — local development.
 *
 * A loopback request deliberately keeps the loopback redirect: the OAuth state
 * cookie is issued by whichever origin starts the flow, so bouncing a
 * localhost:4000 login through the public domain would fail state validation.
 * Only the configured public base is ever substituted, never a Host header, so
 * an attacker-supplied Host cannot choose the redirect target.
 */

const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

function trimTrailingSlashes(value) {
  return String(value || '').replace(/\/+$/, '');
}

function callbackFromBase(base) {
  return `${trimTrailingSlashes(base)}/api/auth/google/callback`;
}

/** Per-request redirect_uri. Passed to both /google and /google/callback. */
function googleCallbackUrl(req) {
  if (process.env.GOOGLE_CALLBACK_URL) return process.env.GOOGLE_CALLBACK_URL;

  const host = (req && typeof req.get === 'function' && req.get('host')) || '';
  const publicBase = trimTrailingSlashes(process.env.BACKEND_PUBLIC_URL);

  if (publicBase && host && !LOOPBACK_HOST.test(host)) {
    return callbackFromBase(publicBase);
  }

  return callbackFromBase(`${req.protocol}://${host}`);
}

/**
 * Default registered on the strategy at require time. Kept in sync with the
 * per-request value; the per-request override wins in passport-oauth2.
 */
function googleStrategyCallbackUrl() {
  const base = trimTrailingSlashes(
    process.env.GOOGLE_CALLBACK_URL
      ? '' // a full URL is not a base; handled by the early return below
      : process.env.BACKEND_PUBLIC_URL || process.env.BACKEND_URL || 'http://localhost:4000',
  );
  if (process.env.GOOGLE_CALLBACK_URL) return process.env.GOOGLE_CALLBACK_URL;
  return callbackFromBase(base || 'http://localhost:4000');
}

module.exports = { googleCallbackUrl, googleStrategyCallbackUrl };
