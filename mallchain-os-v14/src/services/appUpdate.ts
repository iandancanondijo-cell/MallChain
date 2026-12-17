/**
 * "Is the app package I am running the one this site publishes?"
 *
 * The web bundle updates itself: the service worker refetches index.html from the
 * network, so a reload always lands on the current build (see services/pwa.ts).
 * An installed Android package cannot do that by reloading its WebView — the APK
 * is a file on the phone. A shell that registers the native AppUpdater plugin
 * downloads the published package inside the app and hands it to Android's
 * package installer as an update of the installed package, which keeps the
 * app's data and sign-in. A shell too old to have the plugin falls back to an
 * ordinary download link.
 *
 * This module reads the published release (`/downloads/app/latest.json`, written
 * by scripts/stage-app-downloads.mjs) and compares it with the running package.
 */

import { platform } from './platform';
import { APP_VERSION } from './appVersion';
import {
  AppUpdater,
  type AppDownloadProgress,
  type AppUpdaterStatus,
} from './nativeAppUpdater';

export interface AndroidRelease {
  versionName: string;
  versionCode: number;
  file: string;
  /** Site-relative path, e.g. `/downloads/app/mallchain-android.apk`. */
  url: string;
  bytes: number;
  sha256: string;
}

export interface ReleaseManifest {
  schema: number;
  updatedAt: string;
  webVersion: string;
  android: AndroidRelease | null;
}

export type AppUpdateState =
  | 'checking'
  /** The running package is older than the published one. */
  | 'available'
  /** The running package is the published one. */
  | 'current'
  /** A package is published, but this surface has no installed version to compare. */
  | 'release'
  /** The manifest answered and there is no Android package. */
  | 'none'
  /** The manifest could not be read. */
  | 'unreachable';

export interface AppUpdateReport {
  state: AppUpdateState;
  /** versionName of the installed APK, when this is an installed Android app. */
  installedVersion: string | null;
  installedCode: number | null;
  release: AndroidRelease | null;
  /** Version of the web build this page is running. */
  webVersion: string;
  manifestWebVersion: string | null;
  updatedAt: string | null;
  /** Absolute href for the package, ready to hand to a link. */
  downloadUrl: string | null;
  checkedAt: number;
}

/**
 * Where the release list is published, relative to the app's own origin.
 *
 * Exported because `scripts/app-release-manifest.mjs` writes this file into
 * `dist/` and the landing page hands out the package it points at; all three
 * have to agree, and a mismatch is invisible until somebody's phone stops
 * offering the update.
 */
export const MANIFEST_PATH = 'downloads/app/latest.json';
/** A release is announced at most once a day; a stale answer is not worth a request per mount. */
const TTL_MS = 6 * 60 * 60 * 1000;

const IDLE: AppUpdateReport = {
  state: 'checking',
  installedVersion: null,
  installedCode: null,
  release: null,
  webVersion: APP_VERSION,
  manifestWebVersion: null,
  updatedAt: null,
  downloadUrl: null,
  checkedAt: 0,
};

let cached: AppUpdateReport | null = null;
let inFlight: Promise<AppUpdateReport> | null = null;

export function getAppUpdateReport(): AppUpdateReport | null {
  return cached;
}

/** Forget the answer — what the Settings "Check now" control does first. */
export function resetAppUpdate(): void {
  cached = null;
  inFlight = null;
}

/**
 * Only a manifest whose android block is complete counts as a reading. A half
 * file must land in `unreachable`, not in `none`: the two say opposite things to
 * a user, and the difference is whether the site has a package for them.
 */
export function parseReleaseManifest(raw: unknown): ReleaseManifest | null {
  if (!raw || typeof raw !== 'object') return null;
  const doc = raw as Partial<ReleaseManifest>;
  if (doc.schema !== 1 || typeof doc.updatedAt !== 'string' || typeof doc.webVersion !== 'string') return null;
  if (doc.android === null) return { schema: 1, updatedAt: doc.updatedAt, webVersion: doc.webVersion, android: null };
  const a = doc.android as Partial<AndroidRelease> | undefined | null;
  if (!a) return null;
  if (
    typeof a.versionName !== 'string'
    || !Number.isFinite(Number(a.versionCode))
    || typeof a.file !== 'string'
    || typeof a.url !== 'string'
    || !Number.isFinite(Number(a.bytes))
    || typeof a.sha256 !== 'string'
  ) {
    return null;
  }
  return {
    schema: 1,
    updatedAt: doc.updatedAt,
    webVersion: doc.webVersion,
    android: {
      versionName: a.versionName,
      versionCode: Number(a.versionCode),
      file: a.file,
      url: a.url,
      bytes: Number(a.bytes),
      sha256: a.sha256,
    },
  };
}

/** "14.0.2" is newer than "14.0.1"; unknown shapes are not newer than anything. */
export function versionNameIsNewer(candidate: string, current: string): boolean {
  const a = candidate.split('.').map((n) => Number.parseInt(n, 10));
  const b = current.split('.').map((n) => Number.parseInt(n, 10));
  if (a.some(Number.isNaN) || b.some(Number.isNaN)) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const left = a[i] ?? 0;
    const right = b[i] ?? 0;
    if (left !== right) return left > right;
  }
  return false;
}

/**
 * The installed package's own identity, from the shell. Null anywhere else, and
 * null if the plugin is missing — a web build must never guess an APK version.
 */
async function installedPackageInfo(): Promise<{ version: string; code: number | null } | null> {
  if (platform.kind !== 'capacitor-android') return null;
  try {
    const { App } = await import('@capacitor/app');
    const info = await App.getInfo();
    const code = Number.parseInt(info.build, 10);
    return { version: info.version, code: Number.isFinite(code) ? code : null };
  } catch (error) {
    console.warn('[appUpdate] The installed package version could not be read:', error);
    return null;
  }
}

