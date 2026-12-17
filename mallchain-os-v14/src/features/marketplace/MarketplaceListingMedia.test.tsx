/**
 * Component-level tests for the product record: images, shop and seller
 * detail, the fields a real listing carries, and the two flows that write them
 * (publish and edit).
 *
 * These exist because the data layer alone was not enough. backend now stores
 * photographs, sku/brand/condition/tags/spec lines, and joins in a shop and the
 * seller's account identity — and every one of those fields was still being
 * thrown away by a storefront that rendered one emoji and four table rows.
 * "The listing shows the product as it is" is only true when the page that
 * reads it is covered too, so that is what this file drives: real clicks,
 * through the components, asserting on what the user can see and on the exact
 * payload that goes back out.
 */
import { afterEach, beforeEach, describe, test, expect, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import Marketplace from './Marketplace';
import { store } from '../../store/store';
import { api } from '../../services/api';
import { config } from '../../services/config';
import { createEscrow } from '../../services/marketplaceTx';
import { requestMnemonic } from '../../services/mnemonicAccess';
import { marketplaceCatalog, type CatalogListing, type ShopRecord } from '../../services/marketplaceCatalog';
import { marketplaceOrders } from '../../services/marketplaceOrders';

// The shelf, the seller's own list, the shop endpoints and the order records
// are all network calls; every one of them is answered from here so nothing
// leaves the test runner. Fixtures below are what a test answers WITH.
vi.mock('../../services/marketplaceCatalog', async (importActual) => {
  const actual = await importActual<typeof import('../../services/marketplaceCatalog')>();
  return {
    ...actual,
    marketplaceCatalog: {
      list: vi.fn(), get: vi.fn(), mine: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(),
      shop: vi.fn(), saveShop: vi.fn(), shopPage: vi.fn(),
      serviceTaxonomy: vi.fn(), chainStatus: vi.fn(), resolveCode: vi.fn(), attachChainCode: vi.fn(),
      listReviews: vi.fn(), submitReview: vi.fn(), updateReview: vi.fn(), deleteReview: vi.fn(),
    },
  };
});

vi.mock('../../services/marketplaceTx', () => ({
  createEscrow: vi.fn(),
  releaseFunds: vi.fn(),
  openDispute: vi.fn(),
  MarketplaceTxError: class MarketplaceTxError extends Error {},
}));

vi.mock('../../services/mnemonicAccess', () => ({ requestMnemonic: vi.fn() }));

vi.mock('../../hooks/useAddressBook', () => ({
  useAddressBook: () => ({ contacts: [], loading: false, error: '', reload: vi.fn() }),
}));

vi.mock('../../services/marketplaceOrders', async (importActual) => {
  const actual = await importActual<typeof import('../../services/marketplaceOrders')>();
  return {
    ...actual,
    marketplaceOrders: { create: vi.fn(), list: vi.fn(), get: vi.fn(), update: vi.fn() },
  };
});

const SELLER_ONE = 'mall1sellershareaddressxxxxxxxxxxxxxxxx';
const SELLER_TWO = 'mall1sellershoptwoaddressxxxxxxxxxxxxxxxx';

// Upload paths exactly as backend/src/routes/upload.js names them:
// `${userId}-${Date.now()}-${sanitized}`. The account prefix is not decoration
// — it is the ownership proof isOwnedAsset() checks.
const OWNER_ID = '507f1f77bcf86cd794355a12';
const IMG_A = `/uploads/products/${OWNER_ID}-1762000000000-beans-front.png`;
const IMG_B = `/uploads/products/${OWNER_ID}-1762000001000-beans-pack.jpg`;
const SHOP_LOGO = `/uploads/store/${OWNER_ID}-1762000002000-logo.png`;

/**
 * The chain's own identity for a listing, as toPublicListing builds it. A row
 * nobody registered is NOT empty: it reports `state: 'unregistered'` with the
 * hash the current copy would have to match, which is what lets the storefront
 * say "not on chain" instead of showing a blank.
 */
function chainAnchor(overrides: Partial<CatalogListing['chain']> = {}): CatalogListing['chain'] {
  return {
    listing_id: '',
    sku: '',
    kind: '',
    state: 'unregistered',
    content_hash: '',
    current_hash: 'a'.repeat(64),
    chain_category: 'food',
    register_tx: '',
    retire_tx: '',
    verified_at: 0,
    hash_matches: false,
    ...overrides,
  };
}

/** A listing the chain knows about, which is what makes an order of it
 *  fulfillment-gated: checkout binds the escrow to this code and the keeper then
 *  refuses a payout until the seller records the delivery (x/marketplace
 *  keeper/escrow.go `RequireFulfillment && FulfilledAt == 0`). */
function anchoredChain(overrides: Partial<CatalogListing['chain']> = {}): CatalogListing['chain'] {
  return chainAnchor({
    listing_id: 'lst-7f3a91c4e2',
    sku: 'MLC-7F3A91C4',
    kind: 'product',
    state: 'active',
    content_hash: 'a'.repeat(64),
    register_tx: 'AB12CD34EF56AB78CD90EF12AB34CD56',
    verified_at: 1764000000,
    hash_matches: true,
    ...overrides,
  });
}

/** What GET /api/marketplace/catalog answers for a listing whose seller filled
 *  everything in — the shape of toPublicListing in the route. */
function richListing(overrides: Partial<CatalogListing> = {}): CatalogListing {
  return {
    id: '6524a1b2c3d4e5f601020304',
    name: 'Nairobi Roast Coffee — 500g',
    kind: 'product',
    description: 'Single origin Arabica, roasted to order.',
    seller: 'Safari Beans Co.',
    sellerAddress: SELLER_ONE,
    price: 32.5,
    quantity: 12,
    img: '☕',
    cat: 'food',
    status: 'active',
    createdAt: '2026-11-01T09:00:00.000Z',
    updatedAt: '2026-11-10T09:00:00.000Z',
    media: [IMG_A, IMG_B],
    primaryImage: IMG_A,
    sku: 'NC-500G',
    brand: 'Safari Beans',
    condition: 'new',
    tags: ['coffee', 'single origin'],
    attributes: [
      { name: 'Net weight', value: '500 g' },
      { name: 'Roast date', value: 'within 5 days of shipping' },
    ],
    service: null,
    chain: chainAnchor(),
    shop: { shopName: 'Safari Beans Co.', tagline: 'Roasted in Nairobi', location: 'Nairobi, Kenya', logoUrl: SHOP_LOGO },
    sellerProfile: { displayName: 'safari_beans', avatarUrl: `/uploads/avatars/${OWNER_ID}-1762000003000-me.png` },
    ...overrides,
  };
}

/** A listing posted before any of these fields existed: every optional part
 *  absent, which the route reports as empty rather than as something plausible. */
function legacyListing(overrides: Partial<CatalogListing> = {}): CatalogListing {
  return richListing({
    media: [], primaryImage: null, sku: '', brand: '', condition: '', tags: [], attributes: [],
    shop: null, sellerProfile: null, description: '', createdAt: null, updatedAt: null, ...overrides,
  });
}

function shopRecord(overrides: Partial<ShopRecord> = {}): ShopRecord {
  return {
    sellerAddress: SELLER_ONE,
    shopName: 'Safari Beans Co.',
    tagline: 'Roasted in Nairobi',
    description: 'Family-run roastery since 2019. Orders ship daily by 4pm.',
    logoUrl: SHOP_LOGO,
    bannerUrl: `/uploads/store/${OWNER_ID}-1762000004000-banner.jpg`,
    location: 'Nairobi, Kenya',
    contactHandle: '@safaribeans',
    createdAt: '2026-10-01T09:00:00.000Z',
    updatedAt: '2026-11-09T09:00:00.000Z',
    ...overrides,
  };
}

const CATALOG_BASE = {
  pagination: { page: 1, limit: 60, total: 1, pages: 1 },
  categories: ['food', 'fashion', 'home', 'tech'],
  conditions: ['new', 'open_box', 'used', 'refurbished', 'for_parts'],
  currency: { denom: 'stake', display: 'MALL', decimals: 6 },
};

function answerCatalog(listings: CatalogListing[]) {
  vi.mocked(marketplaceCatalog.list).mockResolvedValue({
    ok: true,
    data: { ...CATALOG_BASE, listings, pagination: { ...CATALOG_BASE.pagination, total: listings.length } },
  } as never);
}

let rawFetch: ReturnType<typeof vi.fn>;
let upload: ReturnType<typeof vi.spyOn>;
const revoked: string[] = [];
let previewCount = 0;

// happy-dom does not guarantee these on URL, so they are installed by
// descriptor and restored exactly as they were — the same approach the avatar
// control's suite takes.
function installBlobUrls() {
  const created = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
  const revoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true, writable: true, value: () => `blob:preview-${++previewCount}`,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true, writable: true, value: (u?: string | URL) => { revoked.push(String(u)); },
  });
  return () => {
    if (created) Object.defineProperty(URL, 'createObjectURL', created);
    else delete (URL as unknown as Record<string, unknown>).createObjectURL;
    if (revoke) Object.defineProperty(URL, 'revokeObjectURL', revoke);
    else delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
  };
}
let restoreBlobUrls: () => void = () => {};

