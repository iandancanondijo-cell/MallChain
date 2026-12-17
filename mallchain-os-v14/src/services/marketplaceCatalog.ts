/**
 * Marketplace catalog client — the storefront's shelf of products AND services.
 *
 * Backend: backend/src/routes/marketplaceCatalog.js. The split of truth, which
 * the storefront has to render rather than smooth over:
 *   - Mongo holds the copy a buyer reads — photographs, price, stock, spec
 *     sheet, and the job terms of a service listing;
 *   - x/marketplace holds the identity of the thing being sold. MsgRegisterListing
 *     mints the listing id (MLCL-…) and the SKU (MLCP-… for goods, MLCS-… for a
 *     job) from an on-chain sequence, alongside a content hash of that copy.
 *
 * So `listing.sku` is the seller's own internal code and means nothing outside
 * their shop, while `listing.chain.sku` is the platform-wide one. A buyer who
 * wants a code they can verify goes through `resolveCode`, which asks the node.
 *
 * Checkout is NOT here: it settles through the on-chain x/marketplace escrow
 * messages in marketplaceTx.ts, where the buyer funds the escrow and the chain
 * withholds it until the seller records delivery or completion.
 *
 * Everything returned is a seller's own listing. An account that has never
 * posted one sees an empty catalog; nothing here substitutes demo products.
 */
import { api, type ApiResult } from './api';

export type ListingCategory =
  | 'food'
  | 'fashion'
  | 'home'
  | 'tech'
  | 'agriculture'
  | 'health'
  | 'services'
  | 'other';

export type ListingStatus = 'active' | 'paused' | 'removed';

/**
 * The two kinds of thing Mallchain sells. A service is not a product with the
 * goods fields left blank: it has a job type, a unit of billing and a schedule,
 * and it has no brand, condition or stock count. The backend refuses the
 * mismatched combination (backend/src/routes/marketplaceCatalog.js
 * `assertKindConsistent`), and x/marketplace bakes the kind into the SKU's
 * second segment, so MLCP-… and MLCS-… cannot describe the same listing.
 */
export type ListingKind = 'product' | 'service';

/**
 * '' is a real state, not a missing one: it means the seller never said.
 * The UI shows nothing for it rather than defaulting the card to "New",
 * because a listing that claims to be brand new when nobody claimed that is
 * a fabricated product fact.
 */
export type ListingCondition = '' | 'new' | 'open_box' | 'used' | 'refurbished' | 'for_parts';

/** One line of a seller's spec sheet ("Weight", "1.2 kg"). */
export interface ListingAttribute {
  name: string;
  value: string;
}

/** What a seller's shop page is addressed by, and the only part of them that
 *  is public: display name and picture, subject to their own privacy switch. */
export interface SellerProfile {
  displayName: string | null;
  avatarUrl: string | null;
}

/** The shop summary that rides along with a listing so a card can name the
 *  store. Full shop detail is one call away at `shopPage`. */
export interface ShopSummary {
  shopName: string;
  tagline: string;
  location: string;
  logoUrl: string;
}

/** The whole shop, as its owner wrote it — what GET/PUT /catalog/store and
 *  GET /catalog/store/:address return. */
export interface ShopRecord extends ShopSummary {
  sellerAddress: string;
  description: string;
  bannerUrl: string;
  contactHandle: string;
  createdAt: string | null;
  updatedAt: string | null;
}

/**
 * A service listing's job terms, as the server answered them.
 *
 * `label` and `glyph` come from the catalogue when the seller picked a known
 * slug; a seller who named their own job ("borehole_drilling") is shown their
 * own words, because inventing a friendlier label for a job nobody described
 * would be the storefront making up a product fact. `null` glyph means "not in
 * the catalogue".
 */
export interface ServiceDetail {
  type: string;
  label: string;
  unit: string;
  durationMinutes: number;
  scheduling: string;
  location: string;
  recurrence: string;
  leadTimeHours: number;
  deliverables: string[];
  area: string;
  glyph: string | null;
}

