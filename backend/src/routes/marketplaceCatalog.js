/**
 * Marketplace catalog — sellers list products *and services*, buyers browse
 * them, checkout settles through the on-chain escrow routes in
 * routes/marketplace.js.
 *
 * The split between this collection and the chain is about editability, not
 * trust. x/marketplace now owns a listing's identity: MsgRegisterListing mints
 * one globally unique code pair per listing off a monotonic on-chain sequence
 * (ListingID → MLCL-000042-7Q, ListingSKU → MLCP-FOO-000042-XK for a product,
 * MLCS-PLU-000007-QR for a service) and stores a content hash anchoring the
 * copy a buyer was shown — see x/marketplace/keeper/listing.go. What stays here
 * is everything that has to change freely without a transaction: photographs,
 * price, stock, spec sheets, shop copy.
 *
 * So `chain` on a row is a *cache of a fact read back from a node*, never a
 * field a client writes. POST /:id/chain-code is the only route that fills it,
 * and it refuses to store a code it cannot resolve on the chain for this
 * listing's own seller address (services/marketplaceListingChain.js).
 *
 * What a row answers, in three layers, because a buyer asking "what is this
 * and who am I buying it from" is asking three questions:
 *   - the thing being sold: `kind` decides which half applies. A product
 *     carries `sku`, `brand`, `condition`, `tags`, `attributes`; a service
 *     carries `service` — what the job covers, how it is billed, where it
 *     happens, how far ahead it must be booked (utils/serviceTaxonomy.js).
 *     Both carry title, copy, price, quantity and photographs (`media`).
 *   - the shop: models/MarketplaceStore.js, joined in by account id rather
 *     than copied onto each listing, so a shop rename or new logo reaches
 *     every one of that seller's listings at once.
 *   - the seller's own account identity: display name and avatar, honouring
 *     the same profileVisibility switch routes/identity.js reads, because a
 *     seller who hid their profile from address lookup is not revealed by
 *     reading their product page either.
 *
 * Nothing here is invented for display purposes. No seeded listings, no
 * placeholder sellers — a rating comes only from the reviews collection
 * (services/marketplaceRatings.js) and is omitted when nothing has been
 * reviewed — and an optional field the seller left blank stays blank in the
 * response (empty string, empty array, or null) instead of being filled with a
 * plausible default. The detail view promises
 * the product as the seller stored it, and a made-up "New" condition or a
 * borrowed shop name would break that promise silently.
 */
const express = require('express');
const Joi = require('joi');
const router = express.Router();

const auth = require('../middleware/auth');
const { requireAdmin } = require('../middleware/adminAuth');
const { requireCategory } = require('../middleware/categoryAccess');
const { limiters } = require('../middleware/rateLimiter');
const MarketplaceListing = require('../models/MarketplaceListing');
const MarketplaceStore = require('../models/MarketplaceStore');
const User = require('../models/user');
const UserSettings = require('../models/UserSettings');
const logger = require('../utils/logger');
const { AppError, ErrorCodes, asyncHandler } = require('../utils/errorHandler');
const { publishMarketEvent, toListingEvent } = require('../services/marketActivityFeed');
const { ratingsForListings } = require('../services/marketplaceRatings');
const { ACCOUNT_ADDRESS, ASSET_KINDS, isOwnedAsset, primaryMedia } = require('../utils/assetPaths');
const {
  SERVICE_UNITS, SERVICE_SCHEDULING, SERVICE_LOCATIONS, SERVICE_RECURRENCE,
  SERVICE_TYPE_SLUGS, serviceType, taxonomyPayload,
} = require('../utils/serviceTaxonomy');
const { chainCategoryOf, listingContentHash } = require('../utils/listingContentHash');
const { readChainListing, readListingSeq, verifyListingRecord } = require('../services/marketplaceListingChain');

const CATEGORIES = ['food', 'fashion', 'home', 'tech', 'agriculture', 'health', 'services', 'other'];
const STATUSES = ['active', 'paused', 'removed'];
const KINDS = ['product', 'service'];

/**
 * A Mongo query clause for one kind, matching what `toPublicListing` displays.
 *
 * `kind` was added after the collection existed, and a schema default only
 * applies on save — every listing posted before it carries no `kind` at all.
 * `{ kind: 'product' }` skips those, so the shelf's "Products" tab counted 0
 * while showing products, and a moderator filtering to products got an empty
 * table. `$ne: 'service'` matches absent, null and 'product' alike, which is
 * the same rule the serializer uses, and unlike `$or` it cannot clobber a
 * search filter's own `$or`.
 */
function kindClause(kind) {
  return kind === 'product' ? { $ne: 'service' } : kind;
}

// A listing's price is a MALL amount (native `stake`, 6 decimals) because that
// is the denom x/marketplace escrow holds — the same constant the storefront
// checks out against (GAS_DENOM in features/marketplace/Marketplace.tsx).
const MAX_PAGE_SIZE = 50;

/** A native stake price is settleable only when it has at most six decimal places. */
function hasAtMostSixDecimals(value) {
  const [mantissa, exponent = '0'] = value.toString().toLowerCase().split('e');
  const fractionLength = mantissa.split('.')[1]?.length ?? 0;
  return Math.max(0, fractionLength - Number(exponent)) <= 6;
}

// Bounded where the upload route that produces the files is bounded:
// POST /api/upload/products accepts 10 files per request, so 10 is the most
// one listing can legitimately hold.
const MAX_MEDIA = 10;
const MAX_TAGS = 20;
const MAX_ATTRIBUTES = 40;

// '' is a member of this list because "the seller did not say" is a state the
// storefront renders differently from any of the named ones — it shows
// nothing, rather than a guess.
const CONDITIONS = ['', 'new', 'open_box', 'used', 'refurbished', 'for_parts'];

/**
 * Every field both kinds of listing share, written once.
 *
 * Create and update take their keys from here so the two cannot drift into
 * answering different questions about the same document — what `media` means
 * on a POST is what it means on a PATCH.
 */
const coreFields = {
  title: Joi.string().trim().min(3).max(120),
  description: Joi.string().trim().allow('').max(2000),
  category: Joi.string().valid(...CATEGORIES),
  // Native stake uses six decimals. Reject finer values instead of letting the
  // checkout round them into a different amount from the listing the buyer saw.
  price: Joi.number().min(0.000001).max(1e9)
    .custom((value, helpers) => hasAtMostSixDecimals(value)
      ? value
      : helpers.error('number.precision', { limit: 6 }), 'six-decimal MALL price'),
  // A product's stock left, or the number of bookings a seller will sell before
  // re-posting. Neither is a reservation: two buyers can check out the last one
  // (see the model's note on stock reservations) and the seller refunds the
  // second with MsgRefundBuyer.
  quantity: Joi.number().integer().min(1).max(9999),
  // The card glyph, used only when `media` is empty. See the model's comment:
  // it is a fallback, not an image.
  image: Joi.string().trim().allow('').max(16),

  // Photographs, in the seller's order; the first is the primary image. The
  // pattern admits only this deployment's upload tree — the ownership half of
  // the rule needs the account id, so it is checked separately (assertOwned).
  media: Joi.array().items(Joi.string().trim().pattern(ASSET_KINDS.products.pattern)).max(MAX_MEDIA),
  // The seller's own shelf reference. Explicitly not the platform-unique code:
  // `chain.sku` is that one, and the chain minted it. Two sellers may both
  // write "A-17" here; the storefront labels this one as the seller's own.
  sku: Joi.string().trim().allow('').max(64),
  tags: Joi.array().items(Joi.string().trim().min(1).max(40)).max(MAX_TAGS),
  attributes: Joi.array()
    .items(Joi.object({
      name: Joi.string().trim().min(1).max(60).required(),
      value: Joi.string().trim().min(1).max(200).required(),
    }))
    .max(MAX_ATTRIBUTES),
};