function makeFile(name: string, bytes = 64, type = 'image/png') {
  return new File([new Uint8Array(bytes)], name, { type });
}

/**
 * Pick a file in the first (product) image input and wait for the upload to
 * settle, so an assertion afterwards describes what the seller sees.
 */
async function pickImage(container: HTMLElement, ...files: File[]) {
  const input = container.querySelector<HTMLInputElement>('input[type=file]');
  if (!input) throw new Error('no file input rendered');
  Object.defineProperty(input, 'files', { configurable: true, value: files });
  await act(async () => { fireEvent.change(input); });
}

function uploadedOk(...urls: string[]) {
  upload.mockResolvedValue({ ok: true, data: { ok: true, files: urls.map((url) => ({ url })), count: urls.length } } as never);
}

/** The order-service answers this suite needs: an empty account history in the
 *  shape marketplaceOrders.list resolves, because mergeOrders maps over it. */
const NO_ORDERS = {
  ok: true,
  data: {
    ok: true, orders: [] as unknown[], total: 0, limit: 50, statuses: [] as string[],
    currency: { denom: 'stake', display: 'MALL', decimals: 6 },
  },
};

function defaults() {
  vi.mocked(marketplaceCatalog.list).mockResolvedValue({
    ok: true, data: { ...CATALOG_BASE, listings: [], pagination: { ...CATALOG_BASE.pagination, total: 0, pages: 0 } },
  } as never);
  vi.mocked(marketplaceCatalog.get).mockResolvedValue({ ok: true, data: { listing: richListing() } } as never);
  vi.mocked(marketplaceCatalog.mine).mockResolvedValue({ ok: true, data: { listings: [], shop: null } } as never);
  vi.mocked(marketplaceCatalog.create).mockResolvedValue({ ok: true, data: { listing: richListing() } } as never);
  vi.mocked(marketplaceCatalog.update).mockResolvedValue({ ok: true, data: { listing: richListing() } } as never);
  vi.mocked(marketplaceCatalog.remove).mockResolvedValue({ ok: true, data: { id: 'x', status: 'removed' } } as never);
  vi.mocked(marketplaceCatalog.shop).mockResolvedValue({ ok: true, data: { shop: null, sellerAddress: SELLER_ONE } } as never);
  vi.mocked(marketplaceCatalog.saveShop).mockResolvedValue({ ok: true, data: { shop: shopRecord() } } as never);
  vi.mocked(marketplaceCatalog.shopPage).mockResolvedValue({
    ok: true,
    data: {
      shop: null, sellerAddress: SELLER_ONE, seller: null, listings: [],
      pagination: { page: 1, limit: 24, total: 0, pages: 0 },
      currency: CATALOG_BASE.currency,
    },
  } as never);
  // The shelf reads the chain registry's health once per mount and the sell form
  // builds its job options from the taxonomy. These suites are about the record
  // itself, so both answer with the least the route ever returns: a reachable
  // registry that has minted nothing, and empty vocabularies.
  vi.mocked(marketplaceCatalog.chainStatus).mockResolvedValue({
    ok: true, data: { reachable: true, codes_minted: 0 },
  } as never);
  vi.mocked(marketplaceCatalog.serviceTaxonomy).mockResolvedValue({
    ok: true, data: { units: [], scheduling: [], locations: [], recurrence: [], types: [] },
  } as never);
  vi.mocked(marketplaceCatalog.resolveCode).mockResolvedValue({ ok: false, error: 'no lookup in this suite' } as never);
  vi.mocked(marketplaceCatalog.attachChainCode).mockResolvedValue({ ok: false, error: 'no attach in this suite' } as never);
  vi.mocked(marketplaceCatalog.listReviews).mockResolvedValue({
    ok: true,
    data: {
      ok: true,
      listingId: richListing().id,
      reviews: [],
      summary: { average: null, count: 0, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } },
      pagination: { page: 1, limit: 20, total: 0, pages: 0 },
      viewer: { signedIn: false, hasPurchased: false, canReview: false, myReview: null },
    },
  } as never);
  // `marketplaceOrders.list` resolves the api envelope itself, so the body is
  // NO_ORDERS.data — wrapping it again leaves `data.orders` undefined and
  // mergeOrders throws inside the component's own effect.
  vi.mocked(marketplaceOrders.list).mockResolvedValue(NO_ORDERS as never);
  vi.mocked(marketplaceOrders.create).mockResolvedValue({ ok: false, error: 'order service unreachable' } as never);
}