/**
 * Where the chain stands about this listing. `state` is the whole story:
 *   unregistered — the chain has never heard of it (the seller has not signed a
 *                MsgRegisterListing yet);
 *   pending      — the client broadcast it and the codes have not been read back;
 *   active       — the node holds the code and it names this seller;
 *   retired      — the code is reserved forever but the listing is off sale.
 *
 * `content_hash` is what the CHAIN holds; `current_hash` is what the copy on
 * screen hashes to, computed server-side by the single canonical definition
 * (backend/src/utils/listingContentHash.js). `hash_matches` is the difference
 * between "the anchor proves this page" and "the seller edited the listing after
 * anchoring it". Sign `current_hash` when registering or updating — never
 * re-derive it in the client, or there are two implementations to drift.
 */
export interface ChainAnchor {
  listing_id: string;
  sku: string;
  kind: string;
  state: string;
  content_hash: string;
  current_hash: string;
  chain_category: string;
  register_tx: string;
  retire_tx: string;
  verified_at: number;
  hash_matches: boolean;
}

/** One listing row, as the catalog answers it. */
export interface CatalogListing {
  id: string;
  name: string;
  kind: ListingKind;
  description: string;
  /** The seller's display name; '' when they have not set one — render the address instead. */
  seller: string;
  /** Payout address for MsgCreateEscrow. Read off the seller's account server-side. */
  sellerAddress: string;
  /** Units of MALL (native `stake`, 6 decimals) — what escrow actually holds. */
  price: number;
  quantity: number;
  /** Card glyph, used only when `media` is empty. Not a photograph. */
  img: string;
  cat: ListingCategory;
  status: ListingStatus;
  createdAt: string | null;
  updatedAt: string | null;
  /** Mean score of this listing's reviews; absent until a buyer has left one. */
  rating?: number;
  /** How many reviews the mean is computed from; absent when there are none. */
  reviewCount?: number;

  /**
   * The product record, exactly as the seller stored it: photographs first,
   * then the descriptive half. An empty string / empty array / null means the
   * seller left that field out — the server fills in no plausible default, so
   * the storefront can render "not stated" honestly.
   *
   * `media` holds server-side upload paths (`/uploads/products/<file>`), never
   * blobs: render them through `resolveAssetUrl`, which rewrites them onto the
   * API origin and refuses any scheme the page must not load.
   */
  media: string[];
  /** `media[0]`, or null when the seller attached no photographs. */
  primaryImage: string | null;
  /**
   * The seller's OWN stock code, if they wrote one. Not the platform identifier:
   * two sellers can both print "NC-500G" and the catalog lets them. The unique,
   * chain-minted pair is in `chain.listing_id` / `chain.sku`.
   */
  sku: string;
  brand: string;
  condition: ListingCondition;
  tags: string[];
  attributes: ListingAttribute[];
  /** The job terms of a service listing; null for a product. */
  service: ServiceDetail | null;
  /** The chain's identity for this listing, and its absence. Never empty: a
   *  listing nobody registered reports `state: 'unregistered'`. */
  chain: ChainAnchor;
  /** The seller's shop, or null when they never opened the shop form. */
  shop: ShopSummary | null;
  /** The seller's account identity, or null when hidden or unavailable. */
  sellerProfile: SellerProfile | null;
}

export interface CatalogCurrency {
  denom: string;
  display: string;
  decimals: number;
}

/** Native `stake` settles with six decimals. Listing prices must be exact base-unit amounts. */
export const MARKETPLACE_TOKEN_DECIMALS = 6;
const MARKETPLACE_TOKEN_SCALE = 10 ** MARKETPLACE_TOKEN_DECIMALS;
const MAX_MARKETPLACE_TOKEN_AMOUNT = 1e9;

function decimalPlaces(value: number): number {
  const [mantissa, exponent = '0'] = value.toString().toLowerCase().split('e');
  const fractionLength = mantissa.split('.')[1]?.length ?? 0;
  return Math.max(0, fractionLength - Number(exponent));
}