/** Goods only. A job has no state of wear and no manufacturer. */
const goodsFields = {
  brand: Joi.string().trim().allow('').max(64),
  condition: Joi.string().valid(...CONDITIONS),
};

/**
 * How a job is performed, so two plumbers are comparable on more than a price
 * and a paragraph.
 *
 * `type` is a free lowercase slug rather than an enum over SERVICE_TYPE_SLUGS:
 * the taxonomy is what the form offers, not what the platform allows (see
 * utils/serviceTaxonomy.js) — a seller who bores wells must still be able to
 * list it. When the slug IS in the catalogue, the glyph it carries becomes the
 * listing's default card image, so a service with no photograph still renders as
 * a plumber rather than as a cardboard box.
 */
const serviceFields = {
  type: Joi.string().trim().lowercase().min(1).max(40),
  unit: Joi.string().valid(...SERVICE_UNITS),
  durationMinutes: Joi.number().integer().min(0).max(7 * 24 * 60),
  scheduling: Joi.string().valid(...SERVICE_SCHEDULING),
  location: Joi.string().valid(...SERVICE_LOCATIONS),
  recurrence: Joi.string().valid(...SERVICE_RECURRENCE),
  leadTimeHours: Joi.number().integer().min(0).max(24 * 60),
  deliverables: Joi.array().items(Joi.string().trim().min(1).max(120)).max(10),
  area: Joi.string().trim().allow('').max(120),
};

const serviceSchema = Joi.object(serviceFields).min(1);

const listingSchema = Joi.object({
  ...coreFields,
  ...goodsFields,
  kind: Joi.string().valid(...KINDS).default('product'),
  service: serviceSchema,
  title: coreFields.title.required(),
  price: coreFields.price.required(),
  description: coreFields.description.default(''),
  category: coreFields.category.default('other'),
  quantity: coreFields.quantity.default(1),
  // '' rather than '📦': the glyph a listing starts with depends on its kind,
  // and that is decided once, in defaultGlyphFor(), rather than in two schemas.
  image: coreFields.image.default(''),
  media: coreFields.media.default([]),
  sku: coreFields.sku.default(''),
  brand: goodsFields.brand.default(''),
  condition: goodsFields.condition.default(''),
  tags: coreFields.tags.default([]),
  attributes: coreFields.attributes.default([]),
  status: Joi.string().valid('active', 'paused').default('active'),
});

// The PATCH shape of the same contract, written out instead of derived from
// listingSchema: Joi applies a key's default() whenever the key is absent, so
// reusing the create schema here would silently reset description, category,
// quantity and status on a request that only meant to change the price.
//
// `service` here replaces the whole block rather than merging into it, for the
// same reason `media`, `tags` and `attributes` do: a seller removing a lead
// time sends the block they want left.
const updateSchema = Joi.object({
  ...coreFields,
  ...goodsFields,
  kind: Joi.string().valid(...KINDS),
  service: serviceSchema,
  // 'removed' is deliberately not accepted: DELETE owns that transition, so a
  // content edit and a removal cannot be confused in one request.
  status: Joi.string().valid('active', 'paused'),
}).min(1); // Joi 17's object-size constraint (there is no .minKeys)

/**
 * The one rule Joi cannot express: what a listing's kind forbids.
 *
 * Applied to the *effective* listing — the body for a POST, the stored document
 * merged with the patch for a PATCH — because "is this a product carrying
 * service terms?" is a question about the finished document, not about the
 * request. A PATCH that only changes `condition` on a service listing has to be
 * judged against the kind already stored.
 *
 * Refusing rather than quietly dropping the fields is deliberate. A seller who
 * types a brand into a plumbing listing and sees it vanish has no way to learn
 * the listing cannot hold it; a 400 that names the field is fixable.
 */
function assertKindConsistent(effective) {
  const kind = effective.kind === 'service' ? 'service' : 'product';
  const service = effective.service;
  const hasService = service && typeof service === 'object' && Object.keys(service).length > 0;

  if (kind === 'product') {
    if (hasService) {
      throw new AppError(
        ErrorCodes.INVALID_REQUEST_FORMAT,
        'service terms belong on a `kind: "service"` listing — a product has no duration, unit or scheduling',
        400
      );
    }
    return;
  }

  if (!hasService || !String(service.type ?? '').trim()) {
    throw new AppError(
      ErrorCodes.INVALID_REQUEST_FORMAT,
      'a service listing must say what the job is (`service.type`, e.g. "plumbing") — see GET /api/marketplace/catalog/service-taxonomy',
      400
    );
  }
  for (const [field, label] of [['brand', 'brand'], ['condition', 'condition']]) {
    if (String(effective[field] ?? '').trim()) {
      throw new AppError(
        ErrorCodes.INVALID_REQUEST_FORMAT,
        `${label} belongs on a product listing; a service has neither a manufacturer nor a state of wear`,
        400
      );
    }
  }
}

/** The card glyph a listing starts with when the seller did not choose one. */
function defaultGlyphFor(kind, service, fallback = '📦') {
  if (kind === 'service') return serviceType(service?.type)?.glyph ?? '🛠️';
  return fallback;
}

/**
 * A complete service block from a partial one.
 *
 * A seller who picks "Plumbing" from the catalogue and types a price should not
 * have to answer five more questions to post — the catalogue already knows a
 * plumbing visit is billed per visit, on site, by appointment. A seller who
 * names their own job gets neutral defaults instead, and the difference between
 * "the platform filled this in from the catalogue" and "the seller said it" is
 * not something the stored document should pretend at: the catalogue only sets
 * a field the request left out, and any value the seller sent wins.
 */
function serviceDefaults(service) {
  const known = serviceType(service?.type);
  const chosen = service || {};
  return {
    type: String(chosen.type ?? '').trim().toLowerCase(),
    unit: chosen.unit ?? known?.unit ?? 'fixed',
    durationMinutes: chosen.durationMinutes ?? known?.durationMinutes ?? 0,
    scheduling: chosen.scheduling ?? known?.scheduling ?? 'by_appointment',
    location: chosen.location ?? known?.location ?? 'onsite',
    recurrence: chosen.recurrence ?? known?.recurrence ?? 'one_off',
    leadTimeHours: chosen.leadTimeHours ?? 0,
    deliverables: chosen.deliverables ?? [],
    area: chosen.area ?? '',
  };
}

const storeSchema = Joi.object({
  shopName: Joi.string().trim().min(2).max(80).required(),
  tagline: Joi.string().trim().allow('').max(140).default(''),
  description: Joi.string().trim().allow('').max(2000).default(''),
  logoUrl: Joi.string().trim().allow('').max(300).default(''),
  bannerUrl: Joi.string().trim().allow('').max(300).default(''),
  location: Joi.string().trim().allow('').max(120).default(''),
  contactHandle: Joi.string().trim().allow('').max(100).default(''),
});

