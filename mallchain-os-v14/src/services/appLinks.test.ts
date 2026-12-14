/**
 * The link a scanned code turns into.
 *
 * A QR is read by a phone that is not this device, so its URL has to name an
 * address that phone can open. These pin the two halves of that promise: the
 * payload never carries a private origin (a dev build or a native shell would
 * otherwise print a code that opens nothing), and it carries the route and its
 * intent in the hash, which is what router.tsx matches.
 *
 * The second group is the bounce: a pay link points at a guarded route, so a
 * signed-out scanner is redirected to sign in and the hash they aimed at is
 * replaced. Remembering it is what makes "scan → sign in → pay" one journey
 * instead of two.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { appBaseHref, appLink, rememberAppIntent, peekAppIntent, clearAppIntent } from './appLinks';

const ADDRESS = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';

describe('appLink — the public URL a QR carries', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('a private runtime origin never appears in the link', () => {
    // Vitest runs on a localhost origin. Printed into a QR, that is a code
    // nobody's phone can open — the base has to fall back to the public host.
    expect(window.location.origin).toMatch(/^https?:\/\/(localhost|127\.|\.local)/);
    expect(appBaseHref()).toBe('https://mallchain.network/');
  });

  test('the deployment can name its own public address', () => {
    vi.stubEnv('VITE_APP_URL', 'https://staging.mallchain.network/');
    expect(appBaseHref()).toBe('https://staging.mallchain.network/');
    expect(appLink('auth', { ref: 'MALL-AB12CD34' })).toBe(
      'https://staging.mallchain.network/#/auth?ref=MALL-AB12CD34',
    );
  });

  test('a non-http VITE_APP_URL is a build mistake, not a silent fallback', () => {
    vi.stubEnv('VITE_APP_URL', 'mallchain.network');
    expect(() => appBaseHref()).toThrow(/must start with http/);
  });

  test('a receive code carries the recipient, the stated amount and its one-time token', () => {
    expect(appLink('wallet/send', { to: ADDRESS, amount: 12.5, scan: 'ab'.repeat(12) })).toBe(
      `https://mallchain.network/#/wallet/send?to=${ADDRESS}&amount=12.5&scan=${'ab'.repeat(12)}`,
    );
  });

  test('an absent amount or token is omitted rather than sent empty', () => {
    expect(appLink('wallet/send', { to: ADDRESS, amount: null, scan: undefined })).toBe(
      `https://mallchain.network/#/wallet/send?to=${ADDRESS}`,
    );
  });

  test('routes are accepted with or without the hash prefix', () => {
    expect(appLink('/auth', { ref: 'X' })).toBe(appLink('auth', { ref: 'X' }));
    expect(appLink('#/auth', { ref: 'X' })).toBe(appLink('auth', { ref: 'X' }));
  });
});

describe('scanned intent held across sign-in', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('a link that names a recipient or a code survives the bounce to sign-in', () => {
    rememberAppIntent(`/wallet/send?to=${ADDRESS}&scan=${'cd'.repeat(12)}`);
    expect(peekAppIntent()).toBe(`/wallet/send?to=${ADDRESS}&scan=${'cd'.repeat(12)}`);
  });

  test('an ordinary page visit is not remembered as an errand', () => {
    rememberAppIntent('/mines');
    rememberAppIntent('/wallet/history');
    expect(peekAppIntent()).toBeNull();
  });

  test('a shared payment request link is an errand', () => {
    // The payer may have to sign in before paying; the request must survive
    // the trip through the auth doors, exactly like a scanned send link.
    const path = `/pay/${'ab'.repeat(18)}`;
    rememberAppIntent(path);
    expect(peekAppIntent()).toBe(path);
    // The bare route names no request and is not an errand on its own.
    clearAppIntent();
    rememberAppIntent('/pay');
    expect(peekAppIntent()).toBeNull();
  });

  test('only a hash-relative app path is stored', () => {
    // The value is written back into location.hash; an absolute or foreign URL
    // would turn a redirect into an exit.
    rememberAppIntent('https://evil.example/pay');
    rememberAppIntent('wallet/send?to=' + ADDRESS);
    expect(peekAppIntent()).toBeNull();
  });

  test('a held errand expires instead of resurfacing later in the session', () => {
    rememberAppIntent(`/wallet/send?to=${ADDRESS}`);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60 * 1000);
    expect(peekAppIntent()).toBeNull();
    expect(sessionStorage.getItem('mallchain.pending-app-link')).toBeNull();
  });

  test('reading it does not consume it, because two doors route on the answer', () => {
    rememberAppIntent(`/wallet/send?to=${ADDRESS}`);
    expect(peekAppIntent()).toBe(`/wallet/send?to=${ADDRESS}`);
    expect(peekAppIntent()).toBe(`/wallet/send?to=${ADDRESS}`);
    clearAppIntent();
    expect(peekAppIntent()).toBeNull();
  });

  test('a value that is not the shape this module writes is ignored', () => {
    sessionStorage.setItem('mallchain.pending-app-link', 'not json');
    expect(peekAppIntent()).toBeNull();
    sessionStorage.setItem('mallchain.pending-app-link', JSON.stringify({ path: '/no-intent', at: Date.now() }));
    expect(peekAppIntent()).toBeNull();
  });
});