/**
 * Convert a displayed MALL amount to the exact integer escrow will hold.
 * Null means the amount cannot be represented by the chain's six-decimal denom;
 * checkout must reject it rather than silently rounding the buyer's payment.
 */
export function marketplaceTokenBaseUnits(amount: number): bigint | null {
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_MARKETPLACE_TOKEN_AMOUNT) return null;
  if (decimalPlaces(amount) > MARKETPLACE_TOKEN_DECIMALS) return null;
  const units = Math.round(amount * MARKETPLACE_TOKEN_SCALE);
  return Number.isSafeInteger(units) && units > 0 ? BigInt(units) : null;
}

/** Format a token amount without hiding a settleable fractional price. */
export function formatMarketplaceToken(amount: number, tokenUnit = 'MALL'): string {
  const value = Number.isFinite(amount) ? amount : 0;
  // Legacy rows written before precision validation may be finer than the chain
  // can settle. Show those digits rather than hiding them behind a rounded price;
  // checkout refuses them before asking for a wallet signature.
  const maximumFractionDigits = marketplaceTokenBaseUnits(value) === null
    ? Math.min(20, Math.max(MARKETPLACE_TOKEN_DECIMALS, decimalPlaces(value)))
    : MARKETPLACE_TOKEN_DECIMALS;
  const locale = typeof navigator !== 'undefined' ? navigator.language || 'en-US' : 'en-US';
  const formatted = value.toLocaleString(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits,
  });
  return `${formatted} ${tokenUnit}`;
}

function formatScaledToken(units: bigint, decimals: number, tokenUnit: string): string {
  const safeDecimals = Math.max(0, Math.min(20, decimals));
  const scale = 10n ** BigInt(safeDecimals);
  const negative = units < 0n;
  const absolute = negative ? -units : units;
  const whole = absolute / scale;
  let fraction = safeDecimals > 0
    ? (absolute % scale).toString().padStart(safeDecimals, '0').replace(/0+$/, '')
    : '';
  if (safeDecimals > 0) {
    fraction = fraction.padEnd(Math.min(2, safeDecimals), '0');
  }
  const locale = typeof navigator !== 'undefined' ? navigator.language || 'en-US' : 'en-US';
  return `${negative ? '-' : ''}${whole.toLocaleString(locale)}${fraction ? `.${fraction}` : ''} ${tokenUnit}`;
}

/** Format an exact six-decimal base-unit amount without passing through Number. */
export function formatMarketplaceTokenBaseUnits(baseUnits: bigint, tokenUnit = 'MALL'): string {
  return formatScaledToken(baseUnits, MARKETPLACE_TOKEN_DECIMALS, tokenUnit);
}

/**
 * Multiply a displayed price by a cart quantity using its decimal representation.
 * Valid prices use the same integer base units as checkout; legacy finer-precision
 * rows remain exact on screen even though checkout will reject them.
 */
export function formatMarketplaceTokenLineTotal(amount: number, quantity: number, tokenUnit = 'MALL'): string {
  if (!Number.isFinite(amount) || !Number.isInteger(quantity) || quantity < 0) {
    return formatMarketplaceToken(0, tokenUnit);
  }
  const places = decimalPlaces(amount);
  if (places > 20) return formatMarketplaceToken(amount * quantity, tokenUnit);

  const [mantissa, exponentText = '0'] = amount.toString().toLowerCase().split('e');
  const exponent = Number(exponentText);
  const negative = mantissa.startsWith('-');
  const [whole, fraction = ''] = (negative ? mantissa.slice(1) : mantissa).split('.');
  let units = BigInt(`${whole || '0'}${fraction}`);
  let decimals = fraction.length - exponent;
  if (decimals < 0) {
    units *= 10n ** BigInt(-decimals);
    decimals = 0;
  }
  if (decimals < 2) {
    units *= 10n ** BigInt(2 - decimals);
    decimals = 2;
  }
  if (negative) units = -units;
  return formatScaledToken(units * BigInt(quantity), decimals, tokenUnit);
}

