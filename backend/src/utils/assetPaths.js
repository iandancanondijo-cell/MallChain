/**
 * The one place that decides what an "uploaded file reference" looks like.
 *
 * Both halves of the contract live here because they are the same rule seen
 * from two sides: routes/upload.js writes files into a fixed tree under names
 * beginning `${userId}-`, and the catalog stores those paths on documents that
 * a public route then serves. A pattern kept in the upload route only would
 * leave every consumer to re-derive it, which is how a hotlinking gap gets
 * written by accident.
 *
 * What this rules out, and why:
 *  - a remote URL (https://…). Served from our own tree, an image path cannot
 *    turn a product page into a way for a stranger to learn who viewed it, and
 *    it cannot break when the other host disappears.
 *  - a path into someone else's uploads. The owner check is the account id
 *    that upload.js already stamped into the filename, so it costs nothing to
 *    verify and nothing to forge after the fact.
 *  - directory traversal. The character class has no "/" after the kind segment
 *    and no "..", so `/uploads/products/../../documents/x.pdf` cannot match.
 */

const ACCOUNT_ADDRESS = /^mall1[a-z0-9]{38,58}$/;

const ASSET_KINDS = {
  products: { pattern: /^\/uploads\/products\/[A-Za-z0-9._-]{1,240}$/, dir: '/uploads/products/' },
  store: { pattern: /^\/uploads\/store\/[A-Za-z0-9._-]{1,240}$/, dir: '/uploads/store/' },
};

function isAssetPath(kind, value) {
  const allowed = ASSET_KINDS[kind];
  return !!allowed && typeof value === 'string' && allowed.pattern.test(value);
}

/**
 * True when `value` is a path of `kind` that this account's own upload produced.
 *
 * upload.js builds every filename as `${req.user._id}-${Date.now()}-${sanitized
 * original}`, so the leading id is not a claim in the request body — it is what
 * the server wrote when the file arrived. Requiring it here means a seller can
 * reference their own pictures and nobody else's, without a second collection
 * to track file ownership.
 */
function isOwnedAsset(userId, kind, value) {
  if (!isAssetPath(kind, value)) return false;
  const id = String(userId ?? '');
  // An id that is not filename-safe cannot match anything written by upload.js,
  // and must not be allowed to degrade the check into "starts with '-'".
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(id)) return false;
  return value.slice(ASSET_KINDS[kind].dir.length).startsWith(`${id}-`);
}

/** The first image of a listing, or null when it has none — the card's src. */
function primaryMedia(listing) {
  const media = Array.isArray(listing?.media) ? listing.media : [];
  return media.length ? media[0] : null;
}

module.exports = { ACCOUNT_ADDRESS, ASSET_KINDS, isAssetPath, isOwnedAsset, primaryMedia };
