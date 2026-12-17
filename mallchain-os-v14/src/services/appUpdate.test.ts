import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildReleaseManifest, readAndroidVersions } from '../../scripts/app-release-manifest.mjs';
import {
  appUpdateCheckApplies,
  checkAppUpdate,
  formatPackageSize,
  getAppUpdaterStatus,
  openInstallPermission,
  parseReleaseManifest,
  resetAppUpdate,
  updateInstalledApp,
  versionNameIsNewer,
} from './appUpdate';
import { platform } from './platform';

vi.mock('./platform', () => ({
  platform: { kind: 'web', os: 'android', native: false, standalone: false, formFactor: 'mobile', capabilities: {} },
}));

vi.mock('@capacitor/app', () => ({
  App: { getInfo: vi.fn(async () => ({ name: 'Mallchain', id: 'network.mallchain.app', version: '14.0.1', build: '140001' })) },
}));

const nativeUpdater = vi.hoisted(() => ({
  getStatus: vi.fn(),
  openInstallSettings: vi.fn(),
  downloadAndInstall: vi.fn(),
  addListener: vi.fn(),
}));

vi.mock('./nativeAppUpdater', () => ({ AppUpdater: nativeUpdater }));

const gradle = `android {
    defaultConfig {
        versionCode 140001
        versionName "14.0.1"
    }
}`;

function manifest(overrides = {}) {
  return buildReleaseManifest({
    staged: [{ name: 'mallchain-android.apk', bytes: 25_165_824, sha256: 'a'.repeat(64) }],
    android: readAndroidVersions(gradle),
    webVersion: '14.0.1',
    ...overrides,
  });
}

function respondWith(body: unknown, ok = true) {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok,
    status: ok ? 200 : 404,
    json: async () => body,
  })));
}