export interface CatalogListResponse {
  listings: CatalogListing[];
  pagination: { page: number; limit: number; total: number; pages: number };
  categories: ListingCategory[];
  /** The condition values the API accepts, so the sell form's dropdown is this
   *  response and not a list the client invented. */
  conditions?: string[];
  /** Both kinds, always: what the shelf's Products / Services switch offers. */
  kinds?: ListingKind[];
  /** Live rows of each kind under the current filters, kind filter excluded —
   *  so a tab can count real listings instead of the page on screen. */
  kind_counts?: Record<ListingKind, number>;
  currency: CatalogCurrency;
}

export type CatalogSort = 'new' | 'oldest' | 'price_asc' | 'price_desc';

/** A listing as the moderation view sees it: the storefront shape plus the
 *  seller's account id, which `toPublicListing` withholds from buyers because
 *  a shopper has no use for it. */
export interface ManagedListing extends CatalogListing {
  sellerUserId: string;
}

export interface ManageListResponse {
  listings: ManagedListing[];
  pagination: { page: number; limit: number; total: number; pages: number };
  /** Whole-catalog census by status — not a count of the current page. */
  counts: { active: number; paused: number; removed: number };
  /** Whole-catalog census by kind, removed listings excluded. */
  kind_counts?: Record<ListingKind, number>;
  /**
   * `anchored` / `retired` are catalog-wide. `stale_on_page` is a page-scoped
   * figure by necessity — whether the chain's hash still matches the copy is a
   * comparison Mongo cannot answer — and `stale_scope` says so, so a stat card
   * can label it "on this page" instead of implying it counted everything.
   */
  chain_counts?: { anchored: number; retired: number; stale_on_page: number; stale_scope: string };
  statuses: ListingStatus[];
  categories: ListingCategory[];
  kinds?: ListingKind[];
  currency: CatalogCurrency;
}

/**
 * GET /catalog/service-taxonomy: the vocabularies the create/update schemas
 * validate against, plus the catalogue of jobs and how many live listings each
 * one has. Shipped whole so the seller's form and the buyer's filters can never
 * offer an option the API would reject.
 */
export interface ServiceTaxonomyEntry {
  slug: string;
  label: string;
  category: string;
  unit: string;
  durationMinutes: number;
  location: string;
  scheduling: string;
  recurrence: string;
  glyph: string;
  /** Live service listings of this type; absent on a taxonomy read that has no
   *  census (a failed aggregate degrades to counts, not to an error). */
  listings?: number;
}

export interface ServiceTaxonomyResponse {
  units: string[];
  scheduling: string[];
  locations: string[];
  recurrence: string[];
  types: ServiceTaxonomyEntry[];
  /** Listings per slug, from the same read as `types[].listings`. */
  counts?: Record<string, number>;
  /** Job names sellers have used that the catalogue has no entry for. Real
   *  demand for a new entry, and the reason `type` is not an enum. */
  unlisted?: string[];
}

/** GET /catalog/chain-status — is the registry answering, and how loaded is it. */
export interface ChainStatusResponse {
  reachable: boolean;
  /** Codes the chain has minted. This is what tells "nobody has registered a
   *  listing yet" apart from "the node is not answering". */
  codes_minted?: number;
  listings_in_catalog?: { chain_anchored: number; not_anchored: number };
  error?: string;
  hint?: string;
}

/**
 * GET /catalog/code/:code — whichever code a buyer was handed, resolved against
 * the node. `listing` is null when the chain knows the code but the shelf does
 * not (a registered listing whose Mongo row was removed), which is an answer,
 * not a failure.
 */
export interface CodeLookupResponse {
  code: string;
  /** The node's own record, normalised by the backend to one flat shape
   *  (backend/src/services/marketplaceListingChain.js `normaliseListing`) so the
   *  client never has to guess whether this gateway speaks snake or camel. */
  chain: {
    id: string;
    sku: string;
    kind: ListingKind | '';
    category: string;
    seller: string;
    title: string;
    contentHash: string;
    state: string;
    createdAt: number;
    updatedAt: number;
    retiredAt: number;
  };
  listing: CatalogListing | null;
}