function validateOrThrow(schema, body) {
  const { error, value } = schema.validate(body || {});
  if (error) throw new AppError(ErrorCodes.INVALID_REQUEST_FORMAT, error.details[0].message, 400);
  return value;
}

/**
 * Reject a reference to a file this account did not upload.
 *
 * The schema's pattern already keeps out remote URLs and traversal; this is
 * the other half, and the half that matters: upload.js names every file
 * `${userId}-…`, so without this test any seller could paste another seller's
 * product photograph into their own listing and the storefront would serve it
 * as theirs.
 *
 * `owner` is the listing's seller rather than the requester on a moderation
 * edit — a marketplace admin fixing someone's price must still be able to keep
 * that seller's own images attached.
 */
function assertOwned(owner, kind, paths, field) {
  for (const path of paths) {
    if (!path) continue; // absent/'' means "none", which is not a foreign file
    if (!isOwnedAsset(owner, kind, path)) {
      throw new AppError(
        ErrorCodes.INVALID_REQUEST_FORMAT,
        `${field} must name image files this account uploaded (see POST /api/upload/${kind === 'store' ? 'store-banner' : 'products'})`,
        400
      );
    }
  }
}

/**
 * The shape the storefront renders.
 *
 * `sellerAddress` is public by design — it is the address a buyer's escrow
 * pays to, and it is already visible in every confirmed MsgCreateEscrow on the
 * chain. `_id` is normalised to `id` so the client never has to know that
 * Mongo is behind this.
 *
 * `kind` decides which half of the row the UI renders: `service` is non-null
 * only on a job, `brand`/`condition` are always empty there, and `chain` is
 * what a node confirmed about this listing rather than what anyone posted.
 *
 * `joined` comes from shopsAndSellers() below; taking it as an argument rather
 * than reading it here keeps this function pure, which is what lets a caller
 * that has no shop data (a single fresh `create`, a unit test) still produce a
 * valid row.
 */
function toPublicListing(doc, joined, rating) {
  const shop = joined?.shop || null;
  const sellerProfile = joined?.seller || null;
  const listingKind = doc.kind === 'service' ? 'service' : 'product';
  const currentHash = listingContentHash(doc);
  const reviewSummary = rating && rating.reviewCount > 0 ? rating : null;
  return {
    id: String(doc._id ?? doc.id),
    name: doc.title,
    kind: listingKind,
    description: doc.description || '',
    // The best name available for the person behind this listing: their shop's
    // live name if they have one, else the name recorded when they posted
    // (listings predate the shop collection), else their account display name.
    seller: shop?.shopName || doc.sellerName || sellerProfile?.displayName || '',
    sellerAddress: doc.sellerAddress,
    price: doc.price,
    quantity: doc.quantity,
    // A service with no photograph and no chosen glyph still shows what kind of
    // job it is, from the catalogue, rather than a cardboard box.
    img: doc.image || defaultGlyphFor(listingKind, doc.service),
    cat: doc.category,
    status: doc.status,
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,

    // The record as stored. Empty means the seller did not fill it in — never a
    // stand-in value.
    media: Array.isArray(doc.media) ? doc.media : [],
    primaryImage: primaryMedia(doc),
    sku: doc.sku || '',
    brand: doc.brand || '',
    condition: doc.condition || '',
    tags: Array.isArray(doc.tags) ? doc.tags : [],
    attributes: Array.isArray(doc.attributes) ? doc.attributes : [],
    service: listingKind === 'service' && doc.service ? {
      type: doc.service.type || '',
      // The catalogue's label when the slug is a known one; the slug itself
      // otherwise. A seller who listed "borehole_drilling" is shown
      // "borehole_drilling", not a made-up name.
      label: serviceType(doc.service.type)?.label ?? doc.service.type ?? '',
      unit: doc.service.unit || 'fixed',
      durationMinutes: Number(doc.service.durationMinutes ?? 0) || 0,
      scheduling: doc.service.scheduling || 'by_appointment',
      location: doc.service.location || 'onsite',
      recurrence: doc.service.recurrence || 'one_off',
      leadTimeHours: Number(doc.service.leadTimeHours ?? 0) || 0,
      deliverables: Array.isArray(doc.service.deliverables) ? doc.service.deliverables : [],
      area: doc.service.area || '',
      glyph: serviceType(doc.service.type)?.glyph ?? null,
    } : null,

    // The chain's identity for this listing, or its absence. `state` is the
    // backend's word for where registration stands (models/MarketplaceListing.js)
    // and `verified_at` is the last moment a node was read to confirm it — the
    // difference between "the chain issued this" and "somebody typed this in".
    //
    // `current_hash` is what THIS copy hashes to right now, computed by the
    // server from the one canonical definition (utils/listingContentHash.js).
    // The seller's client reads it and signs it into MsgRegisterListing rather
    // than re-deriving it in TypeScript, so there is no second implementation
    // to drift out of step with the first.
    chain: {
      listing_id: doc.chain?.listingId || '',
      sku: doc.chain?.sku || '',
      kind: doc.chain?.kind || '',
      state: doc.chain?.state || 'unregistered',
      content_hash: doc.chain?.contentHash || '',
      current_hash: currentHash,
      chain_category: chainCategoryOf(doc),
      register_tx: doc.chain?.registerTxHash || '',
      retire_tx: doc.chain?.retireTxHash || '',
      verified_at: Number(doc.chain?.verifiedAt ?? 0) || 0,
      // An anchor is only worth showing as "anchored" when it matches the copy
      // a buyer is reading. A stale one is reported, not hidden.
      hash_matches: Boolean(doc.chain?.contentHash) && doc.chain.contentHash === currentHash,
    },

    // The shop summary a card needs. Full shop detail is one call away at
    // GET /store/:address, and does not ride on every browse row: a page of
    // 24 listings has no use for 2000 characters of shop prose 24 times.
    shop: shop ? {
      shopName: shop.shopName,
      tagline: shop.tagline || '',
      location: shop.location || '',
      logoUrl: shop.logoUrl || '',
    } : null,

    // The seller's own public profile, or null when they have hidden it
    // (profileVisibility) or the account no longer exists. A name and a
    // picture only: never email, phone, KYC state or balance.
    sellerProfile,

    // Rating aggregate from MarketplaceReview, attached only when at least one
    // review exists: with no reviews the fields are omitted entirely so the
    // card never renders an invented star line.
    ...(reviewSummary ? { rating: reviewSummary.rating, reviewCount: reviewSummary.reviewCount } : {}),
  };
}

/** The whole shop, as its owner wrote it — the detail view, not the summary. */
function toPublicShop(doc) {
  return {
    sellerAddress: doc.sellerAddress,
    shopName: doc.shopName,
    tagline: doc.tagline || '',
    description: doc.description || '',
    logoUrl: doc.logoUrl || '',
    bannerUrl: doc.bannerUrl || '',
    location: doc.location || '',
    contactHandle: doc.contactHandle || '',
    createdAt: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
  };
}

