/**
 * The marketplace admin window's listings table.
 *
 * What this pins down, in the order it would hurt to get wrong:
 *
 *  1. Moderation reads through `/catalog/manage`, not the public catalog feed.
 *     The storefront route hard-filters to `status: 'active'`, so a window
 *     built on it could never show the paused and removed rows it exists to
 *     review — and would report "no listings" to an admin whose query was
 *     refused, which is the opposite of honest.
 *  2. Pause and Remove go through the seller's own PATCH/DELETE routes with
 *     moderator authority, so there is exactly one moderation surface to keep
 *     in sync with what a seller can do.
 *  3. Removal is a two-step action (row → modal → confirm). A single click
 *     that takes a seller's product off the storefront is not something this
 *     window should be able to do by accident.
 *  4. Prices are shown in MALL, the unit escrow settles in — never with a
 *     currency symbol in front of a token amount.
 *  5. The window triages by kind and by chain registration, and shows the code
 *     the chain minted. A product and a service are moderated differently (a
 *     service's payout is gated on a job record the seller files, not on a
 *     parcel handed over), and a listing nobody signed to the chain is the one
 *     a buyer cannot verify for themselves — so both are columns and filters
 *     here, not details hidden on the storefront.
 *
 * Mounted through CategoryPage so a table that computes rows but fails to
 * render them still counts as a failure, the same way KycQueue.test.tsx does.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import CategoryPage from './CategoryPage';
import { adminApi } from '../../../services/adminApi';
import { marketplaceCatalog, type ChainAnchor, type ManagedListing } from '../../../services/marketplaceCatalog';
import { config } from '../../../services/config';
import { store } from '../../../store/store';

vi.mock('../../../services/adminApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/adminApi')>();
  return {
    ...actual,
    adminApi: {
      ...actual.adminApi,
      getTreasuryLedger: vi.fn(),
      listMarketplaceEscrows: vi.fn(),
    },
  };
});

vi.mock('../../../services/marketplaceCatalog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/marketplaceCatalog')>();
  return {
    ...actual,
    marketplaceCatalog: {
      ...actual.marketplaceCatalog,
      manage: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
    },
  };
});

const ADDRESS = 'mall1nma8m9jl3e5mscr0rrn93hq43thw7ve6xfee4f';

// Upload paths exactly as backend/src/routes/upload.js names them, and the same
// ones the storefront test uses: the account prefix is the ownership proof
// isOwnedAsset() checks, so a fixture without it would not be a real path.
const OWNER_ID = '507f1f77bcf86cd794355a12';
const IMG_A = `/uploads/products/${OWNER_ID}-1762000000000-beans-front.png`;
const IMG_B = `/uploads/products/${OWNER_ID}-1762000000001-beans-back.png`;

function listing(over: Partial<ManagedListing> = {}): ManagedListing {
  return {
    id: '6520f0000000000000000001',
    name: 'Nairobi Roast Coffee — 500g',
    kind: 'product',
    description: 'Single origin, whole bean.',
    seller: 'Safari Beans Co.',
    sellerAddress: ADDRESS,
    sellerUserId: 'user-1',
    price: 32.5,
    quantity: 12,
    img: '☕',
    cat: 'food',
    status: 'active',
    createdAt: '2026-11-01T08:00:00.000Z',
    updatedAt: '2026-11-02T08:00:00.000Z',
    ...over,
  };
}

/**
 * A chain registration as the API answers it.
 *
 * The default is the state that matters to a moderator: minted, and the node's
 * copy still matches the shelf's. `state: 'unregistered'` is what a listing
 * carries until its seller signs it to the chain, and that is the row the
 * window has to show as unverifiable rather than as an empty cell.
 *
 * The codes are the shapes the keeper actually mints (x/marketplace/types/keys.go):
 * `MLCL-<seq>-<check>` for the id, `MLCP-<CAT>-<seq>-<check>` for a product. Not
 * a bare `MLC-`, which is the backend's order-number namespace — the prefix was
 * chosen to stay out of it, and a fixture that ignored that would let a row
 * display an order number where a listing code belongs.
 */