beforeEach(() => {
  resetAppUpdate();
  platform.kind = 'web';
  platform.os = 'android';
  nativeUpdater.getStatus.mockReset();
  nativeUpdater.openInstallSettings.mockReset();
  nativeUpdater.downloadAndInstall.mockReset();
  nativeUpdater.addListener.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('release manifest contract', () => {
  it('reads back what the staging script writes', () => {
    const parsed = parseReleaseManifest(manifest());
    expect(parsed).not.toBeNull();
    expect(parsed!.android).toMatchObject({ versionName: '14.0.1', versionCode: 140001, file: 'mallchain-android.apk' });
  });

  it('treats a half-written manifest as unreadable, not as "no package"', () => {
    const broken = { ...manifest(), android: { versionName: '14.0.2' } };
    expect(parseReleaseManifest(broken)).toBeNull();
    expect(parseReleaseManifest(null)).toBeNull();
    expect(parseReleaseManifest({ schema: 2, updatedAt: 'x', webVersion: '1' })).toBeNull();
  });

  it('accepts a site with no published package', () => {
    const parsed = parseReleaseManifest(buildReleaseManifest({ staged: [], android: null, webVersion: '14.0.1' }));
    expect(parsed).toEqual({ schema: 1, updatedAt: parsed!.updatedAt, webVersion: '14.0.1', android: null });
  });

  it('compares dotted versions by part, not by string', () => {
    expect(versionNameIsNewer('14.10.0', '14.9.9')).toBe(true);
    expect(versionNameIsNewer('14.0.2', '14.0.10')).toBe(false);
    expect(versionNameIsNewer('14.0.1', '14.0.1')).toBe(false);
    expect(versionNameIsNewer('14.0.1-rc1', '14.0.2')).toBe(false);
  });
});

describe('checkAppUpdate', () => {
  it('reads the installed package and says it is current when the codes match', async () => {
    platform.kind = 'capacitor-android';
    respondWith(manifest());
    const report = await checkAppUpdate();
    expect(report.state).toBe('current');
    expect(report.installedCode).toBe(140001);
    expect(report.downloadUrl).toBe(`${document.baseURI}downloads/app/mallchain-android.apk`);
  });

  it('reports an update when a newer package is published', async () => {
    platform.kind = 'capacitor-android';
    const { App } = await import('@capacitor/app');
    vi.mocked(App.getInfo).mockResolvedValueOnce({ name: 'Mallchain', id: 'network.mallchain.app', version: '14.0.0', build: '140000' });
    respondWith(manifest());
    const report = await checkAppUpdate();
    expect(report.state).toBe('available');
    expect(report.installedVersion).toBe('14.0.0');
    expect(report.release!.versionName).toBe('14.0.1');
  });

  it('never claims currency for a surface that has no installed package', async () => {
    platform.kind = 'web';
    respondWith(manifest());
    expect((await checkAppUpdate()).state).toBe('release');
  });

  it('says so when the site publishes no package', async () => {
    respondWith(buildReleaseManifest({ staged: [], android: null, webVersion: '14.0.1' }));
    expect((await checkAppUpdate()).state).toBe('none');
  });

  it('reads as unreachable rather than "nothing published" when the fetch fails', async () => {
    respondWith({}, false);
    expect((await checkAppUpdate()).state).toBe('unreachable');
    resetAppUpdate();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    expect((await checkAppUpdate()).state).toBe('unreachable');
  });

  it('reuses one answer for later mounts instead of refetching per screen', async () => {
    respondWith(manifest());
    await checkAppUpdate();
    await checkAppUpdate();
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
    await checkAppUpdate(true);
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(2);
  });

  it('only offers the check where an Android package could be installed', () => {
    platform.os = 'android';
    expect(appUpdateCheckApplies()).toBe(true);
    platform.os = 'macos';
    expect(appUpdateCheckApplies()).toBe(false);
  });
});

describe('formatPackageSize', () => {
  it('states a package in the unit a person downloads in', () => {
    expect(formatPackageSize(25_165_824)).toBe('24 MB');
    expect(formatPackageSize(1_572_864)).toBe('1.5 MB');
    expect(formatPackageSize(0)).toBe('—');
  });
});

describe('in-place update bridge', () => {
  const release = {
    versionName: '14.0.2',
    versionCode: 140002,
    file: 'mallchain-android.apk',
    url: '/downloads/app/mallchain-android.apk',
    bytes: 25_165_824,
    sha256: 'b'.repeat(64),
  };

  it('hands the verified package details to the native updater and forwards progress', async () => {
    platform.kind = 'capacitor-android';
    const remove = vi.fn(async () => {});
    let listener: ((progress: { percent: number; received: number; total: number }) => void) | null = null;
    nativeUpdater.addListener.mockImplementation(async (_event: string, cb: typeof listener) => {
      listener = cb;
      return { remove };
    });
    nativeUpdater.downloadAndInstall.mockResolvedValue({ status: 'installing', versionName: '14.0.2' });
    const seen: number[] = [];

    const outcome = await updateInstalledApp(release, (progress) => seen.push(progress.percent));
    listener!({ percent: 40, received: 10, total: 25 });

    expect(nativeUpdater.downloadAndInstall).toHaveBeenCalledWith({
      url: new URL(release.url, document.baseURI).href,
      sha256: release.sha256,
      versionCode: 140002,
      versionName: '14.0.2',
    });
    expect(outcome).toEqual({ status: 'installing', versionName: '14.0.2' });
    expect(seen).toEqual([40]);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('surfaces permission, busy and error answers without inventing success', async () => {
    platform.kind = 'capacitor-android';
    nativeUpdater.addListener.mockResolvedValue({ remove: vi.fn(async () => {}) });

    nativeUpdater.downloadAndInstall.mockResolvedValueOnce({ status: 'permission_required' });
    expect(await updateInstalledApp(release)).toEqual({ status: 'permission_required' });

    nativeUpdater.downloadAndInstall.mockResolvedValueOnce({ status: 'busy' });
    expect(await updateInstalledApp(release)).toEqual({ status: 'busy' });

    nativeUpdater.downloadAndInstall.mockResolvedValueOnce({ status: 'error', message: 'Checksum mismatch' });
    expect(await updateInstalledApp(release)).toEqual({ status: 'error', message: 'Checksum mismatch' });
  });

  it('treats a shell that does not implement the plugin as unavailable', async () => {
    platform.kind = 'capacitor-android';
    const remove = vi.fn(async () => {});
    nativeUpdater.addListener.mockResolvedValue({ remove });
    nativeUpdater.downloadAndInstall.mockRejectedValue(new Error('AppUpdater plugin is not implemented on android'));
    expect(await updateInstalledApp(release, () => {})).toEqual({ status: 'unavailable' });
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('treats a shell with no plugin listener support as unavailable before downloading', async () => {
    platform.kind = 'capacitor-android';
    nativeUpdater.addListener.mockRejectedValue(new Error('not implemented'));
    expect(await updateInstalledApp(release, () => {})).toEqual({ status: 'unavailable' });
    expect(nativeUpdater.downloadAndInstall).not.toHaveBeenCalled();
  });

  it('does nothing on the web and reads native status only on Android', async () => {
    expect(await updateInstalledApp(release)).toEqual({ status: 'unavailable' });
    expect(await getAppUpdaterStatus()).toBeNull();
    expect(await openInstallPermission()).toBe(false);

    platform.kind = 'capacitor-android';
    nativeUpdater.getStatus.mockResolvedValue({ supported: true, packageName: 'network.mallchain.app', canInstallPackages: false });
    expect(await getAppUpdaterStatus()).toMatchObject({ canInstallPackages: false });
    nativeUpdater.openInstallSettings.mockResolvedValue(undefined);
    expect(await openInstallPermission()).toBe(true);
    expect(nativeUpdater.openInstallSettings).toHaveBeenCalledTimes(1);
  });
});
