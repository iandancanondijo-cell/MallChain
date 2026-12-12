const mongoose = require('mongoose');
const { ACCOUNT_ADDRESS, ASSET_KINDS } = require('../utils/assetPaths');

/**
 * A seller's shop — the storefront identity behind their listings.
 *
 * Why this is a separate document instead of more columns on MarketplaceListing:
 * a seller posts many products from one shop, and the shop's name, logo and
 * description belong to the shop. Duplicated into each listing, a rename would
 * leave every old row showing the previous name, and the moderation view would
 * have no way to speak about "this seller's shop" at all. The catalog joins
 * this in at read time (routes/marketplaceCatalog.js: attachShopAndSeller), so
 * editing it here changes every listing's seller line at once.
 *
 * Everything on this document is written by the seller and is therefore
 * PUBLIC: it is rendered on a route that needs no login. What deliberately is
 * NOT here:
 *  - email or phone from the account. Those are field-encrypted PII on the User
 *    document (models/user.js ENCRYPTED_FIELDS), and publishing them on a
 *    public shop page would undo that. `contactHandle` is the seller typing a
 *    handle they intend to be contacted on publicly; the account's real contact
 *    details never leave the account.
 *  - KYC level, balances, wallet history. Same reason routes/identity.js
 *    refuses to reveal them: a shopper needs to know who they are buying from,
 *    not what that person's compliance status is.
 *  - a rating. Nothing in the platform produces one, so a number here would be
 *    invented.
 */

// Same rule as a listing's media (see MarketplaceListing.js): an asset
// reference is a path into this deployment's own upload tree, which files
// reach through POST /api/upload/store-banner. The `${userId}-` filename
// prefix written there is what the route checks ownership against.
const STORE_ASSET = ASSET_KINDS.store;

const MarketplaceStoreSchema = new mongoose.Schema({
  sellerUserId: { type: String, required: true, unique: true },

  // Copied from the account at write time, never taken from the request body —
  // a shop page is addressable by this value, and letting a request choose it
  // would let anyone publish a shop that impersonates another account's
  // listings.
  sellerAddress: {
    type: String,
    required: true,
    index: true,
    match: ACCOUNT_ADDRESS,
  },

  shopName: { type: String, required: true, trim: true, maxlength: 80 },
  tagline: { type: String, default: '', trim: true, maxlength: 140 },
  description: { type: String, default: '', trim: true, maxlength: 2000 },

  logoUrl: { type: String, default: '', trim: true, match: [STORE_ASSET.pattern, 'must be a /uploads/store/ path'] },
  bannerUrl: { type: String, default: '', trim: true, match: [STORE_ASSET.pattern, 'must be a /uploads/store/ path'] },

  // Free text on purpose: "Nairobi, Kenya" and "Mombasa Rd, Kilimani" are both
  // a seller describing where they are, and a country enum would either be
  // wrong for most of them or force a list the platform has no use for.
  location: { type: String, default: '', trim: true, maxlength: 120 },

  // A handle the seller offers for public contact (@shop, a storefront page).
  // Rendered as text, never turned into a link by this code, because a
  // seller-authored URL on a public page is a phishing surface.
  contactHandle: { type: String, default: '', trim: true, maxlength: 100 },
}, { timestamps: true });

module.exports = mongoose.models.MarketplaceStore || mongoose.model('MarketplaceStore', MarketplaceStoreSchema);