function chain(over: Partial<ChainAnchor> = {}): ChainAnchor {
  return {
    listing_id: 'MLCL-000042-7Q',
    sku: 'MLCP-FOO-000042-XK',
    kind: 'product',
    state: 'active',
    content_hash: 'a'.repeat(64),
    current_hash: 'a'.repeat(64),
    chain_category: 'food',
    register_tx: 'AB12CD34EF56AB78CD90EF12AB34CD56',
    retire_tx: '',
    verified_at: 1764000000,
    hash_matches: true,
    ...over,
  };
}

const UNREGISTERED = {
  listing_id: '',
  sku: '',
  kind: 'product',
  state: 'unregistered',
  content_hash: '',
  current_hash: '',
  chain_category: '',
  register_tx: '',
  retire_tx: '',
  verified_at: 0,
  hash_matches: false,
} as ChainAnchor;

const MANAGE_OK = {
  listings: [
    listing(),
    listing({ id: '6520f0000000000000000002', name: 'Maasai Beaded Bracelet', status: 'paused', img: '📿', cat: 'fashion' }),
    listing({ id: '6520f0000000000000000003', name: 'Counterfeit Sunglasses', status: 'removed', img: '🕶', cat: 'other' }),
  ],
  pagination: { page: 1, limit: 50, total: 12, pages: 1 },
  counts: { active: 9, paused: 2, removed: 1 },
  kind_counts: { product: 8, service: 3 },
  chain_counts: { anchored: 4, retired: 1, stale_on_page: 1, stale_scope: 'page' },
  statuses: ['active', 'paused', 'removed'],
  categories: ['food', 'fashion'],
  kinds: ['product', 'service'],
  currency: { denom: 'stake', display: 'MALL', decimals: 6 },
};

async function renderWindow() {
  vi.mocked(adminApi.getTreasuryLedger).mockResolvedValue({ ok: true, data: { entries: [] } } as never);
  vi.mocked(adminApi.listMarketplaceEscrows).mockResolvedValue({ ok: true, data: { escrows: [] } } as never);
  vi.mocked(marketplaceCatalog.manage).mockResolvedValue({ ok: true, data: MANAGE_OK } as never);

  render(<CategoryPage category="marketplace" />);
  // Wait for a value only the loaded catalog can put on screen, not the
  // "Listings" heading — that is static text present from the first render, so
  // awaiting it returns while the reads are still in flight and every
  // row/census assertion below races the data (it failed ~1 run in 3, alone as
  // often as in parallel, on whichever assertion ran first). Rows, total and
  // counts are set in one batch after a single await in load(), so one row
  // proves the whole payload landed.
  await screen.findByText('Nairobi Roast Coffee — 500g');
}

/** The row for one product, so an assertion cannot pass on the wrong seller's listing. */
function rowFor(name: string) {
  return within(screen.getByText(name).closest('tr') as HTMLElement);
}

/**
 * The Chain code cell of one row.
 *
 * Scoped because `active` is a word the table uses twice per row — the listing's
 * moderation status and the code's registration state are independent, and a
 * paused listing can carry a live code. An unscoped query would pass on the
 * status chip and prove nothing about the anchor. The column is found by its
 * heading rather than a hard-coded index so the assertion survives a column
 * being added to its left.
 */
function chainCellFor(name: string) {
  const table = screen.getByText('Chain code').closest('table') as HTMLElement;
  const headers = [...table.querySelectorAll('th')];
  const at = headers.findIndex((h) => h.textContent?.trim() === 'Chain code');
  if (at < 0) throw new Error('the listings table has no Chain code column');
  const cells = (screen.getByText(name).closest('tr') as HTMLElement).querySelectorAll('td');
  return within(cells[at] as HTMLElement);
}

beforeEach(() => {
  store.state.user.role = 'superadmin';
  store.state.user.adminCategory = null;
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  store.state.user.role = 'user';
});

