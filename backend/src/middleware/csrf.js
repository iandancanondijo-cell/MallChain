/**
 * Shared CSRF protection instance — used both by index.js's GET
 * /api/csrf-token endpoint and requireAuth.js's enforcement on
 * authenticated mutating requests. One instance in one place so the two
 * can't drift into checking against different secrets/config.
 *
 * @dr.pogodin/csurf (the maintained fork — upstream csurf is deprecated)
 * stores its own secret in a cookie (`cookie: true`) and, by default, only
 * enforces token validation on state-changing methods (POST/PUT/PATCH/
 * DELETE — GET/HEAD/OPTIONS are exempt), so running this on every request
 * is safe: it just establishes/reads the secret on GETs and actually
 * verifies the X-CSRF-Token header on everything else.
 *
 * The cookie needs the same cross-site treatment as the auth cookie
 * (authController.js's authCookieOptions), because it is the other half of one
 * scheme: requireAuth checks the header against THIS cookie. Left at csurf's
 * default — no SameSite attribute at all, which browsers resolve to Lax — it is
 * withheld from requests the app shell makes from a different site (the native
 * Android/iOS shells, any non-mallchain.network origin). The browser then
 * creates a fresh secret for every mutating request, the token fetched from
 * /api/csrf-token never matches it, and every write fails 403 with
 * "invalid or missing CSRF token" — the same failure avatar upload had before
 * the origin list was fixed.
 */
const csurf = require('@dr.pogodin/csurf');

// The same condition authController.js uses: the deployed frontend and the API
// are separate origins, so both session cookies have to be sendable cross-site.
// `secure: true` is required by `sameSite: 'none'` and is safe here because
// every cross-site deployment speaks HTTPS (Cloudflare Worker + tunnel).
const crossSite = process.env.NODE_ENV === 'production'
  || process.env.FORCE_CROSS_SITE_COOKIES === 'true';

const csrfProtection = csurf({
  cookie: {
    sameSite: crossSite ? 'none' : 'lax',
    secure: crossSite,
    httpOnly: false,
    path: '/',
    ...(process.env.COOKIE_DOMAIN ? { domain: process.env.COOKIE_DOMAIN } : {}),
  },
});

module.exports = { csrfProtection };