/**
 * Shop + account identity for a page of listings, in three reads total.
 *
 * Batched on purpose: per row this would be three queries × 24 rows on the
 * storefront's hottest endpoint, and the answer is identical for every one of
 * a seller's listings anyway.
 *
 * Each read degrades to "no added information" rather than failing the
 * request. Browsing is public and has to work: a shop document that cannot be
 * read, or a UserSettings collection that is momentarily unavailable, cannot
 * be allowed to blank the product grid — the listing itself depends on
 * neither.
 */
async function shopsAndSellers(docs) {
  const userIds = [...new Set(docs.map((d) => String(d.sellerUserId ?? '')).filter(Boolean))];
  const byUser = new Map(userIds.map((id) => [id, {}]));
  if (!userIds.length) return byUser;

  const [stores, accounts] = await Promise.all([readShops(userIds), readAccounts(userIds)]);

  for (const store of stores) {
    const entry = byUser.get(String(store.sellerUserId));
    if (entry) entry.shop = store;
  }

  const visibility = await readVisibility(accounts.map((a) => a._id));
  if (visibility === null) return byUser; // see the note in readVisibility

  for (const account of accounts) {
    const entry = byUser.get(String(account._id));
    if (!entry) continue;
    // The same rule routes/identity.js applies: 'public' is the schema
    // default, so an account that never opened Settings is discoverable, and
    // an explicit choice to hide suppresses the lookup for everyone.
    const choice = visibility.get(String(account._id));
    if (choice !== undefined && choice !== 'public') continue;
    entry.seller = {
      displayName: (account.username || '').trim() || null,
      avatarUrl: account.avatarUrl || null,
    };
  }
  return byUser;
}

// Each read below is its own function for one reason: the failure it guards
// against is "this collection could not be read", and the honest response to
// that is to serve the listings without the join. Catching around the whole
// page instead would throw away the shop names that DID read.
async function readShops(userIds) {
  try {
    return await MarketplaceStore.find({ sellerUserId: { $in: userIds } }).lean();
  } catch (err) {
    return logFailedRead('shop', err, []);
  }
}

async function readAccounts(userIds) {
  try {
    // Only ids that can be ObjectIds. A sellerUserId that predates this
    // collection storing account ids verbatim cannot match a document, and
    // handing it to Mongo would raise a CastError across the whole page.
    return await User.find({ _id: { $in: userIds.filter(isAccountId) } }, 'name username avatarUrl').lean();
  } catch (err) {
    return logFailedRead('account', err, []);
  }
}

async function readVisibility(accountIds) {
  if (!accountIds.length) return new Map();
  try {
    const settings = await UserSettings
      .find({ userId: { $in: accountIds } }, 'userId privacy.profileVisibility')
      .lean();
    return new Map(settings.map((s) => [String(s.userId), s.privacy?.profileVisibility]));
  } catch (err) {
    // null, not an empty Map: an empty Map reads as "every account is on the
    // default", which would reveal the names of sellers who chose to hide.
    // Dropping the account half of the join costs a card its avatar, and the
    // shop name and wallet address it already had are untouched.
    return logFailedRead('profileVisibility', err, null);
  }
}

function isAccountId(id) {
  return /^[a-f0-9]{24}$/i.test(String(id));
}

/**
 * Not silent — "the shop read is failing" is worth a line in the log even
 * though the storefront must not show it. Returns the caller's empty answer
 * so the degradation is visible at the call site.
 */
function logFailedRead(what, err, empty) {
  logger.warn('marketplaceCatalog', `${what} read failed — serving rows without it`, { reason: err?.message });
  return empty;
}

/**
 * Who may moderate a listing: its seller, or the admin role the platform
 * already grants for this surface. A `marketplace` category admin can do
 * everything a superadmin can do here (the window's whole purpose is to offload
 * listing review from the superadmins); `requireCategory` is what enforces that
 * the role is scoped to this category and not borrowed from, say, mining.
 */
function canModerate(user, listing) {
  if (!user) return false;
  const userId = String(user._id || user.id);
  if (listing?.sellerUserId && String(listing.sellerUserId) === userId) return true;
  if (user.role === 'superadmin') return true;
  return user.role === 'admin' && user.adminCategory === 'marketplace';
}

/** The linked wallet escrow pays to, read off the account, never the body. */
function payoutAddressOf(user) {
  const plain = User.decryptUserPii(user);
  return plain?.walletAddress || null;
}

// GET /api/marketplace/catalog — browse what sellers have actually listed.
// Public, like the storefront it feeds: someone deciding whether Mallchain
// commerce is worth joining should not have to create an account first.
router.get('/', limiters.lenient, asyncHandler(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query.limit, 10) || 24));

  const filter = { status: 'active' };
  if (req.query.category && CATEGORIES.includes(req.query.category)) {
    filter.category = req.query.category;
  }
  // Products vs services, because a buyer looking for a plumber and a buyer
  // looking for a plumber's wrench are looking in different shelves of the same
  // catalog. An unrecognised value is ignored rather than 400ing a browse.
  if (KINDS.includes(req.query.kind)) filter.kind = kindClause(req.query.kind);
  // One job from the taxonomy ("cleaning", "tailoring"). Slug-shaped by
  // construction, so this is a literal match and never a regex.
  if (typeof req.query.service === 'string' && /^[a-z0-9_]{1,40}$/.test(req.query.service)) {
    filter['service.type'] = req.query.service;
  }
  // Only listings whose code the chain has actually minted. What a buyer who
  // wants an on-chain-identified listing is asking for; the storefront's
  // "anchored" filter.
  if (req.query.anchored === 'true') filter['chain.state'] = 'active';
  // Exact-address browse (a buyer returning to one seller's shop). Pattern is
  // anchored and length-bounded by the model's match rule, so this can only
  // ever be a full address, never a regex.
  if (req.query.seller && ACCOUNT_ADDRESS.test(req.query.seller)) {
    filter.sellerAddress = req.query.seller;
  }
  // The same browse by account id, which is what a shop page already holds
  // when it came from /mine or /manage. Exact match, same discipline.
  if (req.query.sellerId && isAccountId(req.query.sellerId)) {
    filter.sellerUserId = req.query.sellerId;
  }
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';
  if (q) {
    // A code pasted from a receipt is an exact lookup, not a substring search:
    // "MLCP-FOO-000008-2M" contains no word a product name would share, and
    // matching it as text would find nothing while appearing to work.
    const code = q.toUpperCase();
    if (/^MLC[LPS]?-[A-Z0-9-]{4,34}$/.test(code)) {
      filter.$or = [
        { 'chain.listingId': code },
        { 'chain.sku': code },
      ];
    } else {
      // Quoted for a literal match: an unescaped "." in a product name would
      // otherwise be treated as a regex metacharacter.
      const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [
        { title: { $regex: escaped, $options: 'i' } },
        { description: { $regex: escaped, $options: 'i' } },
      ];
    }
  }

  const sort = {
    price_asc: { price: 1, createdAt: -1 },
    price_desc: { price: -1, createdAt: -1 },
    oldest: { createdAt: 1 },
  }[req.query.sort] || { createdAt: -1 };

  // Counts per kind over the same filters minus `kind` itself, so switching
  // between "Products (31)" and "Services (7)" shows what each tab holds rather
  // than only what the current page holds.
  const kindBase = { ...filter };
  delete kindBase.kind;
  const [listings, total, products, services] = await Promise.all([
    MarketplaceListing.find(filter).sort(sort).skip((page - 1) * limit).limit(limit).lean(),
    MarketplaceListing.countDocuments(filter),
    MarketplaceListing.countDocuments({ ...kindBase, kind: kindClause('product') }),
    MarketplaceListing.countDocuments({ ...kindBase, kind: kindClause('service') }),
  ]);
  const joined = await shopsAndSellers(listings);
  const ratings = await ratingsForListings(listings.map((doc) => String(doc._id)));
  const kindCounts = { product: products, service: services };

  res.json({
    ok: true,
    listings: listings.map((doc) => toPublicListing(
      doc,
      joined.get(String(doc.sellerUserId)),
      ratings.get(String(doc._id))
    )),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    categories: CATEGORIES,
    // So the sell form's dropdown is this response and not a client-side list.
    conditions: CONDITIONS.filter(Boolean),
    kinds: KINDS,
    // How many of each kind are on the shelf right now, so the "Products /
    // Services" switch on the storefront counts real rows instead of guessing,
    // and reports 0/0 honestly on a fresh deployment.
    kind_counts: kindCounts,
    currency: { denom: 'stake', display: 'MALL', decimals: 6 },
  });
}));