describe('Marketplace admin listings', () => {
  test('shows the paused and removed rows the storefront hides', async () => {
    await renderWindow();

    expect(screen.getByText('Nairobi Roast Coffee — 500g')).toBeTruthy();
    expect(screen.getByText('Maasai Beaded Bracelet')).toBeTruthy();
    expect(screen.getByText('Counterfeit Sunglasses')).toBeTruthy();
  });

  test('asks /catalog/manage for every status, not the active-only browse feed', async () => {
    await renderWindow();

    expect(marketplaceCatalog.manage).toHaveBeenCalledWith(expect.objectContaining({ status: 'all' }));
  });

  test('reports the whole-catalog census rather than a page count', async () => {
    await renderWindow();

    // Scoped to its own card: 9 is a count that appears elsewhere in a window
    // full of numbers, and a passing assertion there would prove nothing.
    // `parentElement`, not `closest('div')` — closest matches the label's own
    // div first, which is a sibling of the number, not its container.
    const card = within(screen.getByText('Listings in the catalog').parentElement as HTMLElement);
    expect(card.getByText('9')).toBeTruthy();
    expect(card.getByText('2 paused · 1 removed')).toBeTruthy();
  });

  test('prices a listing in MALL, the denom escrow holds', async () => {
    await renderWindow();

    expect(rowFor('Nairobi Roast Coffee — 500g').getByText('32.50 MALL')).toBeTruthy();
  });

  /**
   * What a moderator is actually looking at when they decide on a product.
   *
   * The window used to render `l.img` — the card glyph — and four table cells,
   * which meant a seller could upload ten photographs and the review surface
   * would still show a coffee-cup emoji. Worse, a listing with NO photographs
   * and one with a fallback glyph looked identical, so "the seller never
   * attached an image" was invisible at the exact surface that exists to catch
   * that. These rows now carry the seller's own first image (from the API
   * origin, through the same component the storefront card uses), how many
   * images are attached, and the brand/condition/seller's-own-code the record
   * holds. A product's code reads `SKU` and a job's reads `Ref`, the same words
   * the card uses, and neither is what the chain minted — that has its own
   * column, so the two cannot be mistaken for each other.
   */
  test('shows the seller’s photograph and the record a review decision rests on', async () => {
    const rich = listing({
      seller: 'Ada Omollo',
      media: [IMG_A, IMG_B],
      primaryImage: IMG_A,
      sku: 'NC-500G-2026',
      brand: 'Safari Beans',
      condition: 'new',
      tags: ['coffee'],
      attributes: [{ name: 'Net weight', value: '500 g' }],
      shop: { shopName: 'Safari Beans Co.', tagline: '', location: 'Nairobi', logoUrl: '' },
      sellerProfile: null,
    });
    vi.mocked(marketplaceCatalog.manage).mockResolvedValue({
      ok: true, data: { ...MANAGE_OK, listings: [rich] },
    } as never);
    vi.mocked(adminApi.getTreasuryLedger).mockResolvedValue({ ok: true, data: { entries: [] } } as never);
    vi.mocked(adminApi.listMarketplaceEscrows).mockResolvedValue({ ok: true, data: { escrows: [] } } as never);
    render(<CategoryPage category="marketplace" />);

    const img = await screen.findByAltText('Nairobi Roast Coffee — 500g');
    expect(img.getAttribute('src')).toBe(`${config.apiBaseUrl}/api/uploads/products/${OWNER_ID}-1762000000000-beans-front.png`);
    const row = rowFor('Nairobi Roast Coffee — 500g');
    expect(row.getByText('2 image(s) · brand Safari Beans · new · SKU NC-500G-2026')).toBeTruthy();
    // The shop is a live join, and it is shown when it is not the same string
    // the seller column already carries.
    expect(row.getByText('shop: Safari Beans Co.')).toBeTruthy();
    expect(row.queryByText('☕')).toBeNull();
  });

  test('says out loud when a listing has no photograph, rather than showing the glyph as if it were the product', async () => {
    await renderWindow();

    // The base fixture stores no media at all: the row falls back to the glyph
    // and counts zero images, which is the moderator's cue to ask for one.
    const row = rowFor('Nairobi Roast Coffee — 500g');
    expect(row.getByText('0 image(s)')).toBeTruthy();
    expect(row.getByText('☕')).toBeTruthy();
    expect(row.queryByAltText('Nairobi Roast Coffee — 500g')).toBeNull();
  });

  test('pauses through the seller route and restarts through the same one', async () => {
    await renderWindow();
    vi.mocked(marketplaceCatalog.update).mockResolvedValue({ ok: true, data: { listing: listing() } } as never);

    fireEvent.click(rowFor('Nairobi Roast Coffee — 500g').getByRole('button', { name: /Pause/i }));
    // The storefront's own partial-update route, with only the status key —
    // sending the whole listing would reset fields the moderator never touched.
    await waitFor(() =>
      expect(marketplaceCatalog.update).toHaveBeenCalledWith('6520f0000000000000000001', { status: 'paused' })
    );

    fireEvent.click(rowFor('Maasai Beaded Bracelet').getByRole('button', { name: /Restart/i }));
    await waitFor(() =>
      expect(marketplaceCatalog.update).toHaveBeenCalledWith('6520f0000000000000000002', { status: 'active' })
    );
  });

  test('removes only after a confirm, and never straight from the row', async () => {
    await renderWindow();
    vi.mocked(marketplaceCatalog.remove).mockResolvedValue({
      ok: true,
      data: { id: '6520f0000000000000000001', status: 'removed' },
    } as never);

    fireEvent.click(rowFor('Nairobi Roast Coffee — 500g').getByRole('button', { name: /Remove/i }));
    expect(marketplaceCatalog.remove).not.toHaveBeenCalled();

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Confirm removal/i }));
    await waitFor(() => expect(marketplaceCatalog.remove).toHaveBeenCalledWith('6520f0000000000000000001'));
  });

  test("leaves a removed listing with nothing to click — restoring it is the seller's call", async () => {
    await renderWindow();

    const row = rowFor('Counterfeit Sunglasses');
    expect(row.queryByRole('button', { name: /Pause|Restart|Remove/i })).toBeNull();
  });

  test('says the query failed instead of "no listings" when moderation is refused', async () => {
    vi.mocked(marketplaceCatalog.manage).mockResolvedValue({
      ok: false,
      error: 'category access denied',
      code: 403,
    } as never);
    vi.mocked(adminApi.getTreasuryLedger).mockResolvedValue({ ok: true, data: { entries: [] } } as never);
    vi.mocked(adminApi.listMarketplaceEscrows).mockResolvedValue({ ok: true, data: { escrows: [] } } as never);

    render(<CategoryPage category="marketplace" />);

    expect(await screen.findByText('category access denied')).toBeTruthy();
    expect(screen.queryByText(/No listings match this filter/)).toBeNull();
  });

  test('re-queries with the chosen status when the filter changes', async () => {
    await renderWindow();

    fireEvent.change(screen.getByLabelText('Filter listings by status'), { target: { value: 'paused' } });
    await waitFor(() =>
      expect(marketplaceCatalog.manage).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'paused' }))
    );
  });
});

