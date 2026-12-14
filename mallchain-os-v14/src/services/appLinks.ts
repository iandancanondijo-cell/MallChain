/**
 * Links that are meant to leave this device.
 *
 * A QR is read by someone else's phone, so the URL inside it has to be one that
 * phone's browser can open — and `${window.location.origin}` is not reliably
 * that. A local build prints `http://localhost:5173`, which no other machine can
 * reach, and a native shell can report `capacitor://localhost` while showing the
 * live site. Every scannable surface therefore builds its payload from one
 * public base, and the copy/share buttons print the identical string.
 *
 * The route rides in the hash (`#/wallet/send?to=…`), which is what
 * router.tsx matches, so a browser that has never seen this app still opens on
 * the screen the code was pointing at rather than the home page.
 */

/** Used whenever the build was not told its own public address. */
const FALLBACK_APP_BASE = 'https://mallchain.network/';

/** Origins a phone cannot reach, so they must never be printed in a QR. */
function isUnreachableOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return true;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return true;
  const host = url.hostname;
  return (
    host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '0.0.0.0' ||
    host.endsWith('.localhost') || host.endsWith('.local')
  );
}

/**
 * The app's public address, always ending in `/` so a hash appended to it forms
 * one clean URL. A deployment whose host differs from the product's (a staging
 * server, a subdirectory) is described by VITE_APP_URL; unset, a genuinely
 * reachable runtime origin is used, and anything private falls back to the
 * production host that index.html already declares canonical.
 */
export function appBaseHref(): string {
  const configured = String(import.meta.env.VITE_APP_URL ?? '').trim();
  if (configured) {
    if (!/^https?:\/\//i.test(configured)) {
      throw new Error(`VITE_APP_URL must start with http:// or https://, got: ${configured}`);
    }
    return configured.replace(/\/+$/, '') + '/';
  }
  if (typeof window !== 'undefined' && !isUnreachableOrigin(window.location.origin)) {
    return `${window.location.origin}${window.location.pathname}`;
  }
  return FALLBACK_APP_BASE;
}

export type AppLinkQuery = Record<string, string | number | null | undefined | false>;

/**
 * `<base>#/<route>?k=v…` — the only form a camera needs. Empty, null and false
 * parameters are dropped rather than sent as `amount=`.
 */
export function appLink(route: string, query?: AppLinkQuery): string {
  const path = route.replace(/^#?\/?/, '');
  const params = new URLSearchParams();
  Object.entries(query || {}).forEach(([key, value]) => {
    if (value === null || value === undefined || value === false) return;
    const text = String(value);
    if (text) params.set(key, text);
  });
  const qs = params.toString();
  return `${appBaseHref()}#/${path}${qs ? `?${qs}` : ''}`;
}

/**
 * The payment or invite a scanned link carried, kept while sign-in is in the
 * way.
 *
 * `/wallet/send?to=…` is a guarded route, so App's auth redirect rewrites the
 * hash away before the sender ever sees a form — the scan opened a browser and
 * lost the instruction. The bounce stashes the destination here and the doors
 * that end a sign-in (password, passkey, registration, the OAuth callback)
 * resume it. Tab-scoped on purpose: a pay link describes one person's errand on
 * one device, and it must not surface on the next person who opens this browser.
 */
const PENDING_KEY = 'mallchain.pending-app-link';
const PENDING_TTL_MS = 15 * 60 * 1000;

/**
 * What makes a link an instruction rather than a page: a recipient, a code, an
 * invite, or a shared payment request link (`/pay/<token>`), which itself names
 * the amount and the address that gets paid.
 */
const INTENT_RE = /[?&](to|scan|ref)=|\/pay\/[A-Za-z0-9_-]{16,64}$/;

export function rememberAppIntent(hashPath: string): void {
  if (typeof sessionStorage === 'undefined') return;
  const path = String(hashPath || '');
  if (!path.startsWith('/') || !INTENT_RE.test(path) || path.length > 512) return;
  try {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify({ path, at: Date.now() }));
  } catch {
    /* A private-mode browser that refuses storage simply loses the resume. */
  }
}

/**
 * The stashed destination, or null.
 *
 * Deliberately a peek rather than a read-and-clear: sign-in completes through
 * several doors (the auth service's redirect and the shell's post-auth effect)
 * and both have to agree on where to go. Whoever consumes the value first would
 * otherwise decide the destination and the other would fall back to the
 * dashboard over the top of it. It is cleared where it stops being useful —
 * once the app has actually rendered the path, or after the TTL.
 */
export function peekAppIntent(): string | null {
  if (typeof sessionStorage === 'undefined') return null;
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(PENDING_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { path?: unknown; at?: unknown };
    const path = typeof parsed.path === 'string' ? parsed.path : '';
    if (!path.startsWith('/') || !INTENT_RE.test(path)) return null;
    if (typeof parsed.at !== 'number' || Date.now() - parsed.at > PENDING_TTL_MS) {
      clearAppIntent();
      return null;
    }
    return path;
  } catch {
    clearAppIntent();
    return null;
  }
}

export function clearAppIntent(): void {
  try {
    sessionStorage.removeItem(PENDING_KEY);
  } catch {
    /* Nothing to do if the store itself is unavailable. */
  }
}