// GET /api/marketplace/catalog/mine — the seller's own listings, including the
// paused ones they need to be able to restart. Must stay above /:id, or
// "mine" is read as an ObjectId and the CastError becomes a 400.
router.get('/mine', auth, limiters.standard, asyncHandler(async (req, res) => {
  const userId = String(req.user?._id || req.user?.id);
  const [listings, shop] = await Promise.all([
    MarketplaceListing.find({ sellerUserId: userId }).sort({ createdAt: -1 }).lean(),
    MarketplaceStore.findOne({ sellerUserId: userId }).lean().catch(() => null),
  ]);
  const joined = await shopsAndSellers(listings);
  const ratings = await ratingsForListings(listings.map((doc) => String(doc._id)));
  res.json({
    ok: true,
    listings: listings.map((doc) => toPublicListing(
      doc,
      joined.get(String(doc.sellerUserId)),
      ratings.get(String(doc._id))
    )),
    // So the seller's own page can show what buyers see, and tell "no shop
    // yet" apart from "shop saved".
    shop: shop ? toPublicShop(shop) : null,
  });
}));

// GET /api/marketplace/catalog/manage — what the marketplace admin window
// needs and no other route can give it: every listing regardless of status,
// with the seller's account id attached so a moderator can see whose listing
// this is. The public `GET /` hard-filters to active and `/mine` is
// seller-scoped, so a paused or removed listing is invisible to both
// moderators and the storefront — which means moderation was previously only
// possible by guessing an ObjectId and calling PATCH/DELETE blind.
//
// Like `/mine`, this must stay above `/:id`, or "manage" is read as an
// ObjectId and the CastError becomes a 400.
router.get('/manage', auth, requireAdmin, requireCategory('marketplace'), limiters.standard,
  asyncHandler(async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query.limit, 10) || 24));

    // Default is everything that still exists in the storefront's world, i.e.
    // active + paused; a removed listing stays out of the way unless someone
    // explicitly asks for the tombstones. 'all' overrides the filter entirely.
    const requested = String(req.query.status || 'all').toLowerCase();
    const filter = {};
    if (requested !== 'all') {
      filter.status = STATUSES.includes(requested) ? requested : 'active';
    }
    if (req.query.category && CATEGORIES.includes(req.query.category)) {
      filter.category = req.query.category;
    }
    // The moderation window triages by what is registered too: an unanchored
    // listing is the one a buyer cannot verify, which is the queue a moderator
    // actually needs to see.
    if (KINDS.includes(req.query.kind)) filter.kind = kindClause(req.query.kind);
    if (['anchored', 'unanchored'].includes(req.query.chain)) {
      filter['chain.state'] = req.query.chain === 'anchored' ? { $in: ['active', 'retired'] } : { $in: ['unregistered', 'pending'] };
    }

    const [listings, total] = await Promise.all([
      MarketplaceListing.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      MarketplaceListing.countDocuments(filter),
    ]);
    const joined = await shopsAndSellers(listings);
    const ratings = await ratingsForListings(listings.map((doc) => String(doc._id)));

    // A per-status census of the whole catalog, not of this page. The window's
    // stat cards would otherwise report "3 paused" while showing a 50-row page
    // and hiding the rest.
    const [active, paused, removed, products, services, anchored, retired] = await Promise.all([
      MarketplaceListing.countDocuments({ status: 'active' }),
      MarketplaceListing.countDocuments({ status: 'paused' }),
      MarketplaceListing.countDocuments({ status: 'removed' }),
      MarketplaceListing.countDocuments({ kind: kindClause('product'), status: { $ne: 'removed' } }),
      MarketplaceListing.countDocuments({ kind: kindClause('service'), status: { $ne: 'removed' } }),
      MarketplaceListing.countDocuments({ 'chain.state': 'active' }),
      MarketplaceListing.countDocuments({ 'chain.state': 'retired' }),
    ]);

    const rows = listings.map((doc) => ({
      ...toPublicListing(
        doc,
        joined.get(String(doc.sellerUserId)),
        ratings.get(String(doc._id))
      ),
      // The storefront's buyers never see this; a moderator needs it to
      // look up the account behind a listing.
      sellerUserId: String(doc.sellerUserId ?? ''),
    }));

    res.json({
      ok: true,
      listings: rows,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
      counts: { active, paused, removed },
      kind_counts: { product: products, service: services },
      chain_counts: {
        anchored,
        retired,
        // "The anchor no longer proves what the buyer is shown" is a comparison
        // between the hash the chain holds and the current copy, which Mongo
        // cannot answer. Read off the same `hash_matches` the listing rows
        // carry, over this page only, and labelled as such so the window never
        // presents a page-wide figure as a catalog-wide one.
        stale_on_page: rows.filter((row) => row.chain.state === 'active' && !row.chain.hash_matches).length,
        stale_scope: 'page',
      },
      statuses: STATUSES,
      categories: CATEGORIES,
      kinds: KINDS,
      currency: { denom: 'stake', display: 'MALL', decimals: 6 },
    });
  }));

// The shop half of the storefront. All three are registered above `/:id` for
// the reason `/mine` and `/manage` are: "store" would otherwise be read as a
// listing ObjectId and answered with a 400.

// GET /api/marketplace/catalog/store — the signed-in seller's own shop, null
// when they have never filled one in (the state every existing account is in,
// since the collection is new).
router.get('/store', auth, limiters.standard, asyncHandler(async (req, res) => {
  const userId = String(req.user?._id || req.user?.id);
  const shop = await MarketplaceStore.findOne({ sellerUserId: userId }).lean();
  res.json({
    ok: true,
    shop: shop ? toPublicShop(shop) : null,
    // Where escrow for this shop's listings pays out, read from the account.
    // `null` is the shop form's cue to say "link a wallet first" instead of
    // letting the seller fill everything in and then refusing to save.
    sellerAddress: payoutAddressOf(req.user) || null,
  });
}));

