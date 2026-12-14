/**
 * Installable-app support for the web build.
 *
 * One product runs in three containers: the browser tab / installed PWA, the
 * Capacitor shells and the Tauri shells. This module owns the browser-only
 * half — manifest registration, the service worker lifecycle and the install
 * prompt — and stays inert everywhere else:
 *
 *  - Native shells load the same HTTPS origin, so they are already "installed";
 *    asking them to install a PWA would be nonsense, and no worker is registered
 *    inside them.
 *  - Development servers do not serve the hashed production shell, and a
 *    service worker there would cache Vite modules across HMR reloads.
 *
 * An installed PWA is the exception to "inert": it registers nothing (the tab it
 * was installed from already did, and a registration belongs to the origin rather
 * than the window) but it adopts that registration — the installed window is
 * precisely where an update has to be noticed and applied. See
 * adoptExistingRegistration.
 *
 * Nothing here touches wallet keys or account storage; the worker only caches
 * the public shell (see public/sw.js).
 */

import { platform } from './platform';

export interface PwaState {
  /** A browser with service-worker support is running this build. */
  supported: boolean;
  /** Already running from an installed icon (display-mode: standalone). */
  installed: boolean;
  /** The browser fired `beforeinstallprompt` and we hold the prompt. */
  canInstall: boolean;
  /** A new build is installed and waiting; reload applies it. */
  updateReady: boolean;
  /** A worker is controlling this page, so the shell is cached for offline. */
  offlineReady: boolean;
}

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

type Listener = () => void;

const SERVICE_WORKER_URL = 'sw.js';
const UPDATE_CHECK_INTERVAL = 30 * 60 * 1000;

let state: PwaState = {
  supported: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
  installed: platform.standalone || platform.native,
  canInstall: false,
  updateReady: false,
  offlineReady: typeof navigator !== 'undefined' && 'serviceWorker' in navigator && Boolean(navigator.serviceWorker.controller),
};

let installPrompt: BeforeInstallPromptEvent | null = null;
let registration: ServiceWorkerRegistration | null = null;
let started = false;
let reloading = false;
let lastUpdateCheck = 0;
let updateTimer: ReturnType<typeof setInterval> | null = null;

const listeners = new Set<Listener>();

function setState(patch: Partial<PwaState>): void {
  const next = { ...state, ...patch };
  if (
    next.supported === state.supported
    && next.installed === state.installed
    && next.canInstall === state.canInstall
    && next.updateReady === state.updateReady
    && next.offlineReady === state.offlineReady
  ) {
    return;
  }
  state = next;
  for (const listener of listeners) listener();
}

export function getPwaState(): PwaState {
  return state;
}

