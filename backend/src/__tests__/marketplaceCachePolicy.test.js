/**
 * What the HTTP cache is allowed to hold for the marketplace.
 *
 * The storefront's chain-registry banner reads `/catalog/chain-status`, which
 * answers "is the node replying right now". The middleware's public rule matched
 * `/api/market` as a substring of `/api/marketplace`, so that probe was served
 * with `public, max-age=3600` — and when the node answered with a 503, the
 * browser cached the failure and the storefront kept reporting a dead registry
 * for an hour after it had recovered. Two rules follow from that: a node-backed
 * probe is never cached, and an error body never carries a shared cache header.
 */
const { cacheControlMiddleware, getCacheDuration } = require('../middleware/cacheControl');

function req(over = {}) {
  const headers = over.headers || {};
  return {
    originalUrl: over.originalUrl || '/',
    method: over.method || 'GET',
    headers,
    user: over.user,
    // Express puts a request header reader on the object the middleware uses;
    // res.json consults it for If-None-Match.
    get(name) { return headers[String(name).toLowerCase()]; },
  };
}

function res(status) {
  const headers = {};
  return {
    statusCode: status,
    headers,
    set(name, value) { headers[name] = value; return this; },
    json() { return this; },
  };
}

describe('cache duration by route', () => {
  test('never caches what the node was asked for', () => {
    expect(getCacheDuration(req({ originalUrl: '/api/marketplace/catalog/chain-status' }))).toBe(0);
    expect(getCacheDuration(req({ originalUrl: '/api/marketplace/catalog/code/MLCP-FOO-000008-2M' }))).toBe(0);
  });

  test('gives the shelf a short window rather than an hour', () => {
    // A seller who posts or pauses a listing, and a buyer who filters by kind,
    // both expect the shelf to move.
    expect(getCacheDuration(req({ originalUrl: '/api/marketplace/catalog?limit=60' }))).toBe(30);
    expect(getCacheDuration(req({ originalUrl: '/api/marketplace/catalog/service-taxonomy' }))).toBe(30);
  });

  test('leaves the market price samples on their hour', () => {
    // The rule above must not narrow this one: /api/market is a windowed sample
    // endpoint, and its own branch is what the marketplace path now precedes.
    expect(getCacheDuration(req({ originalUrl: '/api/market/price' }))).toBe(3600);
  });

  test('caches nothing for a session', () => {
    // /mine and /manage are guarded routes: the credential is what makes them
    // user-scoped, and the middleware keys off its presence rather than off
    // req.user, because not every guard runs requireAuth.
    const session = { headers: { authorization: 'Bearer x', cookie: 'auth_token=y' } };
    expect(getCacheDuration(req({ originalUrl: '/api/marketplace/catalog/mine', ...session }))).toBe(0);
    expect(getCacheDuration(req({ originalUrl: '/api/marketplace/catalog/manage', ...session }))).toBe(0);
  });
});

describe('cache headers on a failed response', () => {
  test('a 503 is not fit for a shared cache', () => {
    const r = res(503);
    cacheControlMiddleware(req({ originalUrl: '/api/marketplace/catalog/chain-status' }), r, () => {});
    r.json({ ok: false, reachable: false, error: 'Not Implemented' });

    expect(r.headers['Cache-Control']).toBe('no-cache, no-store, must-revalidate');
    expect(r.headers['ETag']).toBeUndefined();
  });

  test('a 400 from a route that is otherwise cacheable is not cached either', () => {
    const r = res(400);
    cacheControlMiddleware(req({ originalUrl: '/api/marketplace/catalog/not-an-id' }), r, () => {});
    r.json({ error: { code: 'INVALID_RESOURCE_ID' } });

    expect(r.headers['Cache-Control']).toContain('no-store');
  });

  test('a good catalog answer still gets its short window', () => {
    const r = res(200);
    cacheControlMiddleware(req({ originalUrl: '/api/marketplace/catalog?limit=60' }), r, () => {});
    r.json({ ok: true, listings: [] });

    expect(r.headers['Cache-Control']).toBe('public, max-age=30');
    expect(r.headers['ETag']).toMatch(/^W\//);
  });
});