// PUT /api/marketplace/catalog/store — create or replace the seller's shop.
//
// A replace, not a merge: the shop form always loads with everything already
// saved, so what the seller submits IS the whole shop, and a field cleared in
// the form stays cleared after saving. That is what makes "remove my logo"
// expressible, which a merge could not do.
router.put('/store', auth, limiters.standard, asyncHandler(async (req, res) => {
  const userId = String(req.user?._id || req.user?.id);
  const sellerAddress = payoutAddressOf(req.user);
  if (!sellerAddress || !ACCOUNT_ADDRESS.test(sellerAddress)) {
    throw new AppError(
      ErrorCodes.INSUFFICIENT_PERMISSIONS,
      'Link a wallet to your account before opening a shop — a shop page is addressed by that wallet',
      403
    );
  }

  const value = validateOrThrow(storeSchema, req.body);
  assertOwned(userId, 'store', [value.logoUrl, value.bannerUrl], 'logoUrl/bannerUrl');

  const shop = await upsertShop(userId, sellerAddress, value);
  res.json({ ok: true, shop: toPublicShop(shop) });
}));

// GET /api/marketplace/catalog/store/:address — a seller's public shop page:
// the shop as they wrote it, the account identity they allow to be seen, and
// their active listings. Public, because `GET /` already serves these products
// to anonymous browsers; a shop page behind a login would just be the same
// browse filtered by hand.
router.get('/store/:address', limiters.lenient, asyncHandler(async (req, res) => {
  const address = String(req.params.address || '');
  if (!ACCOUNT_ADDRESS.test(address)) {
    throw new AppError(ErrorCodes.INVALID_RESOURCE_ID, 'Seller address is not a Mallchain wallet address', 400);
  }
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(req.query.limit, 10) || 24));

  const [shop, docs, total] = await Promise.all([
    MarketplaceStore.findOne({ sellerAddress: address }).lean(),
    MarketplaceListing.find({ status: 'active', sellerAddress: address }).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    MarketplaceListing.countDocuments({ status: 'active', sellerAddress: address }),
  ]);
  // The shop owner is looked up too, not just whoever has live products: a
  // seller who paused everything still has a shop page, and it should still
  // say who runs it.
  const joined = await shopsAndSellers(shop ? [...docs, { sellerUserId: shop.sellerUserId }] : docs);
  const ratings = await ratingsForListings(docs.map((doc) => String(doc._id)));

  res.json({
    ok: true,
    // A seller who never opened the shop form still has a page: `shop` is
    // null and the listings still come from their account. The UI says so
    // rather than 404ing a storefront that plainly exists.
    shop: shop ? toPublicShop(shop) : null,
    sellerAddress: address,
    seller: joined.get(String(shop?.sellerUserId ?? docs[0]?.sellerUserId ?? ''))?.seller ?? null,
    listings: docs.map((doc) => toPublicListing(
      doc,
      joined.get(String(doc.sellerUserId)),
      ratings.get(String(doc._id))
    )),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    currency: { denom: 'stake', display: 'MALL', decimals: 6 },
  });
}));

/**
 * findOneAndUpdate with upsert, plus the one race the unique index allows.
 *
 * Two tabs saving a first shop at the same instant produce one insert and one
 * duplicate-key error, because sellerUserId is unique. Retrying that attempt
 * as a plain update against the same account id converges on the one document
 * instead of answering the seller with a 500 about a shop they can already see
 * on screen.
 */
async function upsertShop(userId, sellerAddress, fields) {
  const filter = { sellerUserId: userId };
  const set = { ...fields, sellerAddress };
  const options = { new: true, runValidators: true };
  try {
    return await MarketplaceStore.findOneAndUpdate(filter, { $set: set }, { ...options, upsert: true }).lean();
  } catch (err) {
    if (err?.code !== 11000) throw err;
    return MarketplaceStore.findOneAndUpdate(filter, { $set: set }, options).lean();
  }
}

// GET /api/marketplace/catalog/service-taxonomy — the vocabulary the create and
// update schemas validate against, plus the catalogue of jobs.
//
// Public and cheap, because it is the sell form's data: a form that hardcodes
// its own list of units drifts from the API that rejects unknown ones, and the
// seller finds out by hitting a 400 after typing everything in. Serving the same
// array the schema was built from means that cannot happen.
router.get('/service-taxonomy', limiters.lenient, asyncHandler(async (req, res) => {
  const counts = await MarketplaceListing.aggregate([
    { $match: { status: 'active', kind: 'service', 'service.type': { $type: 'string', $ne: '' } } },
    { $group: { _id: '$service.type', listings: { $sum: 1 } } },
    { $sort: { listings: -1 } },
  ]).catch((err) => {
    logger.warn('marketplaceCatalog', 'service type census failed — serving taxonomy without counts', { reason: err?.message });
    return [];
  });
  const bySlug = new Map(counts.map((row) => [row._id, row.listings]));
  const taxonomy = taxonomyPayload();

  res.json({
    ok: true,
    ...taxonomy,
    // How many live listings each catalogue job has, so the storefront can order
    // the picker by what people actually sell and omit a category rather than
    // showing "Photography (0)" on a fresh chain.
    counts: Object.fromEntries(counts.map((row) => [row._id, row.listings])),
    types: taxonomy.types.map((entry) => ({ ...entry, listings: bySlug.get(entry.slug) ?? 0 })),
    // Jobs sellers have listed that are not in the catalogue. Real demand for a
    // taxonomy entry, and the reason `type` is not an enum.
    unlisted: counts.filter((row) => !SERVICE_TYPE_SLUGS.includes(row._id)).map((row) => row._id),
  });
}));

// GET /api/marketplace/catalog/chain-status — is the registry answering, and how
// many codes has it minted. The storefront's "anchored on chain" badge needs to
// tell "nothing is registered yet" apart from "the node is down", and those look
// identical from a listing document alone.
router.get('/chain-status', limiters.lenient, asyncHandler(async (req, res) => {
  const seq = await readListingSeq();
  if (seq.state !== 'found') {
    return res.status(503).json({
      ok: false,
      reachable: false,
      error: seq.reason,
      hint: 'GET /marketplace/marketplace/v1/listing_seq on the node. A node restart defers this answer; it never invalidates codes already on listings.',
    });
  }
  const [anchored, unanchored] = await Promise.all([
    MarketplaceListing.countDocuments({ status: 'active', 'chain.state': 'active' }),
    MarketplaceListing.countDocuments({ status: 'active', $or: [{ 'chain.state': 'unregistered' }, { 'chain.state': 'pending' }] }),
  ]);
  return res.json({
    ok: true,
    reachable: true,
    codes_minted: seq.seq,
    listings_in_catalog: { chain_anchored: anchored, not_anchored: unanchored },
  });
}));

