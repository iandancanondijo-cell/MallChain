const mongoose = require('mongoose');
const { ACCOUNT_ADDRESS, ASSET_KINDS } = require('../utils/assetPaths');
const { SERVICE_UNITS, SERVICE_SCHEDULING, SERVICE_LOCATIONS, SERVICE_RECURRENCE } = require('../utils/serviceTaxonomy');

const LISTING_KINDS = ['product', 'service'];

/**
 * Where a listing's chain identity stands. These are the backend's words, not
 * the chain's: x/marketplace has no "unregistered" (nothing exists there until it
 * is minted) and a code that was once minted is either LISTING_STATE_ACTIVE or
 * LISTING_STATE_RETIRED forever. `pending` is the state between a seller
 * broadcasting MsgRegisterListing and this document confirming the code on a
 * node — it is honest about the gap instead of pretending the code is local.
 */
const CHAIN_STATES = ['unregistered', 'pending', 'active', 'retired'];

/** Direct model writes must obey the same six-decimal native-stake limit as the API. */
function hasAtMostSixDecimals(value) {
  const [mantissa, exponent = '0'] = value.toString().toLowerCase().split('e');
  const fractionLength = mantissa.split('.')[1]?.length ?? 0;
  return Math.max(0, fractionLength - Number(exponent)) <= 6;
}

/**
 * A seller's listing — the data behind #/marketplace. It is one of two kinds,
 * and the kind decides what "the buyer got what they paid for" means:
 *  - `product`: physical goods, fulfilled by delivery.
 *  - `service`: work performed, fulfilled by completion (a fix, a clean, a ride).
 *
 * This collection is the catalog; the chain is the settlement layer *and* the
 * identity layer. x/marketplace now mints each listing's codes
 * (MsgRegisterListing -> Listing{id, sku} in
 * proto/marketplace/marketplace/v1/tx.proto, keeper logic in
 * x/marketplace/keeper/listing.go), so what the chain owns is the part that has
 * to be trustworthy: one globally unique code per listing, from a monotonic
 * on-chain sequence, plus a content hash anchoring the catalog copy a buyer was
 * shown. What lives here is everything that must stay editable - photographs,
 * price, stock, spec sheets.
 *
 * So `chain` below is a cache of a fact the chain holds, never the source of it:
 * routes/marketplaceCatalog.js writes it only after reading the code back from a
 * node, and `chain.state === 'unregistered'` means exactly that - this listing
 * has no on-chain identity yet, so it cannot be bought through a gated escrow.
 *
 * What a listing carries now:
 *  - media: real product photographs, uploaded through POST /api/upload/products
 *    and stored as /uploads/products/<file> paths (see routes/upload.js). The
 *    seller's shop is a separate document (MarketplaceStore) joined at read
 *    time, so a name or logo change shows up on every listing at once instead
 *    of being copied into each one and going stale.
 *  - sku / brand / condition / tags / attributes: the descriptive half of a
 *    product record. Every one of these is optional with an EMPTY default, not
 *    a plausible-looking one - an absent field means the seller never said it,
 *    and the storefront leaves that line out rather than inventing "New" or a
 *    dash. That is what lets the detail view promise "everything the seller
 *    stored, as they stored it".
 *  - service: what a job consists of - billed per hour/day/visit/item, how long
 *    it takes, on site or remote, how far ahead it must be booked. A buyer
 *    comparing two plumbers needs these, and a form that only asks for weight
 *    and brand cannot show them.
 *
 * Deliberately absent, because nothing produces the data:
 *  - ratings/reviews on the listing document itself: reviews live in their own
 *    collection (models/MarketplaceReview.js) and are joined at read time, so
 *    the catalog emits a rating only when real reviews exist (see
 *    routes/marketplaceCatalog.js and services/marketplaceRatings.js).
 *  - stock reservations: quantity is the seller's own claim, not a lock. Two
 *    buyers can check out the same listing; the seller refunds the second via
 *    MsgRefundBuyer. True inventory holding needs a chain-side module and is
 *    documented as such rather than faked off-chain.
 *  - a seller-chosen *authoritative* code. `sku` is the seller's own shelf
 *    reference and is explicitly not unique; `chain.sku` is the platform-unique
 *    one, and the chain - not this document, not the client - minted it.
 */

// An asset reference is a path into this deployment's own upload tree, never a
// remote URL: a seller pasting a third-party image link would turn the
// storefront into a way to learn who viewed which product, and the path would
// break the moment that host went away. Files get to the tree through
// POST /api/upload/products, which names them `${userId}-…`; the userId half of
// that name is what routes/marketplaceCatalog.js checks ownership against, so
// one seller cannot point a listing at another seller's upload. Both halves of
// that rule are utils/assetPaths.js, shared with the route that enforces it.
const PRODUCT_ASSET = ASSET_KINDS.products;

