#!/usr/bin/env node
/**
 * Render the PWA and native app icons from the Mallchain mark.
 *
 * The full logo lives in public/mallchain.svg and the tab cut in
 * public/favicon.svg, but both carry their own rounded paper tile. Launcher
 * icons must be full-bleed squares: Android masks them to a circle or squircle,
 * and an inset tile leaves a visible gap at the edges. So the mark is
 * re-declared here without the tile and centred at a per-purpose scale.
 *
 * Three output sets:
 *   public/icons/  — the PWA icons referenced by manifest.webmanifest
 *   assets/        — the Capacitor source art that `capacitor-assets generate`
 *                    turns into the Android mipmaps and iOS app icon
 *   src-tauri/icons/ — the desktop shell icons, including the ICO container
 *
 * Run after changing the mark: npm run brand
 */
import sharp from 'sharp';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const PAPER = '#f6f3ec';
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'public', 'icons');
const NATIVE = path.join(ROOT, 'assets');

/**
 * The mark without its tile: the ink block, the Mallcoin, and the M.
 *
 * This is the small-size cut of the logo — the same silhouette as
 * public/mallchain.svg but without the connection spokes, which turn to mud
 * below about 48px. Icons are seen at 16-72px, so they all use this cut.
 */
const MARK = `
  <path d="M120 38 188 77v86l-68 39-68-39V77z" fill="#1c1b18"/>
  <circle cx="120" cy="116" r="54" fill="url(#icBronze)"/>
  <path d="M101 139V93l19 26 19-26v46" fill="none" stroke="${PAPER}" stroke-width="20" stroke-linejoin="round"/>`;

/**
 * `share` is how much of the canvas the mark takes. Maskable icons sit at 0.68
 * because Android keeps only the central 66dp of a 108dp canvas visible.
 * `tile: false` leaves the canvas transparent, which is what the adaptive-icon
 * foreground layer and the iOS "icon only" art need.
 */
function iconSvg(size, share, tile = true) {
  const off = (240 - 240 * share) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 240 240">
  <defs><linearGradient id="icBronze" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#a86400"/><stop offset="1" stop-color="#6f4804"/>
  </linearGradient></defs>
  ${tile ? `<rect width="240" height="240" fill="${PAPER}"/>` : ''}
  <g transform="translate(${off} ${off}) scale(${share})">${MARK}</g>
</svg>`;
}

/**
 * sharp scales SVG input by density/72, so the width in the markup is only a
 * starting point. Every render is resized to its exact pixel size afterwards.
 */
function render(size, share, tile) {
  return sharp(Buffer.from(iconSvg(size, share, tile)), { density: 300 }).resize(size, size).png();
}

const JOBS = [
  ['icon-192.png', 192, 0.86, true],
  ['icon-512.png', 512, 0.86, true],
  ['icon-maskable-512.png', 512, 0.68, true],
  ['apple-touch-icon.png', 180, 0.82, true],
];

for (const [name, size, share, tile] of JOBS) {
  await render(size, share, tile).toFile(path.join(OUT, name));
  console.log(`icons/${name} ${size}px, mark at ${share * 100}%`);
}

/**
 * Capacitor source art. The adaptive foreground is pre-inset by the launcher
 * (16.7% in ic_launcher.xml), so the mark has to start smaller than it does
 * for a plain square icon or its corners get clipped by the mask.
 */
const NATIVE_JOBS = [
  ['icon.png', 1024, 0.86, true],
  ['icon-only.png', 512, 0.86, false],
  ['icon-foreground.png', 1024, 0.62, false],
  ['splash.png', 2732, 0.3, true],
  ['splash-dark.png', 2732, 0.3, true],
];

for (const [name, size, share, tile] of NATIVE_JOBS) {
  await render(size, share, tile).toFile(path.join(NATIVE, name));
  console.log(`assets/${name} ${size}px, mark at ${share * 100}%`);
}

// icon-background.png is the flat layer behind the adaptive foreground. It is
// the same paper as the canvas, so the masked icon reads as one surface.
await sharp({ create: { width: 1024, height: 1024, channels: 3, background: PAPER } })
  .png()
  .toFile(path.join(NATIVE, 'icon-background.png'));
console.log('assets/icon-background.png 1024px, flat paper');

/**
 * Desktop shell (Tauri). `tauri icon` would normally do this from one master
 * PNG, but the CLI is not installed here, so the same fixed set of filenames
 * and sizes is rendered directly. icon.icns is left alone — it can only be
 * produced on macOS, and a macOS build regenerates it from icon.png anyway.
 */
const TAURI = path.join(ROOT, 'src-tauri', 'icons');
const TAURI_JOBS = [
  ['32x32.png', 32],
  ['64x64.png', 64],
  ['128x128.png', 128],
  ['128x128@2x.png', 256],
  ['icon.png', 512],
  ['StoreLogo.png', 50],
  ['Square30x30Logo.png', 30],
  ['Square44x44Logo.png', 44],
  ['Square71x71Logo.png', 71],
  ['Square89x89Logo.png', 89],
  ['Square107x107Logo.png', 107],
  ['Square142x142Logo.png', 142],
  ['Square150x150Logo.png', 150],
  ['Square284x284Logo.png', 284],
  ['Square310x310Logo.png', 310],
];

for (const [name, size] of TAURI_JOBS) {
  await render(size, 0.86, true).toFile(path.join(TAURI, name));
}
/**
 * Pack rendered PNGs into an ICO container. Windows accepts PNG-encoded image
 * data inside an ICO (Vista and later), which keeps the alpha channel and
 * avoids a BMP conversion step. sharp writes the .ico extension as plain PNG,
 * so the container is assembled here.
 */
function ico(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);

  let offset = header.length + images.length * 16;
  const entries = images.map((image) => {
    const entry = Buffer.alloc(16);
    const edge = image.size >= 256 ? 0 : image.size; // 0 means 256px
    entry.writeUInt8(edge, 0);
    entry.writeUInt8(edge, 1);
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // colour depth
    entry.writeUInt32LE(image.buf.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += image.buf.length;
    return entry;
  });

  return Buffer.concat([header, ...entries, ...images.map((image) => image.buf)]);
}

const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const icoImages = [];
for (const size of ICO_SIZES) {
  const buf = await render(size, 0.86, true).toBuffer();
  icoImages.push({ size, buf });
}
await writeFile(path.join(TAURI, 'icon.ico'), ico(icoImages));
console.log(`src-tauri/icons ${TAURI_JOBS.length} png + icon.ico`);