// GET /api/marketplace/catalog/code/:code — look a listing up by whichever code
// the chain issued for it.
//
// This is what makes a printed identifier useful: a buyer who was handed
// MLCP-FOO-000008-2M on an order receipt, or MLCL-000008-3F as the escrow's
// listing, can put it straight back into the storefront. Both codes resolve to
// the same chain record, and the node is asked rather than the catalog, so a
// code that exists only on the chain is still answered (with `listing: null`,
// which is the honest "the chain knows this, our shelf does not").
router.get('/code/:code', limiters.lenient, asyncHandler(async (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  if (!/^[A-Z0-9-]{6,40}$/.test(code)) {
    throw new AppError(ErrorCodes.INVALID_REQUEST_FORMAT, 'That is not a Mallchain listing code (MLCL-…, MLCP-… or MLCS-…)', 400);
  }
  const found = await readChainListing(code);
  if (found.state === 'unreachable') {
    throw new AppError(ErrorCodes.SERVICE_UNAVAILABLE, `node did not answer the listing query: ${found.reason}`, 503);
  }
  if (found.state === 'not_found') {
    throw new AppError(ErrorCodes.NOT_FOUND, `the chain has no listing code ${code}`, 404);
  }

  // Either code of the pair finds the same shelf entry.
  const doc = await MarketplaceListing.findOne({
    status: { $ne: 'removed' },
    $or: [{ 'chain.listingId': found.listing.id }, { 'chain.sku': found.listing.id },
      { 'chain.listingId': found.listing.sku }, { 'chain.sku': found.listing.sku }],
  }).lean();
  const joined = doc ? await shopsAndSellers([doc]) : null;
  const ratings = doc ? await ratingsForListings([String(doc._id)]) : new Map();

  res.json({
    ok: true,
    code,
    chain: found.listing,
    listing: doc ? toPublicListing(
      doc,
      joined.get(String(doc.sellerUserId)),
      ratings.get(String(doc._id))
    ) : null,
  });
}));

// POST /api/marketplace/catalog/:id/chain-code — record the chain's codes for a
// listing, after reading them back from a node.
//
// The seller's client broadcasts MsgRegisterListing itself (it holds the key;
// the backend never does — same non-custodial rule as
// controllers/marketplaceEscrowController.js) and posts the minted codes here.
// Nothing is stored on the seller's word: services/marketplaceListingChain.js
// resolves the code on the node and refuses a record that names a different
// seller, a different kind, a different category segment, or a different title.
// Without that read-back, this route would be a text box that paints an on-chain
// identifier onto any listing in the catalog.
//
// Seller-only, unlike PATCH/DELETE: only the account whose wallet signed
// MsgRegisterListing can have minted the code, so a moderator holding someone
// else's listing has nothing legitimate to attach here. A moderator can still
// *see* the codes, and can still remove the listing.
router.post('/:id/chain-code', auth, limiters.standard, asyncHandler(async (req, res) => {
  const listing = await MarketplaceListing.findOne({ _id: req.params.id });
  if (!listing || listing.status === 'removed') {
    throw new AppError(ErrorCodes.NOT_FOUND, 'Listing not found', 404);
  }
  const userId = String(req.user?._id || req.user?.id);
  if (String(listing.sellerUserId) !== userId) {
    throw new AppError(
      ErrorCodes.INSUFFICIENT_PERMISSIONS,
      'Only the listing\'s seller can attach its chain codes — the chain minted them for that wallet',
      403
    );
  }

  const wanted = [req.body?.listing_id, req.body?.sku]
    .map((v) => String(v ?? '').trim().toUpperCase())
    .filter(Boolean);
  if (!wanted.length) {
    throw new AppError(
      ErrorCodes.INVALID_REQUEST_FORMAT,
      'Send { listing_id } and/or { sku } — the codes the chain returned from MsgRegisterListing',
      400
    );
  }
  // Both halves must resolve to the SAME chain record, or the pair is two
  // different listings stitched together.
  const looked = await Promise.all(wanted.map(async (code) => ({ code, found: await readChainListing(code) })));
  for (const { code, found } of looked) {
    if (found.state === 'unreachable') {
      throw new AppError(ErrorCodes.SERVICE_UNAVAILABLE, `node did not answer for ${code}: ${found.reason}`, 503);
    }
    if (found.state === 'not_found') {
      throw new AppError(ErrorCodes.NOT_FOUND, `the chain has no listing code ${code}`, 404);
    }
  }
  const records = looked.map((entry) => entry.found.listing);
  if (new Set(records.map((r) => r.id)).size !== 1) {
    throw new AppError(
      ErrorCodes.INVALID_REQUEST_FORMAT,
      'those codes belong to different chain listings — send the id and sku of one registration',
      400
    );
  }

  const record = records[0];
  const verdict = verifyListingRecord(listing, record);
  if (!verdict.ok) {
    throw new AppError(
      ErrorCodes.INVALID_REQUEST_FORMAT,
      `chain record does not match this listing: ${verdict.problems.join('; ')}`,
      400
    );
  }

  listing.chain = {
    ...(listing.chain?.toObject?.() ?? listing.chain ?? {}),
    listingId: record.id,
    sku: record.sku,
    kind: record.kind,
    // 'retired' is stored rather than rejected: the code is genuinely this
    // listing's, and the storefront saying "withdrawn from the chain registry"
    // is the truth a buyer needs. It is no longer buyable through a gated
    // escrow, which is what x/marketplace's ErrListingNotActive enforces.
    state: record.state === 'retired' ? 'retired' : 'active',
    contentHash: record.contentHash,
    registerTxHash: String(req.body?.register_tx ?? '').trim().slice(0, 128) || listing.chain?.registerTxHash || '',
    retireTxHash: String(req.body?.retire_tx ?? '').trim().slice(0, 128) || listing.chain?.retireTxHash || '',
    verifiedAt: Math.floor(Date.now() / 1000),
  };
  await listing.save();

  const shop = await MarketplaceStore.findOne({ sellerUserId: String(listing.sellerUserId) }).lean().catch(() => null);
  const ratings = await ratingsForListings([String(listing._id)]);
  res.json({
    ok: true,
    listing: toPublicListing(
      listing.toObject(),
      { shop },
      ratings.get(String(listing._id))
    ),
    verified: {
      on: 'node',
      state: record.state,
      hash_matches: verdict.hash_matches,
      // Says out loud what a stale anchor means, so the UI does not have to
      // invent its own explanation for the badge.
      stale_anchor: !verdict.hash_matches,
    },
  });
}));

// GET /api/marketplace/catalog/:id — one listing. A removed listing 404s even
// for its seller; /mine is how a seller sees their own removals.
router.get('/:id', limiters.lenient, asyncHandler(async (req, res) => {
  const listing = await MarketplaceListing.findOne({ _id: req.params.id, status: 'active' }).lean();
  if (!listing) throw new AppError(ErrorCodes.NOT_FOUND, 'Listing not found', 404);
  const joined = await shopsAndSellers([listing]);
  const ratings = await ratingsForListings([String(listing._id)]);
  res.json({
    ok: true,
    listing: toPublicListing(
      listing,
      joined.get(String(listing.sellerUserId)),
      ratings.get(String(listing._id))
    ),
  });
}));

