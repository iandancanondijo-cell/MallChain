/**
 * The canonical bytes behind a listing's on-chain content hash.
 *
 * x/marketplace stores an opaque 64-hex `content_hash` on every listing
 * (proto/marketplace/marketplace/v1/tx.proto, Listing.content_hash). The chain
 * does not compute it — the seller's client does, and the chain only checks the
 * shape. So the value is only evidence of anything if both sides derive it the
 * same way from the same fields, which means one written definition shared by
 * the browser that signs and the API that verifies, rather than two
 * implementations that happen to agree today.
 *
 * What goes in, and what a seller is therefore promising:
 *   kind, chain category, title, description, price, the seller's own shelf
 *   reference, brand, condition, tags, the spec sheet, and — for a service —
 *   the terms of the job (unit, duration, location, scheduling, recurrence,
 *   lead time, deliverables, area).
 *
 * What stays out, because none of it changes what a buyer agreed to:
 *   quantity  — a stock counter the seller edits as things sell. Anchoring it
 *               would un-anchor a listing on every purchase, which makes the
 *               anchor meaningless by the end of the week.
 *   status    — active/paused/removed is a storefront decision, not a term.
 *   image     — the card's fallback glyph when there is no photograph.
 *   media     — opaque upload names. Re-exporting the same photograph produces
 *               a new filename and would read as a changed promise.
 *   seller, shop, timestamps — identity and bookkeeping, not copy.
 *
 * The failure direction is deliberate: if a seller edits the price after
 * anchoring and has not re-anchored, `services/marketplaceListingChain.js`
 * reports `hash_matches: false`. That is the honest answer — the code still
 * points at them, but the copy on the chain is no longer the copy on the shelf.
 */

const crypto = require('crypto');

const LINE_SEPARATOR = '\n';

function str(value) {
  return String(value ?? '').trim();
}

/** Stable, human-inspectable rendering of one `name: value` pair list. */
function pairs(list, keySep, itemSep) {
  return (Array.isArray(list) ? list : [])
    .map((entry) => `${str(entry?.name)}${keySep}${str(entry?.value)}`)
    .sort()
    .join(itemSep);
}

function number(value, decimals) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(decimals) : '';
}

/**
 * The listing's chain category — the string whose three-letter code is minted
 * into the SKU. Products use the catalog category (already the most specific
 * thing a product record declares); services use the job slug, so a plumber's
 * code reads MLCS-PLU-… rather than MLCS-SER-…, which says nothing a buyer
 * could use. An unnamed service falls back to the listing's category.
 */
function chainCategoryOf(listing) {
  if (listing?.kind === 'service') {
    return str(listing?.service?.type) || str(listing?.category) || 'other';
  }
  return str(listing?.category) || 'other';
}

/** The lines that make up the canonical payload, in order. Exported for tests. */
function canonicalLines(listing) {
  const lines = [
    'mallchain-listing-v1',
    `kind=${str(listing?.kind) || 'product'}`,
    `category=${chainCategoryOf(listing)}`,
    `title=${str(listing?.title)}`,
    `description=${str(listing?.description)}`,
    `price=${number(listing?.price, 6)}`,
    `sku=${str(listing?.sku)}`,
    `brand=${str(listing?.brand)}`,
    `condition=${str(listing?.condition)}`,
    `tags=${(Array.isArray(listing?.tags) ? listing.tags : []).map(str).filter(Boolean).sort().join(',')}`,
    `attributes=${pairs(listing?.attributes, ':', '&')}`,
  ];

  if (str(listing?.kind) === 'service') {
    const s = listing?.service || {};
    lines.push(
      `service=${[
        str(s.type),
        str(s.unit),
        str(s.location),
        str(s.scheduling),
        str(s.recurrence),
        number(s.durationMinutes, 0),
        number(s.leadTimeHours, 0),
        (Array.isArray(s.deliverables) ? s.deliverables : []).map(str).filter(Boolean).sort().join(','),
        str(s.area),
      ].join('|')}`
    );
  }

  return lines;
}

/** sha256 (lowercase hex) of the canonical UTF-8 payload. */
function listingContentHash(listing) {
  return crypto
    .createHash('sha256')
    .update(canonicalLines(listing).join(LINE_SEPARATOR), 'utf8')
    .digest('hex');
}

module.exports = { chainCategoryOf, canonicalLines, listingContentHash };
