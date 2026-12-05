#!/usr/bin/env node
/**
 * Announce the public Mallchain URLs to IndexNow (Bing, Yandex, Seznam, Naver).
 *
 * Google does not use IndexNow; it discovers the site through the sitemap and
 * Search Console instead. Run this AFTER the new build is deployed, because the
 * key file must already be reachable at the site root:
 *
 *   node scripts/indexnow-ping.mjs
 *
 * The key is the stem of public/<key>.txt. Override the host with
 * INDEXNOW_HOST=https://staging.example node scripts/indexnow-ping.mjs.
 */

import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const host = (process.env.INDEXNOW_HOST || 'https://mallchain.network').replace(/\/$/, '');
const urls = [
  `${host}/`,
  `${host}/mallcoin/`,
  `${host}/mallpoints/`,
];

const publicDir = path.join(root, 'public');
const keyFiles = (await readdir(publicDir)).filter((f) => /^[0-9a-f]{32}\.txt$/.test(f));
if (keyFiles.length !== 1) {
  console.error(`Expected exactly one IndexNow key file in public/, found ${keyFiles.length}.`);
  process.exit(1);
}
const key = keyFiles[0].replace(/\.txt$/, '');
const served = (await readFile(path.join(publicDir, keyFiles[0]), 'utf8')).trim();
if (served !== key) {
  console.error('The key file content does not match its own filename.');
  process.exit(1);
}

// The key file has to be live before the ping makes sense.
const keyUrl = `${host}/${key}.txt`;
const probe = await fetch(keyUrl, { method: 'GET' }).catch((err) => ({ ok: false, status: err.message }));
if (!probe.ok) {
  console.error(`Key file not reachable at ${keyUrl} (${probe.status}). Deploy the build first.`);
  process.exit(2);
}

const body = {
  host: new URL(host).host,
  key,
  keyLocation: keyUrl,
  urlList: urls,
};
const res = await fetch('https://api.indexnow.org/indexnow', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json; charset=utf-8' },
  body: JSON.stringify(body),
});
console.log(`IndexNow responded ${res.status} ${res.statusText || ''}`.trim());
if (!res.ok && res.status !== 202) {
  console.error(await res.text().catch(() => ''));
  process.exit(3);
}
console.log(`Submitted ${urls.length} URLs for ${body.host}.`);
