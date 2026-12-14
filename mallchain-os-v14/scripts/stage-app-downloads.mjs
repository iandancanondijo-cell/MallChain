#!/usr/bin/env node
/**
 * Publish the built app packages onto the site, with a manifest the running app
 * can compare itself against.
 *
 * Input : release/android/*.apk (produced by `npm run apk`)
 *         android/app/build.gradle (versionName / versionCode)
 * Output: dist/downloads/app/<name> plus a .sha256 beside it, and latest.json
 *
 * Kept out of `vite build` itself so the Capacitor fallback bundle (cap sync
 * copies dist) never embeds a copy of the previous APK.
 *
 * latest.json is written even when no APK is present, because the in-app update
 * check has to tell "this site publishes no Android package" apart from "the
 * manifest is missing" — a 404 would otherwise read as the first.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { buildReleaseManifest, readAndroidVersions } from './app-release-manifest.mjs';

const here = process.cwd();
const src = path.join(here, 'release', 'android');
const dist = path.join(here, 'dist');
const dest = path.join(dist, 'downloads', 'app');

function apksIn(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.apk'));
  } catch {
    return [];
  }
}

if (!fs.existsSync(path.join(dist, 'index.html'))) {
  console.error('[stage-app] dist/index.html is missing; run the web build first');
  process.exit(1);
}

let gradle = '';
try {
  gradle = fs.readFileSync(path.join(here, 'android', 'app', 'build.gradle'), 'utf8');
} catch {
  console.warn('[stage-app] android/app/build.gradle is missing; staging without an Android version');
}
const versions = readAndroidVersions(gradle);
const staged = [];

fs.mkdirSync(dest, { recursive: true });
for (const name of apksIn(src)) {
  const to = path.join(dest, name);
  fs.copyFileSync(path.join(src, name), to);
  const bytes = fs.readFileSync(to);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(`${to}.sha256`, `${sha256}  ${name}\n`);
  staged.push({ name, bytes: bytes.length, sha256 });
  console.log(`[stage-app] ${name} → dist/downloads/app (${bytes.length} bytes, sha256 ${sha256.slice(0, 16)}…)`);
}

const manifest = buildReleaseManifest({
  staged,
  android: versions,
  webVersion: JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8')).version,
});
if (staged.length && !manifest.android) {
  console.warn('[stage-app] APKs staged but none named mallchain-android.apk with a gradle version; the in-app check stays silent');
}

fs.writeFileSync(path.join(dest, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`[stage-app] latest.json → android ${manifest.android ? manifest.android.versionName : 'not published'} (web ${manifest.webVersion})`);
