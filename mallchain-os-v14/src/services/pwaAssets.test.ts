import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MANIFEST_PATH } from './appUpdate';
import { PRIMARY_APK, buildReleaseManifest, readAndroidVersions } from '../../scripts/app-release-manifest.mjs';

/**
 * The manifest is a contract with the browser, not a comment: a wrong icon path
 * only shows up as "not installable" in a Chrome install audit. These checks
 * keep the files, the sizes and the worker's safety rules in one place.
 *
 * Vitest runs from the package root; happy-dom replaces the global URL class,
 * so paths are built from the working directory rather than import.meta.url.
 */
const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');
const filePath = (path: string) => join(process.cwd(), path);

interface ManifestIcon {
  src: string;
  sizes: string;
  type: string;
  purpose?: string;
}

function pngSize(path: string): { width: number; height: number } {
  const bytes = readFileSync(filePath(path));
  expect(bytes.subarray(1, 4).toString('ascii')).toBe('PNG');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

describe('installable app assets', () => {
  const manifest = JSON.parse(read('public/manifest.webmanifest')) as {
    name: string;
    short_name: string;
    start_url: string;
    scope: string;
    display: string;
    background_color: string;
    theme_color: string;
    icons: ManifestIcon[];
  };

  it('declares a standalone app that starts at the dashboard route', () => {
    expect(manifest.name).toBe('Mallchain Network');
    expect(manifest.short_name).toBe('Mallchain');
    expect(manifest.start_url).toBe('./#/');
    expect(manifest.scope).toBe('./');
    expect(manifest.display).toBe('standalone');
  });

  it('ships the icon sizes the install prompt requires, plus a maskable one', () => {
    const sizes = manifest.icons.map((i) => `${i.sizes}:${i.purpose ?? 'any'}`);
    expect(sizes).toContain('192x192:any');
    expect(sizes).toContain('512x512:any');
    expect(sizes).toContain('512x512:maskable');

    for (const icon of manifest.icons) {
      const path = `public/${icon.src.replace('./', '')}`;
      expect(existsSync(filePath(path)), path).toBe(true);
      const [w, h] = icon.sizes.split('x').map(Number);
      expect(pngSize(path)).toEqual({ width: w, height: h });
    }
  });

  it('links the manifest and an Apple touch icon from the document', () => {
    const html = read('index.html');
    expect(html).toContain('rel="manifest" href="./manifest.webmanifest"');
    expect(html).toContain('rel="apple-touch-icon"');
    expect(pngSize('public/icons/apple-touch-icon.png')).toEqual({ width: 180, height: 180 });
  });

  it('keeps account and API traffic out of the offline cache', () => {
    const sw = read('public/sw.js');
    expect(sw).toContain("request.method !== 'GET'");
    expect(sw).toContain("url.pathname.includes('/api/')");
    expect(sw).toContain("url.pathname.includes('/socket.io')");
    expect(sw).toContain('SKIP_WAITING');
    // No never-cleaned caches: stale shells are deleted on activate.
    expect(sw).toContain('caches.delete(name)');
  });

  it('finishes an update on its own when nobody has the app open', () => {
    // The gap this closes: an installed PWA that is launched once a week should
    // not spend every launch showing an "update available" prompt. With no
    // window to interrupt, the new worker takes over during install.
    const install = /self\.addEventListener\('install'[\s\S]*?\n\}\);/.exec(read('public/sw.js'))?.[0] ?? '';
    expect(install).toContain("self.clients.matchAll({ type: 'window'");
    expect(install).toContain('includeUncontrolled: true');
    expect(install).toContain('if (watching.length === 0) await self.skipWaiting()');
    // A worker with someone looking must not swap the shell under them.
    expect(install).toContain('if (!self.registration.active) return');
    expect(install.indexOf('if (watching.length === 0)')).toBeGreaterThan(install.indexOf('matchAll'));
  });
});

describe('release manifest', () => {
  it('points the landing page at the package the generator stages', () => {
    const manifest = buildReleaseManifest({
      staged: [{ name: PRIMARY_APK, bytes: 25_165_824, sha256: 'a'.repeat(64) }],
      android: { versionName: '14.0.2', versionCode: 140002 },
      webVersion: '14.0.2',
    });

    expect(manifest.android?.url).toBe(`/downloads/app/${PRIMARY_APK}`);
    // The download section advertises the file the generator stages, so a rename
    // on either side shows up here instead of as a 404 for a customer.
    expect(read('src/pages/Landing.tsx')).toContain(`'${manifest.android!.url}'`);
    expect(manifest.schema).toBe(1);
    expect(manifest.webVersion).toBe('14.0.2');
  });

  it('writes latest.json exactly where the running app reads it from', () => {
    // The two ends of one contract held in two files: the staging script chooses a
    // directory under dist/, the client resolves MANIFEST_PATH against its own
    // base. Move either one and the in-app check quietly reports nothing published.
    const staging = read('scripts/stage-app-downloads.mjs');
    const dir = /const dest = path\.join\(dist,\s*(.+?)\);/.exec(staging)?.[1] ?? '';
    const from = dir.split(',').map((segment) => segment.trim().replace(/^'|'$/g, '')).join('/');
    expect(`${from}/latest.json`).toBe(MANIFEST_PATH);
    expect(staging).toContain("path.join(dest, 'latest.json')");
  });

  it('reads the Android versions out of the real gradle file', () => {
    const android = readAndroidVersions(read('android/app/build.gradle'));
    // Without this the staging script would silently publish `android: null`.
    expect(android).not.toBeNull();
    const version = JSON.parse(read('package.json')).version;
    expect(android!.versionName).toBe(version);
    const [major, minor, patch] = version.split('.').map(Number);
    expect(android!.versionCode).toBe(major * 10000 + minor * 100 + patch);
  });
});
