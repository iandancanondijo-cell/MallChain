/**
 * Who is allowed to see what, without a session.
 *
 * The route table grew an auth wall by default, and that default eventually
 * locked a public surface: the landing page links to the blockchain explorer and
 * promises visitors that blocks stay verifiable on-chain, while
 * `matchRoute('/explorer', false)` answered with the sign-in page. So these
 * assertions are about the *set* of anonymous surfaces, and they pin the
 * deliberate exclusions too — /devhub stays behind login, while /marketplace
 * is public discovery with action-level account gates, and /admin must never
 * render for a signed-in non-admin rather than 404-ing.
 */
import { describe, test, expect } from 'vitest';
import {
  matchRoute,
  isPublicRoute,
  isPublicReadingRoute,
  PUBLIC_ROUTE_PATHS,
  bootRedirectTarget,
  resolveVisiblePath,
  canonicalizePath,
  requiresWalletUnlock,
  WALLET_UNLOCK_EXEMPT_PATHS,
} from './router';

describe('the single public-route list', () => {
  test('matches exact paths, query strings and sub-paths', () => {
    expect(isPublicRoute('/explorer')).toBe(true);
    expect(isPublicRoute('/explorer/329000')).toBe(true);
    expect(isPublicRoute('/auth?mode=signup')).toBe(true);
    expect(isPublicRoute('/wallet/connect')).toBe(true);
  });

  test('does not match by loose prefix', () => {
    // '/explorerx'.startsWith('/explorer') would otherwise open an unrelated
    // route, and '/' is the authenticated dashboard.
    expect(isPublicRoute('/explorerx')).toBe(false);
    expect(isPublicRoute('/landing-page')).toBe(false);
    expect(isPublicRoute('/')).toBe(false);
    expect(isPublicRoute('/admin')).toBe(false);
    expect(isPublicRoute('/authenticating')).toBe(false);
  });

  test('App.tsx and matchRoute consult this same list', () => {
    // The bug this guards against was structural: App's auth-guard effect kept
    // its own inline copy of four paths, so a route opened in the router table
    // still bounced to /landing before the router was consulted.
    expect(PUBLIC_ROUTE_PATHS).toContain('/explorer');
    expect(PUBLIC_ROUTE_PATHS).toContain('/run-node');
    expect(PUBLIC_ROUTE_PATHS).toContain('/dmca');
    for (const path of ['/terms', '/privacy', '/tokenomics', '/docs', '/security-audit']) {
      expect(PUBLIC_ROUTE_PATHS).toContain(path);
      expect(isPublicReadingRoute(path)).toBe(true);
      expect(matchRoute(path, false, 'user').path).toBe(path);
    }
  });

  test('reading routes recognise section queries but not loose prefixes', () => {
    expect(isPublicReadingRoute('/terms?section=wallet')).toBe(true);
    expect(isPublicReadingRoute('/docs/guide')).toBe(true);
    expect(isPublicReadingRoute('/terms-and-conditions')).toBe(false);
    expect(isPublicReadingRoute('/security')).toBe(false);
  });
});

describe('anonymous (logged-out) routing', () => {
  test('the public chain explorer is reachable without a session', () => {
    expect(matchRoute('/explorer', false, 'user').path).toBe('/explorer');
    // Deep links into it (/explorer?tx=…, /explorer/329000) resolve to the same
    // page through the prefix fallback.
    expect(matchRoute('/explorer/329000', false, 'user').path).toBe('/explorer');
  });

  test('the marketing and self-service surfaces stay public', () => {
    for (const path of ['/landing', '/auth', '/login', '/dmca', '/run-node', '/wallet', '/wallet/connect']) {
      expect(matchRoute(path, false, 'user').path, `${path} should be public`).toBe(path);
    }
  });

  test('account surfaces send a logged-out visitor to the one login portal', () => {
    expect(matchRoute('/', false, 'user').path).toBe('/auth');
    expect(matchRoute('/dashboard', false, 'user').path).toBe('/auth');
    expect(matchRoute('/admin', false, 'user').path).toBe('/auth');
    expect(matchRoute('/settings', false, 'user').path).toBe('/auth');
  });

  test('marketplace discovery is public but the developer console remains authenticated', () => {
    expect(matchRoute('/marketplace', false, 'user').path).toBe('/marketplace');
    expect(matchRoute('/marketplace?category=all', false, 'user').path).toBe('/marketplace');
    expect(matchRoute('/devhub', false, 'user').path).toBe('/auth');
  });

  test('a scanned payment link is not an anonymous surface', () => {
    // The receive and wallet-settings QR codes point at /wallet/send. Rendering
    // it for a guest showed a Send form whose one-time code cannot be spent
    // without a session; the '/wallet' entry in the public list must not carry
    // the pages underneath it along.
    for (const path of ['/wallet/send', '/wallet/receive', '/wallet/settings', '/wallet/swap']) {
      expect(isPublicRoute(path), `${path} needs a session`).toBe(false);
      expect(matchRoute(path, false, 'user').path, `${path} renders the login portal`).toBe('/auth');
    }
    // The hub and the import screen keep working without an account, and a
    // session reaches the deep link untouched.
    expect(isPublicRoute('/wallet')).toBe(true);
    expect(isPublicRoute('/wallet/connect')).toBe(true);
    expect(bootRedirectTarget('/wallet/send', true, false)).toBeNull();
  });

  test('the bounce off a scanned payment link names a door that can resume it', () => {
    // App.tsx records this path before navigating, and every sign-in door reads
    // it back — a bounce to a page that discards the destination is the bug.
    expect(bootRedirectTarget('/wallet/send?to=mall1abc&scan=3f9c1e7ab24d58e0c7d1a9f4', false, false)).toBe('/landing');
    expect(bootRedirectTarget('/wallet/send?to=mall1abc', false, true)).toBe('/auth?mode=login');
  });
});