export function subscribePwa(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** True when the service worker may be registered for this build. */
function shouldRegister(): boolean {
  if (!state.supported || platform.native || platform.standalone) return false;
  // Production only: the dev server serves unhashed module graphs.
  if (import.meta.env.PROD) return true;
  return typeof localStorage !== 'undefined' && localStorage.getItem('mallchain_sw_dev') === '1';
}

function onUpdateFound(worker: ServiceWorker | null): void {
  if (!worker) return;
  worker.addEventListener('statechange', () => {
    // An installed worker with an existing controller is a *new* build.
    if (worker.state === 'installed' && navigator.serviceWorker.controller) {
      setState({ updateReady: true });
    }
  });
}

/** Point this module at a registration and start reporting what it is doing. */
function attach(next: ServiceWorkerRegistration): void {
  registration = next;
  if (next.waiting && navigator.serviceWorker.controller) setState({ updateReady: true });
  next.addEventListener('updatefound', () => onUpdateFound(next.installing ?? null));
  // An update may already be installing from another window on this origin.
  if (next.installing) onUpdateFound(next.installing);
}

async function register(): Promise<void> {
  try {
    const url = new URL(SERVICE_WORKER_URL, document.baseURI);
    attach(await navigator.serviceWorker.register(url, { scope: './' }));
  } catch (error) {
    console.warn('[pwa] Service worker registration failed; the app still runs online.', error);
  }
}

/**
 * Adopt the registration this origin already has instead of creating one.
 *
 * An installed app opens in its own window, but a service worker belongs to the
 * origin, so the registration made by the tab it was installed from is already
 * updating it. Without adopting that registration the installed window has no
 * reading of its own: the update banner never appears, and Reload would fetch the
 * page again while the new build stayed waiting underneath it.
 */
async function adoptExistingRegistration(): Promise<void> {
  try {
    const existing = await navigator.serviceWorker.getRegistration();
    if (existing && !registration) attach(existing);
  } catch {
    // Nothing to adopt on this origin yet — the browser's own checks still run.
  }
}

/** Ask the worker once for a newer build, at most every UPDATE_CHECK_INTERVAL. */
function pollForShellUpdate(): void {
  if (!registration) return;
  const now = Date.now();
  if (now - lastUpdateCheck < UPDATE_CHECK_INTERVAL) return;
  lastUpdateCheck = now;
  registration.update().catch(() => {});
}

/**
 * Ask for a newer build right now, ignoring the throttle. Resolves with whether
 * one is waiting, which is what the Settings row needs to answer a manual check.
 */
export async function checkShellUpdate(): Promise<boolean> {
  if (!registration) await adoptExistingRegistration();
  if (!registration) return false;
  lastUpdateCheck = Date.now();
  try {
    await registration.update();
  } catch {
    // A failed check leaves whatever is already known standing.
  }
  return Boolean(registration.waiting) || state.updateReady;
}

/**
 * Attach install/update listeners and register the shell worker. Safe to call
 * more than once; later calls are ignored. Call before the first render so an
 * early `beforeinstallprompt` is not lost.
 */
export function initPwa(): void {
  if (started || typeof window === 'undefined') return;
  started = true;

  window.addEventListener('beforeinstallprompt', (event) => {
    // Keep the browser's mini-infobar out of the way; Settings owns the
    // install invitation, with real copy about what gets installed.
    event.preventDefault();
    installPrompt = event as BeforeInstallPromptEvent;
    setState({ canInstall: true });
  });

  window.addEventListener('appinstalled', () => {
    installPrompt = null;
    setState({ canInstall: false, installed: true });
  });

  if (!state.supported) return;

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    setState({ offlineReady: true });
    if (!reloading) return;
    reloading = false;
    window.location.reload();
  });

  if (navigator.serviceWorker.controller) setState({ offlineReady: true });
  if (shouldRegister()) void register();
  else if (!platform.native) void adoptExistingRegistration();

  // Long-lived windows rarely navigate and may never lose focus, so the check is
  // timed as well as tied to the app coming back to the foreground. A build that
  // was published while the app sat open would otherwise wait for a restart.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (!registration && !platform.native) void adoptExistingRegistration();
    pollForShellUpdate();
  });
  if (!platform.native) updateTimer = setInterval(pollForShellUpdate, UPDATE_CHECK_INTERVAL);
}

/** Show the browser install prompt. Resolves true when the user accepted. */
export async function promptInstall(): Promise<boolean> {
  if (!installPrompt) return false;
  const event = installPrompt;
  try {
    await event.prompt();
    const choice = await event.userChoice;
    if (choice.outcome === 'accepted') {
      installPrompt = null;
      setState({ canInstall: false });
      return true;
    }
    return false;
  } catch (error) {
    console.warn('[pwa] Install prompt failed:', error);
    return false;
  }
}

/** Activate the waiting build and reload once it controls this page. */
export function applyUpdate(): void {
  if (!registration || !registration.waiting) {
    window.location.reload();
    return;
  }
  reloading = true;
  registration.waiting.postMessage({ type: 'SKIP_WAITING' });
  // If controllerchange never arrives (e.g. the worker was already active),
  // reload anyway rather than leaving the banner stuck.
  window.setTimeout(() => {
    if (reloading) {
      reloading = false;
      window.location.reload();
    }
  }, 4000);
}

/** Test seam: reset module state between cases. */
export function __resetPwaForTests(): void {
  state = {
    supported: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
    installed: platform.standalone || platform.native,
    canInstall: false,
    updateReady: false,
    offlineReady: false,
  };
  installPrompt = null;
  registration = null;
  started = false;
  reloading = false;
  lastUpdateCheck = 0;
  if (updateTimer !== null) clearInterval(updateTimer);
  updateTimer = null;
  listeners.clear();
}
