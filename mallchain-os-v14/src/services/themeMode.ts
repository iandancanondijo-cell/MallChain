/**
 * Which palette the page paints with.
 *
 * The app shipped with the light "editorial ledger" theme bolted on as an
 * override layer, and `settings.theme` in the store has read `'dark'` ever since
 * without anything acting on it. This is the mechanism that makes the value
 * true: one attribute on `<html>` selects between theme-light.css /
 * theme-dark.css, and both layers are gated on it so neither has to
 * out-specify the other.
 *
 * The choice lives in localStorage rather than the account settings document.
 * `UserSettings.prefs.theme` defaults to `'dark'` for every account created
 * before a light default existed, so reading it back would flip the app to dark
 * under a person who never asked for it. Device-local also means the pick is
 * available before there is a session to fetch settings with.
 */
export type ThemeMode = 'light' | 'dark';

/** The key index.html's pre-paint script reads; both sides must use this one. */
export const STORAGE_KEY = 'mallchain.themeMode';

/**
 * Matches the two `--bg-0` canvases; read by the browser for OS chrome.
 * Exported so the parity test can prove index.html's pre-paint script agrees —
 * the two write the same three things independently, and a value that only
 * exists here shows up as a flash on load.
 */
export const THEME_COLOR: Record<ThemeMode, string> = {
  light: '#f6f3ec',
  dark: '#0b0d12',
};

/** The look a first-time visitor gets: the one the app has always shipped. */
export const DEFAULT_THEME_MODE: ThemeMode = 'light';

export interface SpreadOrigin {
  /** Viewport coordinates of the button's centre. */
  x: number;
  y: number;
  /** Radius that reaches the farthest viewport corner from that point. */
  radius: number;
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    // Private mode / native shell without a storage grant.
    return null;
  }
}

export function storedThemeMode(): ThemeMode | null {
  const raw = storage()?.getItem(STORAGE_KEY);
  return raw === 'light' || raw === 'dark' ? raw : null;
}

/**
 * What the document is showing right now. `data-theme` is the single source of
 * truth so a theme change made anywhere — this tab, another tab's pre-paint
 * script, a test fixture — is what the toggle reports.
 */
export function currentThemeMode(): ThemeMode {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

export function nextThemeMode(mode: ThemeMode = currentThemeMode()): ThemeMode {
  return mode === 'dark' ? 'light' : 'dark';
}

type Listener = (mode: ThemeMode) => void;
const listeners = new Set<Listener>();

/**
 * Subscribes to mode changes. Lets every mounted toggle agree after one of them
 * is used, and lets `services/theme.ts` re-issue the accent variables, which are
 * inline styles on `<html>` and so invisible to the per-mode stylesheets.
 * Listeners run inside `applyThemeMode`, which the animated switch calls from
 * within its view-transition callback, so a listener's writes are part of the
 * frame the reveal paints.
 */
export function onThemeModeChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function setColorMeta(name: string, content: string): void {
  let meta = document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = name;
    document.head.appendChild(meta);
  }
  meta.content = content;
}

/**
 * Switch palettes with no animation and no spread origin. The pre-paint script
 * in index.html calls the same three writes before this module exists, so
 * anything added here must also be added there or first paint differs.
 */
export function applyThemeMode(mode: ThemeMode): void {
  const root = document.documentElement;
  root.dataset.theme = mode;
  setColorMeta('theme-color', THEME_COLOR[mode]);
  setColorMeta('color-scheme', mode);
  storage()?.setItem(STORAGE_KEY, mode);
  for (const listener of listeners) listener(mode);
}

/**
 * Where the light comes from. The reveal in theme-mode.css reads these; they
 * are viewport pixels because the pseudo-element's containing block is the
 * viewport, not the page.
 */
export function setSpreadOrigin(origin: SpreadOrigin): void {
  const root = document.documentElement;
  root.style.setProperty('--tt-x', `${Math.round(origin.x)}px`);
  root.style.setProperty('--tt-y', `${Math.round(origin.y)}px`);
  root.style.setProperty('--tt-r', `${Math.round(origin.radius)}px`);
}

export function reducedMotion(): boolean {
  return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

function viewTransitionSupported(): boolean {
  return typeof (document as Document & { startViewTransition?: unknown }).startViewTransition === 'function';
}

/**
 * Expanding halo used when the View Transitions API is missing. The palette
 * changes underneath it immediately; the wash sells the direction of travel.
 */
function playFallbackWash(): void {
  const wash = document.createElement('div');
  wash.className = 'tt-wash';
  wash.setAttribute('aria-hidden', 'true');
  document.body.appendChild(wash);
  wash.addEventListener('animationend', () => wash.remove(), { once: true });
  // A tab that is not visible pauses animations, so animationend can arrive
  // long after the switch or never at all.
  setTimeout(() => wash.remove(), 900);
}

/**
 * Switch palettes, revealing the new one as a circle that grows out of the
 * button that was pressed.
 *
 * Resolves once the reveal is done so the caller can stop the icon's spin on
 * the same beat the page finishes repainting.
 */
export async function switchThemeMode(mode: ThemeMode, origin?: SpreadOrigin): Promise<void> {
  if (origin) setSpreadOrigin(origin);
  const animate = Boolean(origin) && viewTransitionSupported() && !reducedMotion();
  if (!animate) {
    applyThemeMode(mode);
    if (origin && !reducedMotion()) playFallbackWash();
    return;
  }
  const doc = document as Document & {
    startViewTransition: (callback: () => void) => { finished: Promise<void> };
  };
  const transition = doc.startViewTransition(() => applyThemeMode(mode));
  await transition.finished.catch(() => undefined);
}
