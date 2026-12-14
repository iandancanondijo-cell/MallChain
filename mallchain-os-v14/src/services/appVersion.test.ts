import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { APP_VERSION } from './appVersion';

/**
 * The version is one number stated in several build files, and an update check is
 * only worth running if they agree: a manifest stamped from a different source than
 * the package the phone installed will tell someone they are current when they are
 * a version behind.
 *
 * `APP_VERSION` is inlined from package.json by vite.config.ts, so this also proves
 * the define reaches the code (and fails loudly if it ever stops being defined).
 */
const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');
const pkg = JSON.parse(read('package.json')).version as string;

describe('app version source of truth', () => {
  it('is the package version, inlined at build time', () => {
    expect(pkg).toMatch(/^\d+\.\d+\.\d+$/);
    expect(APP_VERSION).toBe(pkg);
  });

  it('matches the Android package the site publishes', () => {
    const gradle = read('android/app/build.gradle');
    const versionName = /versionName\s+"([^"]+)"/.exec(gradle)?.[1];
    const versionCode = /versionCode\s+(\d+)/.exec(gradle)?.[1];
    expect(versionName).toBe(pkg);
    // The scheme documented next to the field: major*10000 + minor*100 + patch.
    const [major, minor, patch] = pkg.split('.').map(Number);
    expect(Number(versionCode)).toBe(major * 10000 + minor * 100 + patch);
  });

  it('matches both desktop shell stamps', () => {
    const tauriConf = JSON.parse(read('src-tauri/tauri.conf.json')).version as string;
    const cargo = /^\s*version\s*=\s*"([^"]+)"/m.exec(read('src-tauri/Cargo.toml'))?.[1];
    expect(tauriConf).toBe(pkg);
    expect(cargo).toBe(pkg);
  });

  it('is not restated as a literal anywhere the app reads it', () => {
    const landing = read('src/pages/Landing.tsx');
    expect(landing).toContain("import { APP_VERSION } from '../services/appVersion'");
    expect(landing).not.toMatch(/const APP_VERSION\s*=/);
  });
});