describe('Marketplace product record', () => {
  beforeEach(() => {
    store.reset();
    restoreBlobUrls = installBlobUrls();
    revoked.length = 0;
    previewCount = 0;
    rawFetch = vi.fn();
    vi.stubGlobal('fetch', rawFetch);
    // The real client is kept; only the transport it uses for uploads is
    // observed. Replacing the whole module would hide the class of bug this
    // suite guards: a hand-rolled fetch has no CSRF token and no API origin.
    upload = vi.spyOn(api, 'upload').mockResolvedValue({ ok: true, data: { ok: true, files: [], count: 0 } } as never);
    vi.mocked(createEscrow).mockReset();
    vi.mocked(requestMnemonic).mockReset();
    for (const fn of [marketplaceCatalog.list, marketplaceCatalog.get, marketplaceCatalog.mine,
      marketplaceCatalog.create, marketplaceCatalog.update, marketplaceCatalog.remove,
      marketplaceCatalog.shop, marketplaceCatalog.saveShop, marketplaceCatalog.shopPage,
      marketplaceCatalog.serviceTaxonomy, marketplaceCatalog.chainStatus,
      marketplaceCatalog.resolveCode, marketplaceCatalog.attachChainCode,
      marketplaceCatalog.listReviews, marketplaceCatalog.submitReview,
      marketplaceCatalog.updateReview, marketplaceCatalog.deleteReview,
      marketplaceOrders.list, marketplaceOrders.create, marketplaceOrders.update] as const) {
      vi.mocked(fn as never).mockReset();
    }
    defaults();
    store.state.user.authed = true;
    store.state.wallet.address = SELLER_TWO;
    // The address the server reads the payout from is the account's link, not
    // whatever this browser happens to hold, and it must match: an account with
    // no linked wallet cannot publish at all.
    store.state.user.walletAddress = SELLER_TWO;
    store.commit();
  });

  afterEach(() => {
    cleanup();
    restoreBlobUrls();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test('a listing photograph renders from the API origin, not as an emoji', async () => {
    answerCatalog([richListing()]);
    render(<Marketplace navigate={() => {}} />);

    const img = await screen.findByAltText('Nairobi Roast Coffee — 500g');
    // The stored path is relative to the API, so a bare /uploads/... resolves
    // against the page and 404s under the dev server. resolveAssetUrl is what
    // rewrites it onto /api/uploads at the API base.
    expect(img.getAttribute('src')).toBe(`${config.apiBaseUrl}/api/uploads/products/${OWNER_ID}-1762000000000-beans-front.png`);
    // The glyph is a fallback for a listing with no photograph, so it must not
    // also be on screen when one exists.
    expect(within(img.closest('.c-card') as HTMLElement).queryByText('☕')).toBeNull();
  });

  test('a listing with no photographs shows the seller\'s icon and says so', async () => {
    answerCatalog([legacyListing()]);
    render(<Marketplace navigate={() => {}} />);

    const card = (await screen.findByText('Nairobi Roast Coffee — 500g')).closest('.c-card') as HTMLElement;
    expect(within(card).getByText('☕')).toBeInTheDocument();
    expect(card.querySelector('img')).toBeNull();

    fireEvent.click(within(card).getByText('Details'));
    expect(await screen.findByText('Icon only (☕)')).toBeInTheDocument();
    expect(screen.getByText('The seller listed this with an icon rather than photographs.')).toBeInTheDocument();
  });

  test('an image the server cannot serve stops passing itself off as the product', async () => {
    answerCatalog([richListing()]);
    const { container } = render(<Marketplace navigate={() => {}} />);

    const img = await screen.findByAltText('Nairobi Roast Coffee — 500g');
    // The path is a fact about the document, not about the bytes still being
    // there — a deleted file must fall back, not show a broken-image box.
    fireEvent.error(img);

    expect(container.querySelector(`img[src$="${IMG_A.split('/').pop()}"]`)).toBeNull();
    expect(screen.getByRole('img', { name: 'Product image unavailable' })).toBeInTheDocument();
  });

  /**
   * The regression guard for a defect only the browser found.
   *
   * `detail` drove both the new ListingDetail and the old four-row Modal, so
   * one click on Details opened two stacked dialogs describing the same
   * product — one with photographs, dates and the spec sheet, one with an
   * emoji and a seller line, and the stale one was on top. Every unit test
   * passed because each modal was only ever exercised on its own. One product
   * gets one dialog.
   */
  test('one click on Details opens one product dialog', async () => {
    answerCatalog([richListing()]);
    render(<Marketplace navigate={() => {}} />);

    fireEvent.click(await screen.findByText('Details'));
    await screen.findByText('Who you are buying from');

    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  test('the detail view carries the whole record — id, sku, brand, condition, tags and spec lines', async () => {
    answerCatalog([richListing()]);
    render(<Marketplace navigate={() => {}} />);

    fireEvent.click(await screen.findByText('Details'));

    expect(await screen.findByText('6524a1b2c3d4e5f601020304')).toBeInTheDocument();
    expect(screen.getByText('NC-500G')).toBeInTheDocument();
    expect(screen.getByText('Safari Beans')).toBeInTheDocument();
    expect(screen.getByText('New')).toBeInTheDocument();
    expect(screen.getByText('coffee')).toBeInTheDocument();
    expect(screen.getByText('single origin')).toBeInTheDocument();
    expect(screen.getByText('Net weight')).toBeInTheDocument();
    expect(screen.getByText('500 g')).toBeInTheDocument();
    expect(screen.getByText('Roast date')).toBeInTheDocument();
    expect(screen.getByText('2 image(s), as the seller uploaded them — click to browse.')).toBeInTheDocument();

    // The dates come from the record: both rows render a value rather than the
    // absent-field label, and they are not the same instant.
    const listed = (screen.getByText('Listed', { selector: 'td' }).closest('tr') as HTMLElement).textContent ?? '';
    const edited = (screen.getByText('Last edited', { selector: 'td' }).closest('tr') as HTMLElement).textContent ?? '';
    expect(listed).not.toContain('Not stated');
    expect(edited).not.toContain('Not stated');
    expect(edited).not.toBe(listed);
  });

  test('a field the seller never filled in reads as "Not stated", not as a guess', async () => {
    answerCatalog([legacyListing({ seller: '', sellerProfile: null })]);
    render(<Marketplace navigate={() => {}} />);

    fireEvent.click(await screen.findByText('Details'));

    const unstated = await screen.findAllByText('Not stated');
    expect(unstated.length).toBeGreaterThanOrEqual(4);
    // And the seller's absence is shown as the address it really is.
    expect(screen.getByText(/by mall1selle…xxxxx/)).toBeInTheDocument();
    expect(screen.getByText(/This seller has not named a shop/)).toBeInTheDocument();
  });

  test('the detail view preserves a six-decimal price instead of rounding it to cents', async () => {
    answerCatalog([richListing({ price: 1.234567, chain: anchoredChain() })]);
    render(<Marketplace navigate={() => {}} />);

    expect(await screen.findByText('1.234567 MALL')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Details'));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('1.234567 MALL')).toBeInTheDocument();
    expect(within(dialog).getByText(/per unit; checkout escrows this amount/)).toBeInTheDocument();
    // No listing sits in escrow by itself — an order's payment does, and the
    // chain withholds the payout until the seller records the delivery.
    expect(within(dialog).queryByText(/held in escrow on-chain/)).toBeNull();
    expect(within(dialog).getByText(/Releases once the seller records the delivery/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Until that record exists, the chain refuses to pay out/)).toBeInTheDocument();
  });

  test("a service listing's payment row gates the payout on the job being recorded, not on a delivery", async () => {
    answerCatalog([richListing({
      kind: 'service',
      sku: '',
      brand: '',
      condition: '',
      chain: anchoredChain({ kind: 'service' }),
      service: {
        type: 'plumbing', label: 'Plumbing', unit: 'visit', durationMinutes: 90,
        scheduling: 'by_appointment', location: 'onsite', recurrence: 'one_off',
        leadTimeHours: 24, deliverables: ['Fixed leak'], area: 'Nairobi', glyph: '🔧',
      },
    })]);
    render(<Marketplace navigate={() => {}} />);

    fireEvent.click(await screen.findByText('Details'));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Releases once the seller records the job as done/)).toBeInTheDocument();
    expect(within(dialog).getByText(/records the job as completed/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Until that record exists, the chain refuses to pay out/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/seller records the delivery/)).toBeNull();
  });

  test('an unregistered listing promises a manual release, because no chain code binds the escrow to a delivery record', async () => {
    answerCatalog([richListing({ chain: chainAnchor() })]);
    render(<Marketplace navigate={() => {}} />);

    fireEvent.click(await screen.findByText('Details'));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('🔒 Held in escrow until you confirm the order')).toBeInTheDocument();
    expect(within(dialog).getByText(/This listing has no chain code yet, so nothing gates the payout/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/the chain refuses to pay out/)).toBeNull();
  });

  test("a service's job terms are shown as the seller set them, not as product fields", async () => {
    answerCatalog([richListing({
      kind: 'service',
      sku: 'PLB-NBO-01',
      brand: '',
      condition: '',
      attributes: [{ name: 'Call-out radius', value: '15 km' }],
      service: {
        type: 'plumbing', label: 'Plumbing', unit: 'visit', durationMinutes: 90,
        scheduling: 'by_appointment', location: 'onsite', recurrence: 'weekly',
        leadTimeHours: 24, deliverables: ['Diagnose and repair one leak', 'Parts not included'],
        area: 'Westlands, Karen and Kileleshaw', glyph: '🔧',
      },
    })]);
    render(<Marketplace navigate={() => {}} />);

    fireEvent.click(await screen.findByText('Details'));
    const dialog = await screen.findByRole('dialog');

    expect(within(dialog).getByText('The job')).toBeInTheDocument();
    expect(within(dialog).getByText('A service — 🔧 Plumbing')).toBeInTheDocument();
    expect(within(dialog).getByText('per visit')).toBeInTheDocument();
    expect(within(dialog).getByText('1.5 h')).toBeInTheDocument();
    expect(within(dialog).getByText('By appointment')).toBeInTheDocument();
    expect(within(dialog).getByText('At your place')).toBeInTheDocument();
    expect(within(dialog).getByText('Every week')).toBeInTheDocument();
    expect(within(dialog).getByText('1 day ahead')).toBeInTheDocument();
    expect(within(dialog).getByText('Diagnose and repair one leak')).toBeInTheDocument();
    expect(within(dialog).getByText('Parts not included')).toBeInTheDocument();
    expect(within(dialog).getByText('Westlands, Karen and Kileleshaw')).toBeInTheDocument();
    // A service carries neither a brand nor a condition, and the view says that
    // rather than printing a row the seller was never offered.
    expect(within(dialog).getByText(/Not part of a service listing/)).toBeInTheDocument();
    // A service's spec lines are job notes, and the heading says so.
    expect(within(dialog).getByText('Job details')).toBeInTheDocument();
    expect(within(dialog).getByText('Call-out radius')).toBeInTheDocument();
    expect(within(dialog).queryByText('Product details')).toBeNull();
  });

  test('a listing nobody has registered says its codes are not minted, instead of showing blanks', async () => {
    answerCatalog([richListing({ chain: chainAnchor() })]);
    render(<Marketplace navigate={() => {}} />);

    fireEvent.click(await screen.findByText('Details'));
    const dialog = await screen.findByRole('dialog');

    expect(within(dialog).getByText('Chain codes')).toBeInTheDocument();
    expect(within(dialog).getAllByText('Not minted yet')).toHaveLength(2);
    expect(within(dialog).getByText('No chain code yet')).toBeInTheDocument();
    expect(within(dialog).getByText(/No transaction — the seller has not signed the listing to the chain/)).toBeInTheDocument();
    // The seller's own reference stays visible and is clearly not the chain's.
    expect(within(dialog).getByText("Seller's own code")).toBeInTheDocument();
    expect(within(dialog).getByText('NC-500G')).toBeInTheDocument();
  });

  test('chain-minted codes read as the chain’s own identity, separate from the seller’s reference', async () => {
    answerCatalog([richListing({
      chain: chainAnchor({
        listing_id: 'lst-7f3a91c4e2', sku: 'MLC-7F3A91C4', kind: 'product', state: 'active',
        content_hash: 'a'.repeat(64), register_tx: 'AB12CD34EF56AB78CD90EF12AB34CD56',
        hash_matches: true, verified_at: 1764000000,
      }),
    })]);
    render(<Marketplace navigate={() => {}} />);

    fireEvent.click(await screen.findByText('Details'));
    const dialog = await screen.findByRole('dialog');

    expect(within(dialog).getByText('lst-7f3a91c4e2')).toBeInTheDocument();
    expect(within(dialog).getByText('MLC-7F3A91C4')).toBeInTheDocument();
    expect(within(dialog).getByText('Chain code verified against this listing')).toBeInTheDocument();
    expect(within(dialog).getByText(/issued by the chain, unique across Mallchain/)).toBeInTheDocument();
    // The hash is truncated, never dropped, so it stays recognisable against a node.
    expect(within(dialog).getByText('AB12CD34EF56AB78CD90EF12…')).toBeInTheDocument();
    expect(within(dialog).queryByText('Not minted yet')).toBeNull();
  });

  test('an edit made after the listing was anchored is reported as breaking the proof', async () => {
    answerCatalog([richListing({
      chain: chainAnchor({
        listing_id: 'lst-7f3a91c4e2', sku: 'MLC-7F3A91C4', kind: 'product', state: 'active',
        content_hash: 'b'.repeat(64), register_tx: 'AB12CD34EF56AB78CD90EF12AB34CD56',
      }),
    })]);
    render(<Marketplace navigate={() => {}} />);

    fireEvent.click(await screen.findByText('Details'));
    const dialog = await screen.findByRole('dialog');

    expect(within(dialog).getByText(/Chain code issued, then this listing was edited/)).toBeInTheDocument();
    // The node read never happened, so that row says so instead of a date.
    const checked = within(dialog).getByText('Checked on a node', { selector: 'td' }).closest('tr') as HTMLElement;
    expect(checked).toHaveTextContent('Not stated');
  });

  test('shop and seller identity come from the read, and a private profile is honoured without hiding the shop', async () => {
    answerCatalog([richListing()]);
    render(<Marketplace navigate={() => {}} />);

    // The card credits the shop, because the shop name is the live one.
    expect(await screen.findByText('by Safari Beans Co.')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Details'));
    expect(await screen.findByText('safari_beans')).toBeInTheDocument();
    expect(screen.getByText('Who you are buying from')).toBeInTheDocument();

    // The same product from a seller who hid their profile: the account half of
    // the join goes, the shop and the payout address stay.
    answerCatalog([richListing({ sellerProfile: null })]);
    cleanup();
    render(<Marketplace navigate={() => {}} />);
    fireEvent.click(await screen.findByText('Details'));
    expect(await screen.findByText(/This seller keeps their account profile private/)).toBeInTheDocument();
    expect(screen.getByText('by Safari Beans Co.')).toBeInTheDocument();
  });

  test('the sell form uploads images through the api client and publishes the whole record', async () => {
    answerCatalog([]);
    // What the server sends back for the listing that was just published.
    const created = richListing({
      name: 'Green Coffee Beans — 1kg', price: 58.123456, media: [IMG_A], primaryImage: IMG_A, sku: 'NC-1KG',
      condition: 'new', tags: ['green beans', 'bulk'], attributes: [{ name: 'Altitude', value: '1,800 masl' }],
    });
    vi.mocked(marketplaceCatalog.create).mockResolvedValue({ ok: true, data: { listing: created } } as never);
    uploadedOk(IMG_A);

    const { container } = render(<Marketplace navigate={() => {}} />);
    fireEvent.click(await screen.findByText('＋ Sell a product or service'));

    fireEvent.change(screen.getByPlaceholderText('e.g. Nairobi Roast Coffee — 500g'), { target: { value: 'Green Coffee Beans — 1kg' } });
    fireEvent.change(screen.getByPlaceholderText('32.50'), { target: { value: '58.123456' } });
    fireEvent.change(screen.getByPlaceholderText('NC-500G-2026'), { target: { value: 'NC-1KG' } });
    fireEvent.change(screen.getByPlaceholderText('coffee, single origin, arabica'), { target: { value: 'green beans, bulk' } });
    fireEvent.change(screen.getByLabelText('Condition'), { target: { value: 'new' } });

    await pickImage(container, makeFile('front.png'));
    expect(await screen.findByText(/1 image\(s\) uploaded/)).toBeInTheDocument();
    // The upload goes out through the shared client — CSRF token and API base
    // included — never a fetch built by hand.
    expect(upload).toHaveBeenCalledWith('/api/upload/products', expect.any(FormData));
    expect(rawFetch).not.toHaveBeenCalled();
    const sentForm = upload.mock.calls[0][1] as FormData;
    expect(sentForm.getAll('files')).toHaveLength(1);
    // The preview of a file the server has not confirmed yet is given back.
    expect(revoked).toEqual(expect.arrayContaining(['blob:preview-1']));

    fireEvent.click(screen.getByText('＋ Add line'));
    const specName = screen.getByPlaceholderText('Name (e.g. Net weight)');
    const specValue = screen.getByPlaceholderText('Value (e.g. 500 g)');
    fireEvent.change(specName, { target: { value: 'Altitude' } });
    fireEvent.change(specValue, { target: { value: '1,800 masl' } });

    fireEvent.click(screen.getByText('Publish listing'));
    await waitFor(() => expect(marketplaceCatalog.create).toHaveBeenCalledTimes(1));

    const payload = vi.mocked(marketplaceCatalog.create).mock.calls[0][0];
    expect(payload.title).toBe('Green Coffee Beans — 1kg');
    expect(payload.price).toBe(58.123456);
    expect(payload.sku).toBe('NC-1KG');
    expect(payload.condition).toBe('new');
    expect(payload.tags).toEqual(['green beans', 'bulk']);
    expect(payload.attributes).toEqual([{ name: 'Altitude', value: '1,800 masl' }]);
    expect(payload.media).toEqual([IMG_A]);

    // The shelf is re-read from the server rather than trusted to the local
    // copy, so what a buyer sees next is the stored record.
    await waitFor(() => expect(marketplaceCatalog.list).toHaveBeenCalledTimes(2));
  });

  test('the sell form rejects a price finer than the six-decimal chain denom', async () => {
    answerCatalog([]);
    render(<Marketplace navigate={() => {}} />);
    fireEvent.click(await screen.findByText('＋ Sell a product or service'));

    fireEvent.change(screen.getByPlaceholderText('e.g. Nairobi Roast Coffee — 500g'), { target: { value: 'Too precise listing' } });
    fireEvent.change(screen.getByPlaceholderText('32.50'), { target: { value: '1.2345678' } });
    fireEvent.click(screen.getByText('Publish listing'));

    expect(marketplaceCatalog.create).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect((screen.getByPlaceholderText('32.50') as HTMLInputElement).value).toBe('1.2345678');
  });

  test('a seller can edit a listing: the form starts from what was saved and the save keeps the images', async () => {
    answerCatalog([richListing()]);
    vi.mocked(marketplaceCatalog.mine).mockResolvedValue({
      ok: true, data: { listings: [richListing()], shop: shopRecord() },
    } as never);
    vi.mocked(marketplaceCatalog.update).mockResolvedValue({
      ok: true, data: { listing: richListing({ price: 28 }) },
    } as never);

    render(<Marketplace navigate={() => {}} />);
    fireEvent.click(await screen.findByText(/🏷 My listings/));

    const edit = await screen.findByText('Edit');
    fireEvent.click(edit);

    // Prefilled from the saved record rather than starting the seller over.
    expect((screen.getByPlaceholderText('e.g. Nairobi Roast Coffee — 500g') as HTMLInputElement).value)
      .toBe('Nairobi Roast Coffee — 500g');
    expect((screen.getByPlaceholderText('NC-500G-2026') as HTMLInputElement).value).toBe('NC-500G');
    expect(screen.getByText('Product images')).toBeInTheDocument();
    expect((screen.getByPlaceholderText('32.50') as HTMLInputElement).value).toBe('32.5');

    fireEvent.change(screen.getByPlaceholderText('32.50'), { target: { value: '28' } });
    fireEvent.click(screen.getByText('Save changes'));

    await waitFor(() => expect(marketplaceCatalog.update).toHaveBeenCalledTimes(1));
    const [id, patch] = vi.mocked(marketplaceCatalog.update).mock.calls[0];
    expect(id).toBe('6524a1b2c3d4e5f601020304');
    expect(patch.price).toBe(28);
    // The untouched parts of the record go back exactly as they were read, so a
    // price edit cannot silently drop the photographs or the spec sheet.
    expect(patch.media).toEqual([IMG_A, IMG_B]);
    expect(patch.attributes).toEqual(richListing().attributes);
    expect(patch.tags).toEqual(['coffee', 'single origin']);
    expect(patch.status).toBe('active');
  });

  test('the shop button hands the seller to the marketplace website when its address is configured', async () => {
    answerCatalog([richListing()]);
    // Shops are not created through the mallchain interface any more: the CTA
    // redirects to the marketplace main website (build-time config) instead of
    // opening a shop form. The saveShop seam stays open for that site, but this
    // UI never calls it.
    config.marketplaceSiteUrl = 'https://marketplace.example';
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      render(<Marketplace navigate={() => {}} />);
      fireEvent.click(await screen.findByText('🏪 My shop'));

      expect(openSpy).toHaveBeenCalledWith('https://marketplace.example', '_blank', 'noopener,noreferrer');
      expect(marketplaceCatalog.saveShop).not.toHaveBeenCalled();
      expect(screen.queryByText('Save shop')).not.toBeInTheDocument();
    } finally {
      openSpy.mockRestore();
      config.marketplaceSiteUrl = '';
    }
  });

  test('without the marketplace address the shop button explains the move instead of opening a form', async () => {
    answerCatalog([richListing()]);
    config.marketplaceSiteUrl = '';
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      render(<Marketplace navigate={() => {}} />);
      fireEvent.click(await screen.findByText('🏪 My shop'));

      expect(await screen.findByText(/Shops are created and edited on the marketplace website/)).toBeInTheDocument();
      expect(screen.getByText(/has not been given the marketplace website's address yet/)).toBeInTheDocument();
      expect(screen.queryByText('Save shop')).not.toBeInTheDocument();
      expect(openSpy).not.toHaveBeenCalled();
      expect(marketplaceCatalog.saveShop).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
      config.marketplaceSiteUrl = '';
    }
  });

  test('a guest can visit a seller\'s shop page and see the shop plus everything live', async () => {
    store.state.user.authed = false;
    store.commit();
    answerCatalog([richListing()]);
    vi.mocked(marketplaceCatalog.shopPage).mockResolvedValue({
      ok: true,
      data: {
        shop: shopRecord(),
        sellerAddress: SELLER_ONE,
        seller: { displayName: 'safari_beans', avatarUrl: null },
        listings: [richListing({ id: '6524a1b2c3d4e5f601020309', name: 'Green Beans — 1kg', price: 1.234567, media: [], primaryImage: null })],
        pagination: { page: 1, limit: 24, total: 1, pages: 1 },
        currency: CATALOG_BASE.currency,
      },
    } as never);

    render(<Marketplace navigate={() => {}} />);
    fireEvent.click(await screen.findByText('Details'));
    fireEvent.click(screen.getByText('🏪 Visit this shop'));

    expect(await screen.findByText('Family-run roastery since 2019. Orders ship daily by 4pm.')).toBeInTheDocument();
    expect(screen.getByText(/@safaribeans/)).toBeInTheDocument();
    expect(screen.getByText('Nairobi, Kenya')).toBeInTheDocument();
    expect(screen.getByText('Green Beans — 1kg')).toBeInTheDocument();
    expect(screen.getByText('1.234567 MALL')).toBeInTheDocument();
    expect(vi.mocked(marketplaceCatalog.shopPage).mock.calls[0][0]).toBe(SELLER_ONE);
    expect(marketplaceCatalog.shop).not.toHaveBeenCalled();
    expect(marketplaceCatalog.mine).not.toHaveBeenCalled();
    expect(marketplaceOrders.list).not.toHaveBeenCalled();
  });

  test('a guest cannot mount the seller form or reach its image uploader', async () => {
    store.state.user.authed = false;
    store.commit();
    answerCatalog([richListing()]);
    const navigate = vi.fn();

    const { container } = render(<Marketplace navigate={navigate} />);
    fireEvent.click(await screen.findByText('＋ Sell a product or service'));

    expect(navigate).toHaveBeenCalledWith('/auth?mode=login');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(container.querySelector('input[type="file"]')).toBeNull();
    expect(upload).not.toHaveBeenCalled();
    expect(marketplaceCatalog.create).not.toHaveBeenCalled();
  });

  test('a product whose images and details are unreadable still lets the buyer purchase it', async () => {
    // The shelf read is the one thing that must survive: a listing whose shop
    // join or media failed server-side still arrives with its price and address,
    // and checkout settles on-chain against those two.
    answerCatalog([legacyListing()]);
    vi.mocked(createEscrow).mockResolvedValue({ txHash: 'TX1', escrowId: 'escrow-9' });
    vi.mocked(requestMnemonic).mockResolvedValue('abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon');
    store.state.wallet.pinEncryptedMnemonic = 'encrypted-blob';
    store.commit();

    render(<Marketplace navigate={() => {}} />);
    fireEvent.click(await screen.findByText('Add to cart'));
    fireEvent.click(screen.getByText(/🛒 Cart \(1\)/));
    fireEvent.click(screen.getByText('Checkout (escrow)'));

    await waitFor(() => expect(createEscrow).toHaveBeenCalledTimes(1));
    expect(vi.mocked(createEscrow).mock.calls[0][0].seller).toBe(SELLER_ONE);
    expect(vi.mocked(createEscrow).mock.calls[0][0].amount).toBe('32500000');
  });
});