const MarketplaceListingSchema = new mongoose.Schema({
  sellerUserId: { type: String, required: true, index: true },
  sellerName: { type: String, default: '', trim: true, maxlength: 80 },

  // The bech32 address MsgCreateEscrow pays out to. Copied from the seller's
  // own account at post time (see routes/marketplaceCatalog.js) rather than
  // accepted from the request body, so a listing can never point a buyer's
  // escrow at an address its owner doesn't control.
  sellerAddress: {
    type: String,
    required: true,
    index: true,
    match: ACCOUNT_ADDRESS,
  },

  title: { type: String, required: true, trim: true, maxlength: 120 },
  description: { type: String, default: '', trim: true, maxlength: 2000 },
  category: {
    type: String,
    enum: ['food', 'fashion', 'home', 'tech', 'agriculture', 'health', 'services', 'other'],
    default: 'other',
    index: true,
  },

  // What is being sold, and therefore what "delivered" means before the chain
  // will pay the seller out (x/marketplace's MsgMarkFulfilled). 'product' needs
  // a delivery; 'service' needs a completed job. A listing never changes kind
  // after registration: the chain's sku encodes the kind in its own leading
  // letter (MLCP-… / MLCS-…), so re-labelling a product as a service would make
  // the code a lie.
  kind: { type: String, enum: LISTING_KINDS, default: 'product', index: true },

  // How a service is actually bought and done. Absent (null) for products —
  // a service block on a product listing would claim a duration for a thing
  // that has none.
  service: {
    type: new mongoose.Schema({
      // Slug from utils/serviceTaxonomy.js ("plumbing", "laundry"), so the
      // storefront can group like jobs and show what one consists of.
      type: { type: String, trim: true, lowercase: true, maxlength: 40, default: '' },
      // What one unit of `price` buys.
      unit: { type: String, enum: SERVICE_UNITS, default: 'fixed' },
      // Roughly how long the work takes, so "KSh-equivalent per hour" is a
      // comparison a buyer can actually make. 0 means the seller did not say.
      durationMinutes: { type: Number, default: 0, min: 0, max: 7 * 24 * 60 },
      // How a job gets started: the worker can come now, needs a booking, or is
      // booked against a specific date.
      scheduling: { type: String, enum: SERVICE_SCHEDULING, default: 'by_appointment' },
      // Where the work happens.
      location: { type: String, enum: SERVICE_LOCATIONS, default: 'onsite' },
      // A one-off job or a standing arrangement (weekly clean, monthly tank wash).
      recurrence: { type: String, enum: SERVICE_RECURRENCE, default: 'one_off' },
      // Hours a buyer must give the seller before the work can start.
      leadTimeHours: { type: Number, default: 0, min: 0, max: 24 * 60 },
      // What the buyer receives, in the seller's own words ("Receipt", "3 photos
      // of finished work"). Bounded because it is a promise, not a brochure.
      deliverables: {
        type: [{ type: String, trim: true, min: 1, maxlength: 120 }],
        default: [],
        validate: {
          validator: (v) => v.length <= 10,
          message: 'path: `service.deliverables` holds at most 10 entries',
        },
      },
      // Where the seller travels to. Free text ("Nairobi west", "Kikuyu") — the
      // platform has no place database, and an invented one would be a guess.
      area: { type: String, default: '', trim: true, maxlength: 120 },
    }, { _id: false }),
    default: null,
  },

  // The chain's authoritative record for this listing, cached here after being
  // read back from a node (routes/marketplaceCatalog.js attachChainIdentity).
  // `state` is deliberately not derived from `status`: a paused listing keeps an
  // active chain code, and a retired chain code is never reissued even if this
  // document is deleted.
  chain: {
    listingId: { type: String, default: '', trim: true, maxlength: 24 },
    sku: { type: String, default: '', trim: true, maxlength: 32 },
    kind: { type: String, enum: ['product', 'service', ''], default: '' },
    state: { type: String, enum: CHAIN_STATES, default: 'unregistered' },
    // sha256 of the catalog copy that was registered, so anyone can prove which
    // version of a listing a buyer agreed to. '' means the seller anchored nothing.
    contentHash: { type: String, default: '', trim: true, maxlength: 64 },
    registerTxHash: { type: String, default: '', trim: true, maxlength: 128 },
    retireTxHash: { type: String, default: '', trim: true, maxlength: 128 },
    // Unix seconds of the last time this was confirmed against a node — the
    // difference between "the chain said this" and "somebody typed this in".
    verifiedAt: { type: Number, default: 0, min: 0 },
  },

  // Price per unit in MALL — the chain's native gas denom ("stake", 6 decimals)
  // that x/marketplace escrow actually holds. Not MLCNS, and not a fiat price:
  // escrow amounts are denominated in bank-module coins (x/marketplace/keeper/
  // escrow.go), so the checkout math has no exchange-rate step in front of it.
  price: {
    type: Number,
    required: true,
    min: 0.000001,
    max: 1e9,
    validate: {
      validator: hasAtMostSixDecimals,
      message: 'Price must use no more than six decimal places so escrow can hold the exact listed amount',
    },
  },
  quantity: { type: Number, default: 1, min: 1, max: 9999 },

  // The card glyph, kept for listings that have no photograph. It is a fallback
  // and nothing else once `media` has a real image in it (see the storefront's
  // card, which prefers the first media entry and reaches here only after that).
  image: { type: String, default: '📦', trim: true, maxlength: 16 },

  // Product photographs, in the order the seller put them: index 0 is the
  // primary image on the card and the detail view's main panel. Bounded at 10
  // because POST /api/upload/products accepts 10 files per call, so this is the
  // most one listing can legitimately hold.
  media: {
    type: [{ type: String, trim: true, match: [PRODUCT_ASSET.pattern, 'must be a /uploads/products/ path'] }],
    default: [],
    validate: {
      validator: (v) => v.length <= 10,
      message: 'path: `media` holds at most 10 images (the per-request upload limit)',
    },
  },

  // The seller's own shelf reference — a code from their till, their notebook,
  // their supplier's catalogue. Kept because a seller searches by it, and kept
  // *separate* from chain.sku because it is not authoritative: not unique
  // (two sellers both call something "SKU-1"), editable at will, and never
  // quoted in a dispute as proof of what was bought. That is chain.sku's job.
  sku: { type: String, default: '', trim: true, maxlength: 64 },
  brand: { type: String, default: '', trim: true, maxlength: 64 },

  // Empty string means "the seller did not say". A default of 'new' would make
  // every listing in the catalog claim to be brand new.
  //
  // Physical goods only: "open box" and "for parts" describe a thing someone
  // already owned, which a haircut cannot be. routes/marketplaceCatalog.js
  // rejects it on a service listing rather than storing a meaningless label.
  condition: {
    type: String,
    enum: ['', 'new', 'open_box', 'used', 'refurbished', 'for_parts'],
    default: '',
  },

  tags: {
    type: [{ type: String, trim: true, maxlength: 40 }],
    default: [],
    validate: {
      validator: (v) => v.length <= 20,
      message: 'path: `tags` holds at most 20 entries',
    },
  },

  // Free-form spec sheet ("Weight", "250 g"). This is the field that lets a
  // listing carry *all* of a product's information rather than the handful the
  // form happens to have inputs for, so the storefront can render a real table
  // instead of dropping whatever does not fit a fixed column.
  attributes: {
    type: [{
      name: { type: String, required: true, trim: true, maxlength: 60 },
      value: { type: String, required: true, trim: true, maxlength: 200 },
    }],
    default: [],
    validate: {
      validator: (v) => v.length <= 40,
      message: 'path: `attributes` holds at most 40 entries',
    },
  },

  // Soft delete: an order that already paid out against this listing keeps a
  // resolvable reference, and a mistaken removal can be undone.
  status: { type: String, enum: ['active', 'paused', 'removed'], default: 'active', index: true },
}, { timestamps: true });

