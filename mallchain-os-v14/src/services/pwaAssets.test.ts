import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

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
});