// POST /api/marketplace/catalog — list a product or offer a service.
//
// The seller address is read from the account, never taken from the body: a
// listing is a promise that escrowed funds will reach the seller, and letting
// the request choose the address would let anyone route a buyer's payment
// elsewhere. An account with no linked wallet cannot sell, because there is
// nowhere for its escrow to go.
//
// `chain` cannot be sent here at all — Joi rejects the unknown key. The codes
// arrive through POST /:id/chain-code, which reads them off a node first.
router.post('/', auth, limiters.standard, asyncHandler(async (req, res) => {
  const value = validateOrThrow(listingSchema, req.body);
  assertKindConsistent(value);

  const sellerAddress = payoutAddressOf(req.user);
  if (!sellerAddress || !ACCOUNT_ADDRESS.test(sellerAddress)) {
    throw new AppError(
      ErrorCodes.INSUFFICIENT_PERMISSIONS,
      'Link a wallet to your account before listing anything — escrow pays out to your account address',
      403
    );
  }

  const userId = String(req.user?._id || req.user?.id);
  // Checked after the wallet test so a seller with nothing to pay out to gets
  // that more useful message first, whatever they typed into the image field.
  assertOwned(userId, 'products', value.media, 'media');

  const isService = value.kind === 'service';
  const listing = await MarketplaceListing.create({
    sellerUserId: userId,
    sellerName: String(req.user?.username || '').trim(),
    sellerAddress,
    kind: value.kind,
    title: value.title,
    description: value.description,
    category: value.category,
    price: value.price,
    quantity: value.quantity,
    // No glyph chosen: a service takes its own from the catalogue, a product
    // takes the box. Either way the card has something to show without the
    // storefront inventing a picture.
    image: value.image || defaultGlyphFor(value.kind, value.service),
    media: value.media,
    sku: value.sku,
    // A service has neither a manufacturer nor a state of wear, and
    // assertKindConsistent has already refused a request that tried to give it
    // one. Storing '' rather than the typed value is for the one path that
    // reaches here with both kinds of field present: a form that reused the
    // product inputs.
    brand: isService ? '' : value.brand,
    condition: isService ? '' : value.condition,
    tags: value.tags,
    attributes: value.attributes,
    // The job terms, filled from the catalogue where the seller left a field
    // alone. `type` itself is the seller's words, never a catalogue override.
    service: isService ? { ...serviceDefaults(value.service) } : null,
    status: value.status,
  });

  const shop = await MarketplaceStore.findOne({ sellerUserId: userId }).lean().catch(() => null);
  res.status(201).json({ ok: true, listing: toPublicListing(listing.toObject(), { shop }) });

  // Live "new listing" row for the `market:feed` room. Fire-and-forget: the
  // listing is already committed and readable through
  // GET /api/marketplace/catalog whether or not a socket delivers it, so a
  // dead websocket can never turn a created listing into a failed request.
  // toListingEvent publishes title/category/price only — no seller.
  const published = listing.toObject();
  setImmediate(() => {
    try {
      publishMarketEvent(toListingEvent(published));
    } catch {
      /* observability only */
    }
  });
}));

// PATCH /api/marketplace/catalog/:id — edit a listing, or pause it. The seller,
// or a marketplace admin / superadmin moderating it.
// Changing price/quantity is allowed: buyers who already escrowed paid against
// the on-chain amount recorded at checkout, which this document does not
// control, so a later edit can never move money that is already held.
//
// Absent keys are untouched (which is why updateSchema spells its keys out
// rather than reusing listingSchema's defaults). A key that IS present
// replaces what is stored wholesale — including `media`, `tags`,
// `attributes` and `service`, so "drop this photograph", "clear the spec
// sheet" and "this job is no longer weekly" are all expressible by sending the
// value you want left.
//
// `kind` is editable only while the listing has no chain identity. Once
// x/marketplace has minted a code, the kind is written into that code's second
// letter (MLCP-… / MLCS-…), so re-labelling the listing would leave the
// platform's unique identifier describing something it is not.
router.patch('/:id', auth, limiters.standard, asyncHandler(async (req, res) => {
  const listing = await MarketplaceListing.findOne({ _id: req.params.id });

  if (!listing || listing.status === 'removed') {
    throw new AppError(ErrorCodes.NOT_FOUND, 'Listing not found', 404);
  }
  if (!canModerate(req.user, listing)) {
    throw new AppError(ErrorCodes.INSUFFICIENT_PERMISSIONS, 'Only the seller or a marketplace admin can edit this listing', 403);
  }

  const value = validateOrThrow(updateSchema, req.body);
  // Ownership is checked against the listing's seller, not the requester: a
  // moderator editing someone's price must be able to keep that seller's own
  // images attached, and no one's images can be borrowed either way.
  const owner = String(listing.sellerUserId ?? req.user?._id ?? '');
  assertOwned(owner, 'products', value.media ?? [], 'media');

  const patch = { ...value };
  // An explicit empty glyph means "keep what's there": the field always holds
  // something (the model defaults to the box), and the card never renders a
  // blank where a glyph used to be.
  if (patch.image === '') delete patch.image;

  const changingKind = patch.kind && patch.kind !== listing.kind;
  if (changingKind && listing.chain?.state && listing.chain.state !== 'unregistered') {
    throw new AppError(
      ErrorCodes.INVALID_REQUEST_FORMAT,
      `this listing is registered on chain as ${listing.chain.kind || listing.kind} under ${listing.chain.listingId || listing.chain.sku}; the chain's code records the kind, so remove the listing and post a new one`,
      400
    );
  }

  // Judged on the finished document, not the request: a PATCH that only touches
  // `condition` has to be refused when the listing it applies to is a service.
  const effective = {
    ...listing.toObject(),
    ...patch,
    service: patch.service ? serviceDefaults(patch.service) : listing.service,
  };
  assertKindConsistent(effective);

  if (patch.service) patch.service = serviceDefaults(patch.service);
  if (effective.kind === 'service') {
    patch.brand = '';
    patch.condition = '';
  }
  // A product's box glyph is wrong on a listing that has become a service and
  // never chose its own. "Never chose" is answered by comparing against the
  // product default, because the model's `image` always holds something: an
  // empty field is not a signal here. A seller who picked a glyph keeps it.
  if (patch.kind === 'service' && !patch.image && listing.image === defaultGlyphFor('product')) {
    patch.image = defaultGlyphFor('service', effective.service);
  }

  Object.assign(listing, patch);
  await listing.save();

  const shop = await MarketplaceStore.findOne({ sellerUserId: owner }).lean().catch(() => null);
  const ratings = await ratingsForListings([String(listing._id)]);
  res.json({
    ok: true,
    listing: toPublicListing(
      listing.toObject(),
      { shop },
      ratings.get(String(listing._id))
    ),
  });
}));

// DELETE /api/marketplace/catalog/:id — soft removal (status 'removed').
// A seller can remove their own listing; a superadmin can remove anyone's,
// which is what the marketplace category admin's moderation queue needs.
// Soft because orders and escrows already reference these documents, and a
// hard delete would leave a purchase pointing at nothing.
router.delete('/:id', auth, limiters.standard, asyncHandler(async (req, res) => {
  const listing = await MarketplaceListing.findOne({ _id: req.params.id });

  if (!listing || listing.status === 'removed') {
    throw new AppError(ErrorCodes.NOT_FOUND, 'Listing not found', 404);
  }
  if (!canModerate(req.user, listing)) {
    throw new AppError(ErrorCodes.INSUFFICIENT_PERMISSIONS, 'Only the seller or a marketplace admin can remove this listing', 403);
  }

  listing.status = 'removed';
  await listing.save();

  res.json({ ok: true, id: String(listing._id), status: 'removed' });
}));

module.exports = router;
module.exports.CATEGORIES = CATEGORIES;
module.exports.CONDITIONS = CONDITIONS;
module.exports.STATUSES = STATUSES;
module.exports.KINDS = KINDS;
module.exports.toPublicListing = toPublicListing;
module.exports.toPublicShop = toPublicShop;
module.exports.assertKindConsistent = assertKindConsistent;
module.exports.serviceDefaults = serviceDefaults;