/** One buyer's review of a listing, as GET .../reviews returns it. */
export interface ListingReview {
  id: string;
  listingId: string;
  reviewerName: string;
  rating: number;
  comment: string;
  /** False when the backing order was never cross-checked against escrow. */
  verifiedPurchase: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  /** True for the signed-in caller's own review. */
  mine: boolean;
}

export interface ReviewSummary {
  average: number | null;
  count: number;
  /** Counts by star value, keys '1'..'5'. */
  distribution: Record<string, number>;
}

export interface ReviewsViewer {
  signedIn: boolean;
  hasPurchased: boolean;
  canReview: boolean;
  myReview: ListingReview | null;
}

export interface ListingReviewsResponse {
  ok: boolean;
  listingId: string;
  reviews: ListingReview[];
  summary: ReviewSummary;
  pagination: { page: number; limit: number; total: number; pages: number };
  viewer: ReviewsViewer;
}

export const marketplaceCatalog = {
  async list(
    opts: {
      q?: string;
      category?: ListingCategory;
      seller?: string;
      /** Browse one seller by account id, which is what /mine and /manage return. */
      sellerId?: string;
      /** One shelf: goods or jobs. Omit for both. */
      kind?: ListingKind;
      /** One job from the taxonomy, by slug ("cleaning"). Services only. */
      service?: string;
      /** Only listings whose code the chain actually minted. */
      anchored?: boolean;
      sort?: CatalogSort;
      page?: number;
      limit?: number;
    } = {}
  ): Promise<ApiResult<CatalogListResponse>> {
    const params = new URLSearchParams();
    if (opts.q) params.set('q', opts.q);
    if (opts.category) params.set('category', opts.category);
    if (opts.seller) params.set('seller', opts.seller);
    if (opts.sellerId) params.set('sellerId', opts.sellerId);
    if (opts.kind) params.set('kind', opts.kind);
    if (opts.service) params.set('service', opts.service);
    if (opts.anchored) params.set('anchored', 'true');
    if (opts.sort && opts.sort !== 'new') params.set('sort', opts.sort);
    if (opts.page) params.set('page', String(opts.page));
    if (opts.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return api.get<CatalogListResponse>(`/api/marketplace/catalog${qs ? `?${qs}` : ''}`);
  },

  async get(id: string): Promise<ApiResult<{ listing: CatalogListing }>> {
    return api.get<{ listing: CatalogListing }>(`/api/marketplace/catalog/${encodeURIComponent(id)}`);
  },

  /** The signed-in account's own listings, paused ones included, plus their shop. */
  async mine(): Promise<ApiResult<{ listings: CatalogListing[]; shop: ShopRecord | null }>> {
    return api.get<{ listings: CatalogListing[]; shop: ShopRecord | null }>('/api/marketplace/catalog/mine');
  },

  /**
   * The moderation view — every status, newest first, for a marketplace admin
   * or superadmin. The storefront's `list` cannot stand in for it: it hard-
   * filters to active, so a paused or removed listing would vanish from the
   * very window meant to review them. 403 for anyone else.
   */
  async manage(
    opts: {
      status?: ListingStatus | 'all';
      category?: ListingCategory;
      kind?: ListingKind;
      /** Moderate the queue a buyer cannot verify: 'unanchored' listings. */
      chain?: 'anchored' | 'unanchored';
      page?: number;
      limit?: number;
    } = {}
  ): Promise<ApiResult<ManageListResponse>> {
    const params = new URLSearchParams();
    if (opts.status) params.set('status', opts.status);
    if (opts.category) params.set('category', opts.category);
    if (opts.kind) params.set('kind', opts.kind);
    if (opts.chain) params.set('chain', opts.chain);
    if (opts.page) params.set('page', String(opts.page));
    if (opts.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return api.get<ManageListResponse>(`/api/marketplace/catalog/manage${qs ? `?${qs}` : ''}`);
  },

  /**
   * Every product field, in one place, because POST and PATCH are the same
   * contract on the server (backend's `productFields`) and a client that
   * spelled them out twice would drift into letting an edit change things a
   * create could not.
   */
  async create(input: ListingCreateInput): Promise<ApiResult<{ listing: CatalogListing }>> {
    return api.post<{ listing: CatalogListing }>('/api/marketplace/catalog', input);
  },

  /**
   * Partial update — price, quantity, status ('active' | 'paused'), copy,
   * photographs and the spec sheet.
   *
   * A key that is present REPLACES what is stored (so `media: []` removes every
   * photograph); a key that is absent is untouched. Deliberately cannot move the
   * payout address: that is derived from the seller's account on the server, so
   * a listing can never be re-pointed at an address its owner does not control
   * after a buyer has found it.
   */
  async update(id: string, patch: ListingInput & { status?: Exclude<ListingStatus, 'removed'> }): Promise<ApiResult<{ listing: CatalogListing }>> {
    return api.patch<{ listing: CatalogListing }>(`/api/marketplace/catalog/${encodeURIComponent(id)}`, patch);
  },

  async remove(id: string): Promise<ApiResult<{ id: string; status: 'removed' }>> {
    return api.del<{ id: string; status: 'removed' }>(`/api/marketplace/catalog/${encodeURIComponent(id)}`);
  },

  /**
   * The signed-in seller's own shop, plus the wallet address it would be
   * addressed by. `sellerAddress: null` means the account has no linked wallet,
   * which is the server's reason for refusing to save a shop — the form says so
   * up front instead of letting the seller fill everything in and then failing.
   */
  async shop(): Promise<ApiResult<{ shop: ShopRecord | null; sellerAddress: string | null }>> {
    return api.get<{ shop: ShopRecord | null; sellerAddress: string | null }>('/api/marketplace/catalog/store');
  },

  /**
   * Create or replace the shop. A replace: the form always loads with
   * everything already saved, so a field the seller cleared stays cleared after
   * saving — which is the only way "remove my logo" can be expressed.
   */
  async saveShop(input: ShopInput): Promise<ApiResult<{ shop: ShopRecord }>> {
    return api.put<{ shop: ShopRecord }>('/api/marketplace/catalog/store', input);
  },

  /** A seller's public shop page: shop, account identity, live listings. */
  async shopPage(
    address: string,
    opts: { page?: number; limit?: number } = {}
  ): Promise<ApiResult<ShopPageResponse>> {
    const params = new URLSearchParams();
    if (opts.page) params.set('page', String(opts.page));
    if (opts.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return api.get<ShopPageResponse>(`/api/marketplace/catalog/store/${encodeURIComponent(address)}${qs ? `?${qs}` : ''}`);
  },

  /**
   * The job catalogue: units, scheduling, locations, recurrence, the types and
   * how many live listings each has. The sell form builds its option lists from
   * this response, so a choice it offers is never one the API would reject.
   */
  async serviceTaxonomy(): Promise<ApiResult<ServiceTaxonomyResponse>> {
    return api.get<ServiceTaxonomyResponse>('/api/marketplace/catalog/service-taxonomy');
  },

  /** Is the chain's listing registry answering, and how many codes has it minted? */
  async chainStatus(): Promise<ApiResult<ChainStatusResponse>> {
    return api.get<ChainStatusResponse>('/api/marketplace/catalog/chain-status');
  },

  /** Resolve an MLCL-/MLCP-/MLCS- code against the node. */
  async resolveCode(code: string): Promise<ApiResult<CodeLookupResponse>> {
    return api.get<CodeLookupResponse>(`/api/marketplace/catalog/code/${encodeURIComponent(code)}`);
  },

  /** Public review list with the computed rating summary and caller viewer state. */
  async listReviews(
    listingId: string,
    opts: { page?: number; limit?: number } = {}
  ): Promise<ApiResult<ListingReviewsResponse>> {
    const params = new URLSearchParams();
    if (opts.page) params.set('page', String(opts.page));
    if (opts.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return api.get<ListingReviewsResponse>(
      `/api/marketplace/catalog/${encodeURIComponent(listingId)}/reviews${qs ? `?${qs}` : ''}`
    );
  },

  /** Leave a review for a listing the signed-in account has ordered. */
  async submitReview(
    listingId: string,
    input: { rating: number; comment?: string }
  ): Promise<ApiResult<{ review: ListingReview; summary: ReviewSummary }>> {
    return api.post<{ review: ListingReview; summary: ReviewSummary }>(
      `/api/marketplace/catalog/${encodeURIComponent(listingId)}/reviews`,
      input
    );
  },

  /** Edit the caller's own review. */
  async updateReview(
    listingId: string,
    reviewId: string,
    input: { rating?: number; comment?: string }
  ): Promise<ApiResult<{ review: ListingReview; summary: ReviewSummary }>> {
    return api.patch<{ review: ListingReview; summary: ReviewSummary }>(
      `/api/marketplace/catalog/${encodeURIComponent(listingId)}/reviews/${encodeURIComponent(reviewId)}`,
      input
    );
  },

  /** Remove a review (own review, or any review as a marketplace admin). */
  async deleteReview(
    listingId: string,
    reviewId: string
  ): Promise<ApiResult<{ deleted: boolean; summary: ReviewSummary }>> {
    return api.del<{ deleted: boolean; summary: ReviewSummary }>(
      `/api/marketplace/catalog/${encodeURIComponent(listingId)}/reviews/${encodeURIComponent(reviewId)}`
    );
  },

  /**
   * Store the codes the chain minted for this listing — after the backend reads
   * them back off a node and refuses a record that names a different seller,
   * kind, category or title. Send the values from the MsgRegisterListing event
   * plus its tx hash; nothing here is trusted because the seller typed it.
   */
  async attachChainCode(
    id: string,
    codes: { listing_id?: string; sku?: string; register_tx?: string; retire_tx?: string }
  ): Promise<ApiResult<{ ok: boolean; listing: CatalogListing; verified: { on: string; state: string; hash_matches: boolean; stale_anchor: boolean } }>> {
    return api.post<{ ok: boolean; listing: CatalogListing; verified: { on: string; state: string; hash_matches: boolean; stale_anchor: boolean } }>(
      `/api/marketplace/catalog/${encodeURIComponent(id)}/chain-code`,
      codes
    );
  },
};

/** The fields the sell form and the edit form both write. */
export interface ListingInput {
  title?: string;
  description?: string;
  category?: ListingCategory;
  /** Defaults to 'product' server-side. A service must send `service` too. */
  kind?: ListingKind;
  /**
   * The job terms. Replaces the whole block on PATCH rather than merging, so a
   * seller who clears the lead time sends the block they want left — same rule
   * as `media`, `tags` and `attributes`.
   *
   * `type` is a free lowercase slug, not an enum: the taxonomy is what the form
   * offers, not what the platform allows, so a well driller can list a job the
   * catalogue has never heard of.
   */
  service?: {
    type: string;
    unit?: string;
    durationMinutes?: number;
    scheduling?: string;
    location?: string;
    recurrence?: string;
    leadTimeHours?: number;
    deliverables?: string[];
    area?: string;
  };
  price?: number;
  quantity?: number;
  /** Card glyph, used only when `media` is empty. */
  image?: string;
  /** Upload paths from POST /api/upload/products, in display order. */
  media?: string[];
  /** The seller's own shelf reference; the chain-minted one is `chain.sku`. */
  sku?: string;
  brand?: string;
  condition?: ListingCondition;
  tags?: string[];
  attributes?: ListingAttribute[];
}

/** What a create requires that an edit does not. */
export type ListingCreateInput = ListingInput & { title: string; price: number };

export type ShopInput = Pick<
  ShopRecord,
  'shopName' | 'tagline' | 'description' | 'logoUrl' | 'bannerUrl' | 'location' | 'contactHandle'
>;

export interface ShopPageResponse {
  shop: ShopRecord | null;
  sellerAddress: string;
  seller: SellerProfile | null;
  listings: CatalogListing[];
  pagination: { page: number; limit: number; total: number; pages: number };
  currency: CatalogCurrency;
}