describe('boot routing (no dashboard flash before the session is known)', () => {
  test('renders the boot state until the session probe finishes', () => {
    // Whatever the persisted `authed` hint says, nothing is rendered while
    // authInitialized is false — this is what stops the ghost dashboard.
    expect(resolveVisiblePath('/', true, false, false)).toBeNull();
    expect(resolveVisiblePath('/', false, false, false)).toBeNull();
    expect(resolveVisiblePath('/settings', true, false, false)).toBeNull();
  });

  test('a first-time visitor is rendered on the landing page, not the sign-in page', () => {
    // matchRoute('/', false) is the sign-in page; the visible path must be the
    // landing page directly so App never paints sign-in on the dashboard chrome
    // before the redirect.
    expect(resolveVisiblePath('/', false, true, false)).toBe('/landing');
    expect(resolveVisiblePath('/settings', false, true, false)).toBe('/landing');
    expect(bootRedirectTarget('/', false, false)).toBe('/landing');
  });

  test('a lapsed session is rendered on the sign-in screen', () => {
    expect(resolveVisiblePath('/', false, true, true)).toBe('/auth?mode=login');
    // /settings is a private account surface, so a lapsed session there goes to
    // the login screen rather than the landing page.
    expect(bootRedirectTarget('/settings', false, true)).toBe('/auth?mode=login');
  });

  test('public surfaces render in place without a redirect', () => {
    expect(resolveVisiblePath('/explorer', false, true, false)).toBe('/explorer');
    expect(resolveVisiblePath('/marketplace', false, true, false)).toBe('/marketplace');
    expect(resolveVisiblePath('/terms', false, true, false)).toBe('/terms');
    expect(bootRedirectTarget('/terms', false, false)).toBeNull();
  });

  test('a signed-in session on the landing page is rendered on the dashboard', () => {
    expect(resolveVisiblePath('/landing', true, true, false)).toBe('/');
    expect(resolveVisiblePath('/', true, true, false)).toBe('/');
    expect(bootRedirectTarget('/landing', true, false)).toBe('/');
    expect(bootRedirectTarget('/wallet/send', true, false)).toBeNull();
  });
});

describe('authenticated routing', () => {
  test('a signed-in non-admin never renders the admin panel', () => {
    expect(matchRoute('/admin', true, 'user').path).toBe('/');
    expect(matchRoute('/admin/users', true, 'user').path).toBe('/');
  });

  test('admins and superadmins reach the admin panel', () => {
    expect(matchRoute('/admin', true, 'admin').path).toBe('/admin');
    expect(matchRoute('/admin', true, 'superadmin').path).toBe('/admin');
  });

  test('an unknown path falls back to the dashboard rather than a blank page', () => {
    expect(matchRoute('/definitely-not-a-route', true, 'user').path).toBe('/');
  });
});

describe('renamed surfaces keep answering at their old address', () => {
  test('the private inbox address resolves to the open stream', () => {
    // Messages became Community. A bookmark is not rewritten by a rename, and
    // an unmatched hash falls through to the dashboard, so #/messaging would
    // read as "go home" rather than showing the stream it used to.
    expect(canonicalizePath('/messaging')).toBe('/community');
    expect(matchRoute(canonicalizePath('/messaging'), true, 'user').path).toBe('/community');
  });

  test('the query string survives the rewrite', () => {
    // Deep links carry intent (a section, a scroll target); dropping it would
    // land the reader on the right page with the wrong thing open.
    expect(canonicalizePath('/messaging?highlight=42')).toBe('/community?highlight=42');
  });

  test('aliases match whole paths only', () => {
    // '/messaging-archive' is a different surface and must not be swept into
    // the stream the way isPublicRoute refuses '/explorerx'.
    expect(canonicalizePath('/messaging-archive')).toBe('/messaging-archive');
    expect(canonicalizePath('/messaging/42')).toBe('/messaging/42');
    expect(canonicalizePath('/community')).toBe('/community');
    expect(canonicalizePath('')).toBe('');
  });

  test('the stream needs a session but not a special role', () => {
    // Anyone signed in reads and posts; that is the whole point of the change.
    expect(isPublicRoute('/community')).toBe(false);
    expect(matchRoute('/community', false, 'user').path).toBe('/auth');
    expect(matchRoute('/community', true, 'user').path).toBe('/community');
  });
});

describe('wallet unlock sealing', () => {
  const SEALED = ['/wallet', '/wallet/send', '/wallet/receive', '/wallet/swap', '/wallet/history',
    '/wallet/buy', '/wallet/withdraw', '/wallet/points', '/wallet/performance', '/wallet/address-book',
    '/wallet/settings', '/wallet/a-route-added-tomorrow', '/transactions'];

  test('every wallet surface is sealed, including paths added later', () => {
    expect(SEALED.filter((path) => !requiresWalletUnlock(path))).toEqual([]);
  });

  test('only the connect page stays open, and it is the whole exemption list', () => {
    expect(WALLET_UNLOCK_EXEMPT_PATHS).toEqual(['/wallet/connect']);
    expect(requiresWalletUnlock('/wallet/connect')).toBe(false);
    // Sealed because it prints the address, balance and receive QR; the seal
    // itself carries the no-cipher escape, so recovery needs no exemption.
    expect(requiresWalletUnlock('/wallet/settings')).toBe(true);
  });

  test('non-wallet surfaces are untouched', () => {
    const OPEN = ['/', '/dashboard', '/explorer/329000', '/marketplace', '/auth?mode=login', '/kyc',
      '/wallet/connect?from=hub'];
    expect(OPEN.filter((path) => requiresWalletUnlock(path))).toEqual([]);
  });
});