/**
 * The two things a moderator needs to sort the shelf by now that a service sits
 * beside a product: what is being sold, and whether the chain knows about it.
 *
 * The kind matters because the payout gate differs — an order of a registered
 * listing is withheld until the seller records the delivery or the job, and a
 * buyer cannot release a service they never booked. The chain state matters
 * because an unregistered listing is the one a buyer cannot verify for
 * themselves, and on the deployed node that is every listing until the binary
 * carrying MsgRegisterListing is swapped in. A window that showed only products,
 * or that rendered an empty cell where "nobody signed this to the chain" belongs,
 * would hide exactly the queue that needs work.
 */
describe('Marketplace admin kind and chain state', () => {
  async function renderWith(listings: ManagedListing[], over: Record<string, unknown> = {}) {
    vi.mocked(adminApi.getTreasuryLedger).mockResolvedValue({ ok: true, data: { entries: [] } } as never);
    vi.mocked(adminApi.listMarketplaceEscrows).mockResolvedValue({ ok: true, data: { escrows: [] } } as never);
    vi.mocked(marketplaceCatalog.manage).mockResolvedValue({
      ok: true,
      data: { ...MANAGE_OK, listings, ...over },
    } as never);
    render(<CategoryPage category="marketplace" />);
    await screen.findByText(listings[0].name);
  }

  test('asks for every kind and every chain state when the window opens', async () => {
    await renderWindow();

    // The defaults are the unfiltered ones: a moderator who has not touched the
    // dropdowns must see the whole shelf, not a silently narrowed slice of it.
    expect(marketplaceCatalog.manage).toHaveBeenCalledWith(
      expect.not.objectContaining({ kind: expect.anything(), chain: expect.anything() })
    );
  });

  test('re-queries with the chosen kind and chain state', async () => {
    await renderWindow();

    fireEvent.change(screen.getByLabelText('Filter listings by what is being sold'), { target: { value: 'service' } });
    await waitFor(() =>
      expect(marketplaceCatalog.manage).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'service' }))
    );

    fireEvent.change(screen.getByLabelText('Filter listings by chain registration'), { target: { value: 'unanchored' } });
    await waitFor(() =>
      expect(marketplaceCatalog.manage).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: 'service', chain: 'unanchored' })
      )
    );
  });

  test('keeps the filter on the kind a refresh is asking for', async () => {
    await renderWindow();

    // The status dropdown proved this for one filter; the kind is the one the
    // poller would get wrong, because its callback closes over the render it
    // started in and reads a stale `kindFilter` unless the dropdown also writes
    // through a ref.
    fireEvent.change(screen.getByLabelText('Filter listings by what is being sold'), { target: { value: 'product' } });
    await waitFor(() =>
      expect(marketplaceCatalog.manage).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'product' }))
    );

    vi.mocked(marketplaceCatalog.manage).mockClear();
    // Scoped to the listings header: the window has a Refresh button per
    // section, and the escrow table has one too.
    const header = screen.getByLabelText('Filter listings by what is being sold').closest('.sec-title') as HTMLElement;
    fireEvent.click(within(header).getByRole('button', { name: /^Refresh$/ }));
    await waitFor(() =>
      expect(marketplaceCatalog.manage).toHaveBeenCalledWith(expect.objectContaining({ kind: 'product' }))
    );
  });

  test('counts products and services across the catalog, not the page', async () => {
    // Two rows on screen, a census of eleven in the catalog: the card reads the
    // census, the same way the status card does.
    await renderWith([
      listing(),
      listing({ id: '6520f00000000000000000aa', name: 'Leak repair', kind: 'service', img: '🔧', cat: 'home' }),
    ]);

    const card = within(screen.getByText('Products / services').parentElement as HTMLElement);
    expect(card.getByText('8 / 3')).toBeTruthy();
  });

  test('says how much of the catalog carries a code, and which rows the node disagrees with', async () => {
    await renderWith([listing()], {
      counts: { active: 9, paused: 2, removed: 1 },
      chain_counts: { anchored: 4, retired: 1, stale_on_page: 2, stale_scope: 'page' },
    });

    const card = within(screen.getByText('Carrying a chain code').parentElement as HTMLElement);
    // 4 of the 12 listings that exist (9 + 2 + 1), because a removed listing
    // still holds its code on the chain.
    expect(card.getByText('4 / 12')).toBeTruthy();
    // The stale figure is page-scoped by construction, so it is worded as the
    // rows on screen rather than as a catalog count the API cannot produce.
    expect(card.getByText('1 retired · 2 of these rows edited after anchoring')).toBeTruthy();
  });

  test('shows nothing in the census cards until the catalog answers, rather than a zero', async () => {
    // An API older than the chain codes returns neither census. A card that
    // rendered `0 / 0` would tell a moderator nobody has registered a listing;
    // the route simply does not have the field.
    await renderWith([listing()], { kind_counts: undefined, chain_counts: undefined });

    expect(within(screen.getByText('Products / services').parentElement as HTMLElement).getByText('—')).toBeTruthy();
    expect(within(screen.getByText('Carrying a chain code').parentElement as HTMLElement).getByText('—')).toBeTruthy();
  });

  test('marks a service row as a service', async () => {
    await renderWith([
      listing(),
      listing({ id: '6520f00000000000000000ab', name: 'Leak repair', kind: 'service', img: '🔧', cat: 'home', sku: 'PLB-NBO-01' }),
    ]);

    expect(rowFor('Leak repair').getByText('🔧 service')).toBeTruthy();
    // A job's own code reads `Ref`, the word the card uses, because a service
    // carries no stock unit; a product's still reads `SKU`.
    expect(rowFor('Leak repair').getByText('0 image(s) · Ref PLB-NBO-01')).toBeTruthy();
    // A product is not badged, so the chip means "this one is a job" rather
    // than tagging every row.
    expect(rowFor('Nairobi Roast Coffee — 500g').queryByText('🔧 service')).toBeNull();
  });

  test('shows the chain-minted pair, and keeps it distinct from the seller’s own reference', async () => {
    await renderWith([
      listing({
        sku: 'NC-500G-2026',
        chain: chain(),
      }),
    ]);

    const row = rowFor('Nairobi Roast Coffee — 500g');
    expect(chainCellFor('Nairobi Roast Coffee — 500g').getByText('MLCL-000042-7Q')).toBeTruthy();
    expect(chainCellFor('Nairobi Roast Coffee — 500g').getByText('MLCP-FOO-000042-XK')).toBeTruthy();
    expect(chainCellFor('Nairobi Roast Coffee — 500g').getByText('active')).toBeTruthy();
    // The seller's stock code stays in the product cell, labelled as theirs:
    // two sellers may both print "NC-500G", and only the chain code is unique.
    // One text node, so the whole meta line is matched.
    expect(row.getByText('0 image(s) · SKU NC-500G-2026')).toBeTruthy();
  });

  test("shows a job's code as an MLCS- code, because the chain bakes the kind into it", async () => {
    await renderWith([
      listing({
        name: 'Solar Panel Cleaning — Nairobi',
        kind: 'service',
        sku: 'PLB-NBO-01',
        chain: chain({ kind: 'service', listing_id: 'MLCL-000007-QR', sku: 'MLCS-CLE-000007-QR', chain_category: 'cleaning' }),
      }),
    ]);

    // A moderator deciding between a parcel and a job reads the code prefix as
    // the chain's own statement of which it is — a service row that displayed a
    // product code would point the release decision at the wrong evidence.
    const cell = chainCellFor('Solar Panel Cleaning — Nairobi');
    expect(cell.getByText('MLCL-000007-QR')).toBeTruthy();
    expect(cell.getByText('MLCS-CLE-000007-QR')).toBeTruthy();
    expect(rowFor('Solar Panel Cleaning — Nairobi').getByText('🔧 service')).toBeTruthy();
  });

  test('says the seller never signed a listing to the chain, instead of leaving the cell blank', async () => {
    await renderWith([listing({ chain: UNREGISTERED })]);

    expect(chainCellFor('Nairobi Roast Coffee — 500g').getByText('not registered')).toBeTruthy();
  });

  test('shows a signed-but-unread registration as pending, not as missing', async () => {
    await renderWith([
      listing({ chain: chain({ listing_id: '', sku: '', state: 'pending' }) }),
    ]);

    expect(chainCellFor('Nairobi Roast Coffee — 500g').getByText('signed, not read back')).toBeTruthy();
  });

  test('flags a code the node no longer agrees with, because it stops proving the listing', async () => {
    await renderWith([listing({ chain: chain({ hash_matches: false }) })]);

    // The chip changes from `active` to a named state: a moderator who sees
    // "active" would read the code as still matching the copy on the shelf,
    // which is the one thing it no longer does after an edit.
    const cell = chainCellFor('Nairobi Roast Coffee — 500g');
    expect(cell.getByText('edited after anchoring')).toBeTruthy();
    expect(cell.queryByText('active')).toBeNull();
    // The code itself is still shown — it is the listing's identity even when
    // the anchor no longer vouches for the current copy.
    expect(cell.getByText('MLCL-000042-7Q')).toBeTruthy();
  });

  test('shows a retired code as retired rather than as an unregistered listing', async () => {
    await renderWith([listing({ chain: chain({ state: 'retired' }) })]);

    const cell = chainCellFor('Nairobi Roast Coffee — 500g');
    expect(cell.getByText('retired')).toBeTruthy();
    expect(cell.getByText('MLCL-000042-7Q')).toBeTruthy();
  });
});
