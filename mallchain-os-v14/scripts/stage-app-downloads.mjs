#!/usr/bin/env node
/**
 * Copy built app packages into the site so the landing page's download links
 * resolve on the deployed origin.
 *
 * Input : release/android/*.apk (produced by `cd android && ./gradlew assembleRelease`)
 * Output: dist/downloads/app/<name> plus a .sha256 beside it and latest.json
 *
 * Kept out of `vite build` itself so the Capacitor fallback bundle (cap sync
 * copies dist) never embeds a copy of the previous APK.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const here = process.cwd();
const src = path.join(here, 'release', 'android');
const dest = path.join(here, 'dist', 'downloads', 'app');

function apksIn(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.apk'));
  } catch {
    return [];
  }
}

const apks = apksIn(src);
if (apks.length === 0) {
  console.log(`[stage-app] no APK found in ${path.relative(here, src)} — nothing staged`);
  process.exit(0);
}
if (!fs.existsSync(path.join(here, 'dist', 'index.html'))) {
  console.error('[stage-app] dist/index.html is missing; run the web build first');
  process.exit(1);
}

fs.mkdirSync(dest, { recursive: true });
const latest = [];

for (const name of apks) {
  const from = path.join(src, name);
  const to = path.join(dest, name);
  fs.copyFileSync(from, to);
  const bytes = fs.readFileSync(to);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(`${to}.sha256`, `${sha256}  ${name}\n`);
  latest.push({ name, bytes: bytes.length, sha256 });
  console.log(`[stage-app] ${name} → dist/downloads/app (${bytes.length} bytes, sha256 ${sha256.slice(0, 16)}…)`);
}

const manifest = {
  updatedAt: new Date().toISOString(),
  packages: latest,
};
fs.writeFileSync(path.join(dest, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