function report(
  state: AppUpdateState,
  parts: Partial<AppUpdateReport> = {},
): AppUpdateReport {
  return { ...IDLE, state, checkedAt: Date.now(), ...parts };
}

/**
 * Read the published release and compare. Concurrent mounts share one request;
 * a settled answer is reused for `TTL_MS` unless `refresh` is passed.
 */
export async function checkAppUpdate(refresh = false): Promise<AppUpdateReport> {
  if (!refresh && cached && Date.now() - cached.checkedAt < TTL_MS) return cached;
  if (!refresh && inFlight) return inFlight;

  inFlight = (async () => {
    try {
      const url = new URL(MANIFEST_PATH, document.baseURI);
      url.searchParams.set('t', String(Date.now()));
      const res = await fetch(url.href, { cache: 'no-store', credentials: 'omit' });
      if (!res.ok) return (cached = report('unreachable'));
      const manifest = parseReleaseManifest(await res.json());
      if (!manifest) return (cached = report('unreachable'));
      if (!manifest.android) return (cached = report('none', { manifestWebVersion: manifest.webVersion, updatedAt: manifest.updatedAt }));

      const release = manifest.android;
      const installed = await installedPackageInfo();
      const base: Partial<AppUpdateReport> = {
        installedVersion: installed?.version ?? null,
        installedCode: installed?.code ?? null,
        release,
        manifestWebVersion: manifest.webVersion,
        updatedAt: manifest.updatedAt,
        downloadUrl: new URL(release.url, document.baseURI).href,
      };

      if (!installed) return (cached = report('release', base));

      // versionCode is the authority when both sides have it: it is the single
      // integer the build script guarantees only increases. A shell old enough to
      // report no build number falls back to comparing the version names.
      const behind = installed.code !== null
        ? release.versionCode > installed.code
        : versionNameIsNewer(release.versionName, installed.version);
      return (cached = report(behind ? 'available' : 'current', base));
    } catch (error) {
      console.warn('[appUpdate] Release manifest read failed:', error);
      return (cached = report('unreachable'));
    } finally {
      inFlight = null;
    }
  })();

  return inFlight;
}

/** The Android package is only worth stating to someone who could install it. */
export function appUpdateCheckApplies(): boolean {
  return platform.os === 'android';
}

export function formatPackageSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  const mb = bytes / (1024 * 1024);
  return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

export interface InPlaceUpdateProgress {
  percent: number;
  received: number;
  total: number;
}

export type InPlaceUpdateOutcome =
  /** The downloaded package is verified and Android's installer prompt is opening. */
  | { status: 'installing'; versionName: string }
  /** Android has not been allowed to install updates from Mallchain yet. */
  | { status: 'permission_required' }
  | { status: 'busy' }
  /** The running package is already the published one. */
  | { status: 'up_to_date' }
  /** This shell has no native updater (an older installed build, or the web). */
  | { status: 'unavailable' }
  | { status: 'error'; message: string };

/** Native updater status, or null outside an installed Android shell with the plugin. */
export async function getAppUpdaterStatus(): Promise<AppUpdaterStatus | null> {
  if (platform.kind !== 'capacitor-android') return null;
  try {
    return await AppUpdater.getStatus();
  } catch {
    return null;
  }
}

/** Open Android's "install unknown apps" screen for Mallchain. */
export async function openInstallPermission(): Promise<boolean> {
  if (platform.kind !== 'capacitor-android') return false;
  try {
    await AppUpdater.openInstallSettings();
    return true;
  } catch (error) {
    console.warn('[appUpdate] Install-permission screen was unavailable:', error);
    return false;
  }
}

/**
 * Download the published package inside the app and ask Android to install it
 * over the running package. Resolves only once the native side has committed
 * the install session (or explained why it could not); it never claims the
 * update finished, because Android shows its own confirmation and restarts the
 * app after installing.
 */
export async function updateInstalledApp(
  release: AndroidRelease,
  onProgress?: (progress: InPlaceUpdateProgress) => void,
): Promise<InPlaceUpdateOutcome> {
  if (platform.kind !== 'capacitor-android') return { status: 'unavailable' };
  let listener: { remove: () => Promise<void> } | null = null;
  try {
    const url = new URL(release.url, document.baseURI).href;
    if (onProgress) {
      listener = await AppUpdater.addListener('downloadProgress', (event: AppDownloadProgress) => {
        onProgress({ percent: event.percent, received: event.received, total: event.total });
      });
    }
    const result = await AppUpdater.downloadAndInstall({
      url,
      sha256: release.sha256,
      versionCode: release.versionCode,
      versionName: release.versionName,
    });
    switch (result.status) {
      case 'installing':
        return { status: 'installing', versionName: result.versionName ?? release.versionName };
      case 'permission_required':
        return { status: 'permission_required' };
      case 'busy':
        return { status: 'busy' };
      case 'up_to_date':
        return { status: 'up_to_date' };
      case 'error':
        return { status: 'error', message: result.message ?? 'The update could not be applied' };
      default:
        return { status: 'error', message: 'The updater returned an unexpected answer' };
    }
  } catch (error) {
    console.warn('[appUpdate] This installed build cannot apply updates in place:', error);
    return { status: 'unavailable' };
  } finally {
    if (listener) {
      try {
        await listener.remove();
      } catch {
        // The listener belongs to the page lifetime; failing to remove it is harmless.
      }
    }
  }
}