MarketplaceListingSchema.index({ status: 1, createdAt: -1 });
MarketplaceListingSchema.index({ status: 1, category: 1, createdAt: -1 });
MarketplaceListingSchema.index({ status: 1, sellerAddress: 1 });
// "This seller's catalogue, newest first" is the storefront's shop page
// (GET /api/marketplace/catalog?seller=…) and the seller's own list, and the
// sku is how a seller finds one product of theirs by code.
MarketplaceListingSchema.index({ sellerUserId: 1, status: 1, createdAt: -1 });
MarketplaceListingSchema.index({ sellerUserId: 1, sku: 1 }, { sparse: true });

// The storefront's two service browse paths: "show me jobs" and "show me jobs in
// this category" both lead with kind, which a product-only filter would miss.
MarketplaceListingSchema.index({ status: 1, kind: 1, createdAt: -1 });
MarketplaceListingSchema.index({ status: 1, kind: 1, category: 1, createdAt: -1 });
MarketplaceListingSchema.index({ 'service.type': 1, status: 1 });

// A buyer pastes a chain code into the search box, or a support agent reads one
// off a receipt. Both resolve here, so both are indexed rather than scanned.
MarketplaceListingSchema.index({ 'chain.listingId': 1 }, { sparse: true });
MarketplaceListingSchema.index({ 'chain.sku': 1 }, { sparse: true });

module.exports = mongoose.models.MarketplaceListing || mongoose.model('MarketplaceListing', MarketplaceListingSchema);
module.exports.LISTING_KINDS = LISTING_KINDS;
module.exports.CHAIN_STATES = CHAIN_STATES;
