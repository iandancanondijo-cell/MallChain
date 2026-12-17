/**
 * Component-level test for Marketplace — this feature used to be a pure
 * local/localStorage simulation (checkout/advance-status/dispute all went
 * through store.applyTx/store.credit, never a network call), the same
 * "looks wired up, isn't" pattern the original WalletSend bug had. This
 * drives the actual checkout flow through user interaction and asserts a
 * real signed escrow transaction is what actually gets built, not that the
 * service layer alone works (marketplaceTx.test.ts already covers that).
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import Marketplace, { type Product } from './Marketplace';
import { store } from '../../store/store';
import { createEscrow, releaseFunds, openDispute, MarketplaceTxError } from '../../services/marketplaceTx';
import { requestMnemonic } from '../../services/mnemonicAccess';
import { marketplaceApi } from '../../services/marketplaceApi';
import { marketplaceCatalog } from '../../services/marketplaceCatalog';
import { marketplaceOrders, type RecordedOrder } from '../../services/marketplaceOrders';
import { api } from '../../services/api';
import { ToastHost } from '../../components/ui';

// The storefront's shelf is a network read (GET /api/marketplace/catalog), so
// these suites control what the catalog returns instead of letting a request
// leave jsdom. Nothing here is demo data: the fixtures are what a test *answers
// with*, and one of them is deliberately an empty catalog.
vi.mock('../../services/marketplaceCatalog', async (importActual) => {
  const actual = await importActual<typeof import('../../services/marketplaceCatalog')>();
  return {
    ...actual,
    marketplaceCatalog: {
      list: vi.fn(),
      get: vi.fn(),
      mine: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      // The shop half of the surface (GET/PUT /catalog/store and
      // GET /catalog/store/:address). Stubbed here so a suite that never opens
      // one of those panels still cannot reach the network.
      shop: vi.fn(),
      saveShop: vi.fn(),
      shopPage: vi.fn(),
      // The kind switch and the chain badge read two more endpoints; without a
      // stub here the shelf throws on mount and every test in the file reports
      // that instead of the behaviour it is about.
      serviceTaxonomy: vi.fn(),
      chainStatus: vi.fn(),
      resolveCode: vi.fn(),
      attachChainCode: vi.fn(),
      // Reviews are read when the detail modal opens; writing them is gated on
      // the viewer state the list call returns.
      listReviews: vi.fn(),
      submitReview: vi.fn(),
      updateReview: vi.fn(),
      deleteReview: vi.fn(),
    },
  };
});

const EMPTY_CATALOG = {
  listings: [],
  pagination: { page: 1, limit: 60, total: 0, pages: 0 },
  categories: ['food', 'fashion', 'home', 'tech'],
  currency: { denom: 'stake', display: 'MALL', decimals: 6 },
};

vi.mock('../../services/marketplaceTx', () => ({
  createEscrow: vi.fn(),
  releaseFunds: vi.fn(),
  openDispute: vi.fn(),
  MarketplaceTxError: class MarketplaceTxError extends Error {},
}));

vi.mock('../../services/mnemonicAccess', () => ({
  requestMnemonic: vi.fn(),
}));

vi.mock('../../services/marketplaceApi', () => ({
  marketplaceApi: { getEscrow: vi.fn(), listEscrows: vi.fn() },
}));

// Order records are a network read/write too (GET/POST /api/marketplace/orders).
// The pure helpers stay real — mergeOrders/toLocalOrder are what the component
// uses to turn a server receipt into a row — and only the four calls are stubbed.
vi.mock('../../services/marketplaceOrders', async (importActual) => {
  const actual = await importActual<typeof import('../../services/marketplaceOrders')>();
  return {
    ...actual,
    marketplaceOrders: { create: vi.fn(), list: vi.fn(), get: vi.fn(), update: vi.fn() },
  };
});

// Checkout raises a notification after escrow settles. Keep that side effect in
// the test boundary: otherwise the store's deferred import sends a real request
// to a notification service that is intentionally not running in this suite.
vi.mock('../../services/notificationFeed', () => ({
  notificationFeed: { pushDevice: vi.fn() },
}));

const BUYER_ADDRESS = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
const MNEMONIC = Array(12).fill('abandon').join(' ');

// Injected through the component's `products` seam so the escrow flow can be
// driven without a catalog round-trip. The addresses are shaped like accounts,
// not actual ones: nothing here should be a funded wallet anyone owns.
const SELLER_ONE = 'mall1sellershareaddressxxxxxxxxxxxxxxxx';
const SELLER_TWO = 'mall1sellershoptwoaddressxxxxxxxxxxxxxxxx';

vi.mock('../../hooks/useAddressBook', () => ({
  useAddressBook: () => ({ contacts: [{ id: 'seller-contact', label: 'Safari Beans Co.', address: SELLER_ONE, network: 'mainnet', createdAt: 1 }], loading: false, error: '', reload: vi.fn() }),
}));

const CATALOG: Product[] = [
  { id: 'prod-1', name: 'Nairobi Roast Coffee — 500g', seller: 'Safari Beans Co.', sellerAddress: SELLER_ONE, price: 32.5, rating: 4.8, img: '☕', cat: 'Food' },
  { id: 'prod-2', name: 'Maasai Beaded Bracelet', seller: 'Maa Crafts', sellerAddress: SELLER_TWO, price: 14.0, rating: 4.9, img: '📿', cat: 'Fashion' },
];

// What POST/GET /api/marketplace/orders answers: the shape
// backend/src/routes/marketplaceOrders.js `toPublicOrder` emits, with the
// server-issued id that replaces the storefront's old `ord-…`.
function serverOrder(overrides: Partial<RecordedOrder> = {}): RecordedOrder {
  const created = new Date('2026-11-12T08:00:00.000Z');
  return {
    id: 'MLC-261112-ABCDEF01',
    orderNumber: 'MLC-261112-ABCDEF01',
    items: [{ listingId: 'prod-1', name: 'Nairobi Roast Coffee — 500g', qty: 1, price: 32.5 }],
    itemNames: ['Nairobi Roast Coffee — 500g'],
    total: 32.5,
    amountBaseUnits: '32500000',
    denom: 'stake',
    currency: { denom: 'stake', display: 'MALL', decimals: 6 },
    status: 'processing',
    buyerAddress: BUYER_ADDRESS,
    sellerAddress: SELLER_ONE,
    escrowId: 'escrow-1',
    createTxHash: 'ESCROWTXHASH',
    releaseTxHash: '',
    disputeTxHash: '',
    escrowVerified: true,
    description: 'Nairobi Roast Coffee — 500g',
    disputeWindowSeconds: 604800,
    createdAt: created.toISOString(),
    ts: created.getTime(),
    updatedAt: created.toISOString(),
    ...overrides,
  };
}

function disputedEscrow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'escrow-1',
    buyer: BUYER_ADDRESS,
    seller: SELLER_ONE,
    amount: '32500000',
    denom: 'stake',
    description: 'Nairobi Roast Coffee — 500g',
    status: 'disputed',
    lockedFunds: '32500000',
    createdAt: Math.floor(Date.now() / 1000) - 604800,
    releaseTime: Math.floor(Date.now() / 1000) - 1,
    disputeWindow: 604800,
    ...overrides,
  };
}

/**
 * Open the orders panel through its badge, waiting for the count the read put
 * there.
 *
 * Every call site used `getByText(/📦 Orders (1)/)` immediately after awaiting
 * the *call* (`marketplaceOrders.list` having been invoked, or a create
 * resolving), which is not the same as the response having rendered — under a
 * busy machine the button still read "(0)", so the click threw and the rest of
 * the assertions never ran. Six tests failed that way, alone and in parallel.
 */
async function openOrders(count = 1) {
  const badge = await screen.findByText(new RegExp(`📦 Orders \\(${count}\\)`));
  fireEvent.click(badge);
  return badge;
}

describe('Marketplace checkout', () => {
  beforeEach(() => {
    store.reset();
    vi.mocked(createEscrow).mockReset();
    vi.mocked(releaseFunds).mockReset();
    vi.mocked(openDispute).mockReset();
    vi.mocked(marketplaceApi.getEscrow).mockReset();
    vi.mocked(requestMnemonic).mockReset();
    vi.mocked(requestMnemonic).mockResolvedValue(MNEMONIC);
    for (const fn of [marketplaceCatalog.list, marketplaceCatalog.get, marketplaceCatalog.mine,
      marketplaceCatalog.create, marketplaceCatalog.update, marketplaceCatalog.remove,
      marketplaceCatalog.shop, marketplaceCatalog.saveShop, marketplaceCatalog.shopPage,
      marketplaceCatalog.serviceTaxonomy, marketplaceCatalog.chainStatus,
      marketplaceCatalog.resolveCode, marketplaceCatalog.attachChainCode,
      marketplaceCatalog.listReviews, marketplaceCatalog.submitReview,
      marketplaceCatalog.updateReview, marketplaceCatalog.deleteReview] as const) {
      vi.mocked(fn as never).mockReset();
    }
    vi.mocked(marketplaceCatalog.listReviews).mockResolvedValue({
      ok: true,
      data: {
        ok: true,
        listingId: 'prod-1',
        reviews: [],
        summary: { average: null, count: 0, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } },
        pagination: { page: 1, limit: 20, total: 0, pages: 0 },
        viewer: { signedIn: false, hasPurchased: false, canReview: false, myReview: null },
      },
    } as never);
    // Registry health and the job vocabulary are read on mount / on the sell
    // form. Answering them with the least the routes ever return keeps these
    // shelf tests about the shelf.
    vi.mocked(marketplaceCatalog.chainStatus).mockResolvedValue({
      ok: true, data: { reachable: true, codes_minted: 0 },
    } as never);
    vi.mocked(marketplaceCatalog.serviceTaxonomy).mockResolvedValue({
      ok: true, data: { units: [], scheduling: [], locations: [], recurrence: [], types: [] },
    } as never);
    vi.mocked(marketplaceOrders.create).mockReset();
    vi.mocked(marketplaceOrders.list).mockReset();
    vi.mocked(marketplaceOrders.update).mockReset();
    // Default: the order service cannot be reached. A purchase whose escrow is
    // already locked must still show up, as an honest device-local row.
    vi.mocked(marketplaceOrders.create).mockResolvedValue({ ok: false, error: 'order service unreachable' } as never);
    vi.mocked(marketplaceOrders.list).mockResolvedValue({
      ok: true, data: { ok: true, orders: [], total: 0, limit: 50, statuses: [], currency: { denom: 'stake', display: 'MALL', decimals: 6 } },
    } as never);
    vi.mocked(marketplaceOrders.update).mockResolvedValue({ ok: true, data: { ok: true, order: serverOrder() } } as never);
    // These are account checkout flows, not anonymous browsing flows. The
    // account gate is intentional; the fixture must describe the signed-in
    // buyer whose wallet is about to sign escrow.
    store.state.user.authed = true;
    store.state.wallet.address = BUYER_ADDRESS;
    // Escrow is addressed from the account's linked wallet, which the server
    // reads off the account rather than the request, so the buyer's fixture has
    // to carry one.
    store.state.user.walletAddress = BUYER_ADDRESS;
    store.state.wallet.pinEncryptedMnemonic = 'encrypted-blob';
    store.commit();
  });

  test('a saved seller contact filters the storefront without changing escrow recipients', async () => {
    render(<Marketplace navigate={() => {}} products={CATALOG} />);
    expect(screen.getByText('Maasai Beaded Bracelet')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Find a saved seller' }));
    fireEvent.click(screen.getByRole('button', { name: /Safari Beans Co/ }));
    expect(screen.queryByText('Maasai Beaded Bracelet')).toBeNull();
    expect(screen.getByText('Nairobi Roast Coffee — 500g')).toBeInTheDocument();
    expect(createEscrow).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Show all sellers' }));
    expect(screen.getByText('Maasai Beaded Bracelet')).toBeInTheDocument();
  });

  test('adding a product and checking out builds and broadcasts a real MsgCreateEscrow, not a local simulation', async () => {
    vi.mocked(createEscrow).mockResolvedValue({ txHash: 'ESCROWTXHASH', escrowId: 'escrow-1' });

    render(<Marketplace navigate={() => {}} products={CATALOG} />);

    const firstProductCard = screen.getAllByText('Add to cart')[0].closest('.c-card') as HTMLElement;
    const productName = within(firstProductCard).getByText(/./, { selector: '.nm' }).textContent;
    fireEvent.click(within(firstProductCard).getByText('Add to cart'));

    fireEvent.click(screen.getByText(/🛒 Cart \(1\)/));
    fireEvent.click(screen.getByText('Checkout (escrow)'));

    await waitFor(() => expect(createEscrow).toHaveBeenCalledTimes(1));

    const call = vi.mocked(createEscrow).mock.calls[0][0];
    expect(call.mnemonic).toBe(MNEMONIC);
    expect(call.buyer).toBe(BUYER_ADDRESS);
    // The seller on the escrow is the address the listing carries, taken
    // through to the chain rather than replaced with a local stand-in.
    expect(call.seller).toMatch(/^mall1[a-z0-9]{20,}$/);
    expect(call.description).toContain(productName);

    // Order should now be recorded with the real escrow id/tx hash the
    // (mocked) chain call returned, not a locally-fabricated one.
    await openOrders();
    expect(await screen.findByText(/Escrow #escrow-1/)).toBeInTheDocument();
  });

  test('checkout gives the purchase a server-issued order id and records priced lines', async () => {
    vi.mocked(createEscrow).mockResolvedValue({ txHash: 'ESCROWTXHASH', escrowId: 'escrow-1' });
    vi.mocked(marketplaceOrders.create).mockResolvedValue({ ok: true, created: true, data: { ok: true, created: true, order: serverOrder() } } as never);

    render(<Marketplace navigate={() => {}} products={CATALOG} />);

    fireEvent.click(screen.getAllByText('Add to cart')[0]);
    fireEvent.click(screen.getByText(/🛒 Cart \(1\)/));
    fireEvent.click(screen.getByText('Checkout (escrow)'));

    await waitFor(() => expect(marketplaceOrders.create).toHaveBeenCalledTimes(1));
    const payload = vi.mocked(marketplaceOrders.create).mock.calls[0][0];
    expect(payload.sellerAddress).toBe(SELLER_ONE);
    expect(payload.buyerAddress).toBe(BUYER_ADDRESS);
    expect(payload.escrowId).toBe('escrow-1');
    expect(payload.createTxHash).toBe('ESCROWTXHASH');
    // The receipt carries quantity and unit price, not one row per cart unit,
    // because the server re-derives the total from them.
    expect(payload.items).toEqual([{ listingId: 'prod-1', name: 'Nairobi Roast Coffee — 500g', qty: 1, price: 32.5 }]);
    expect(payload.total).toBe(32.5);

    await openOrders();
    expect(await screen.findByText('MLC-261112-ABCDEF01')).toBeInTheDocument();
    expect(screen.getByText(/amount verified on-chain/)).toBeInTheDocument();
    // Saved, so the retry affordance is not offered.
    expect(screen.queryByText('On this device only')).toBeNull();
    expect(screen.queryByText('Save to account')).toBeNull();
  });

  test('shows six-decimal prices and escrows the exact displayed total', async () => {
    vi.mocked(createEscrow).mockResolvedValue({ txHash: 'PRECISETX', escrowId: 'escrow-precise' });
    const precise: Product[] = [
      { ...CATALOG[0], id: 'precise-1', price: 1.234567 },
      { ...CATALOG[0], id: 'precise-2', name: 'Smallest settleable unit', price: 0.000001 },
    ];

    render(<Marketplace navigate={() => {}} products={precise} />);
    expect(screen.getByText('1.234567 MALL')).toBeInTheDocument();
    expect(screen.getByText('0.000001 MALL')).toBeInTheDocument();

    fireEvent.click(screen.getAllByText('Add to cart')[0]);
    fireEvent.click(screen.getByText('Add to cart'));
    fireEvent.click(screen.getByText(/🛒 Cart \(2\)/));
    expect(screen.getByText('1.234568 MALL')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Checkout (escrow)'));
    await waitFor(() => expect(createEscrow).toHaveBeenCalledTimes(1));
    expect(vi.mocked(createEscrow).mock.calls[0][0].amount).toBe('1234568');
    await waitFor(() => expect(marketplaceOrders.create).toHaveBeenCalledTimes(1));
  });

  test('cart line totals use exact base-unit arithmetic instead of exposing float drift', async () => {
    const tiny: Product[] = [{ ...CATALOG[0], id: 'tiny-unit', name: 'Smallest unit bulk item', price: 0.000001 }];
    store.state.marketplace.cart.push({ id: 'tiny-unit', qty: 293 });
    store.commit();
    await act(async () => {
      render(<Marketplace navigate={() => {}} products={tiny} />);
    });

    fireEvent.click(screen.getByText(/🛒 Cart \(293\)/));

    // The line and the cart total are both 293 base units. Number multiplication
    // used to render the line as 0.00029299999999999997 MALL.
    expect(screen.getAllByText('0.000293 MALL')).toHaveLength(2);
    expect(screen.queryByText(/0\.000292999/)).toBeNull();
    expect(createEscrow).not.toHaveBeenCalled();
  });

  test('cart line totals retain at least two decimal places', async () => {
    store.state.marketplace.cart.push(
      { id: 'prod-1', qty: 1 },
      { id: 'prod-2', qty: 1 },
    );
    store.commit();
    render(<Marketplace navigate={() => {}} products={CATALOG} />);

    fireEvent.click(screen.getByText(/🛒 Cart \(2\)/));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('32.50 MALL')).toBeInTheDocument();
    expect(within(dialog).getByText('14.00 MALL')).toBeInTheDocument();
  });

  test('refuses a legacy price finer than six decimals before requesting a signature', async () => {
    const incompatible: Product[] = [{ ...CATALOG[0], price: 1.2345678 }];
    render(<><Marketplace navigate={() => {}} products={incompatible} /><ToastHost /></>);
    expect(screen.getByText('1.2345678 MALL')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Add to cart'));
    fireEvent.click(screen.getByText(/🛒 Cart \(1\)/));
    fireEvent.click(screen.getByText('Checkout (escrow)'));

    expect(await screen.findByText(/must be a positive MALL amount with no more than six decimal places/)).toBeInTheDocument();
    expect(requestMnemonic).not.toHaveBeenCalled();
    expect(createEscrow).not.toHaveBeenCalled();
  });

  test('refuses a stale cart item before requesting a signature or reporting success', async () => {
    store.state.marketplace.cart.push({ id: 'delisted-product', qty: 1 });
    store.commit();
    render(<><Marketplace navigate={() => {}} products={CATALOG} /><ToastHost /></>);

    fireEvent.click(screen.getByText(/🛒 Cart \(1\)/));
    fireEvent.click(screen.getByText('Checkout (escrow)'));

    expect(await screen.findByText(/one or more cart items are no longer available/)).toBeInTheDocument();
    expect(requestMnemonic).not.toHaveBeenCalled();
    expect(createEscrow).not.toHaveBeenCalled();
    expect(store.state.marketplace.cart).toEqual([{ id: 'delisted-product', qty: 1 }]);
    expect(store.state.marketplace.orders).toHaveLength(0);
    expect(screen.queryByText(/Escrow locked for/)).toBeNull();
  });

  test('keeps completed escrows and only unattempted cart lines after a later seller fails', async () => {
    vi.mocked(createEscrow)
      .mockResolvedValueOnce({ txHash: 'FIRSTTX', escrowId: 'escrow-first' })
      .mockRejectedValueOnce(new MarketplaceTxError('second seller broadcast failed'));
    render(<><Marketplace navigate={() => {}} products={CATALOG} /><ToastHost /></>);

    const addButtons = screen.getAllByText('Add to cart');
    fireEvent.click(addButtons[0]);
    fireEvent.click(addButtons[1]);
    fireEvent.click(screen.getByText(/🛒 Cart \(2\)/));
    fireEvent.click(screen.getByText('Checkout (escrow)'));

    expect(await screen.findByText(/1 seller order\(s\) completed; remaining items stay in your cart/)).toBeInTheDocument();
    expect(createEscrow).toHaveBeenCalledTimes(2);
    expect(store.state.marketplace.orders).toHaveLength(1);
    expect(store.state.marketplace.orders[0].escrowId).toBe('escrow-first');
    expect(store.state.marketplace.cart).toEqual([{ id: 'prod-2', qty: 1 }]);

    // Retry signs only the failed seller. The first real escrow is not created
    // a second time just because checkout stopped midway.
    vi.mocked(createEscrow).mockResolvedValueOnce({ txHash: 'SECONDTX', escrowId: 'escrow-second' });
    fireEvent.click(screen.getByText('Checkout (escrow)'));
    await waitFor(() => expect(createEscrow).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(store.state.marketplace.cart).toHaveLength(0));
    expect(store.state.marketplace.orders).toHaveLength(2);
    expect(vi.mocked(createEscrow).mock.calls.map(([call]) => call.seller)).toEqual([
      SELLER_ONE, SELLER_TWO, SELLER_TWO,
    ]);
  });

  test('a receipt the order service refused stays visible as device-local and can be saved later', async () => {
    vi.mocked(createEscrow).mockResolvedValue({ txHash: 'ESCROWTXHASH', escrowId: 'escrow-1' });
    store.state.user.authed = true;
    store.commit();
    vi.mocked(marketplaceOrders.create)
      .mockResolvedValueOnce({ ok: false, error: 'order service unreachable' } as never)
      .mockResolvedValueOnce({ ok: true, created: true, data: { ok: true, created: true, order: serverOrder() } } as never);

    render(<Marketplace navigate={() => {}} products={CATALOG} />);

    fireEvent.click(screen.getAllByText('Add to cart')[0]);
    fireEvent.click(screen.getByText(/🛒 Cart \(1\)/));
    fireEvent.click(screen.getByText('Checkout (escrow)'));
    await waitFor(() => expect(marketplaceOrders.create).toHaveBeenCalledTimes(1));

    // The purchase is real (escrow locked) even though the record failed, so
    // it must appear — flagged, not hidden and not dressed up as saved.
    await openOrders();
    expect(await screen.findByText('On this device only')).toBeInTheDocument();
    expect(screen.getByText(/order service unreachable/)).toBeInTheDocument();
    expect(screen.getByText(/Escrow #escrow-1/)).toBeInTheDocument();

    fireEvent.click(screen.getByText('Save to account'));
    expect(await screen.findByText('MLC-261112-ABCDEF01')).toBeInTheDocument();
    expect(screen.queryByText('On this device only')).toBeNull();
  });

  test('a signed-in tab loads the account\'s orders instead of showing only this device\'s', async () => {
    store.state.user.authed = true;
    store.commit();
    vi.mocked(marketplaceOrders.list).mockResolvedValue({
      ok: true,
      data: { ok: true, orders: [serverOrder()], total: 1, limit: 50, statuses: ['processing'], currency: { denom: 'stake', display: 'MALL', decimals: 6 } },
    } as never);

    render(<Marketplace navigate={() => {}} products={CATALOG} />);

    await waitFor(() => expect(marketplaceOrders.list).toHaveBeenCalled());
    await openOrders();
    expect(await screen.findByText('MLC-261112-ABCDEF01')).toBeInTheDocument();
    expect(screen.getByText(/Order history from your account/)).toBeInTheDocument();
  });

  test('a recorded receipt with no escrow says the amount is not a chain fact', async () => {
    store.state.user.authed = true;
    store.commit();
    vi.mocked(marketplaceOrders.list).mockResolvedValue({
      ok: true,
      data: {
        ok: true,
        orders: [serverOrder({ escrowId: '', escrowVerified: false })],
        total: 1,
        limit: 50,
        statuses: ['processing'],
        currency: { denom: 'stake', display: 'MALL', decimals: 6 },
      },
    } as never);

    render(<Marketplace navigate={() => {}} products={CATALOG} />);

    await waitFor(() => expect(marketplaceOrders.list).toHaveBeenCalled());
    await openOrders();
    expect(await screen.findByText(/No on-chain escrow recorded/)).toBeInTheDocument();
    expect(screen.queryByText(/amount verified on-chain/)).toBeNull();
  });

  test('advancing a recorded order updates the account record, not just localStorage', async () => {
    vi.mocked(createEscrow).mockResolvedValue({ txHash: 'ESCROWTXHASH', escrowId: 'escrow-1' });
    store.state.user.authed = true;
    store.commit();
    vi.mocked(marketplaceOrders.create).mockResolvedValue({ ok: true, created: true, data: { ok: true, created: true, order: serverOrder() } } as never);
    vi.mocked(marketplaceOrders.list).mockResolvedValue({
      ok: true,
      data: { ok: true, orders: [serverOrder()], total: 1, limit: 50, statuses: ['processing'], currency: { denom: 'stake', display: 'MALL', decimals: 6 } },
    } as never);

    render(<Marketplace navigate={() => {}} products={CATALOG} />);
    await waitFor(() => expect(marketplaceOrders.list).toHaveBeenCalled());

    await openOrders();
    fireEvent.click(await screen.findByText('Advance status'));

    await waitFor(() => expect(marketplaceOrders.update).toHaveBeenCalledWith('MLC-261112-ABCDEF01', { status: 'shipped' }));
  });

  test('a dispute does not promise automatic release or built-in arbitration', async () => {
    vi.mocked(openDispute).mockResolvedValue({ txHash: 'DISPUTETX' } as never);
    store.state.marketplace.orders.push({
      id: 'ord-dispute-copy', items: ['Nairobi Roast Coffee — 500g'], total: 32.5,
      status: 'processing', ts: Date.now(), escrowId: 'escrow-1', sellerAddress: SELLER_ONE,
      createTxHash: 'ESCROWTXHASH', recorded: true,
    });
    store.commit();

    render(<><Marketplace navigate={() => {}} products={CATALOG} /><ToastHost /></>);
    await openOrders();
    fireEvent.click(await screen.findByText('File dispute'));

    await waitFor(() => expect(openDispute).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/seller approves a refund or, after the dispute window, the buyer releases them to the seller/)).toBeInTheDocument();
    expect(screen.getByText(/nothing resolves automatically/)).toBeInTheDocument();
    expect(screen.queryByText(/release automatically once the dispute window passes/)).toBeNull();
    expect(screen.getByText('Release to seller')).toBeInTheDocument();
    expect(releaseFunds).not.toHaveBeenCalled();
  });

  test('a disputed order checks the chain release time and does not sign before it elapses', async () => {
    const releaseTime = Math.floor(Date.now() / 1000) + 3600;
    vi.mocked(marketplaceApi.getEscrow).mockResolvedValue({
      ok: true, data: { escrow: disputedEscrow({ releaseTime }) },
    } as never);
    store.state.marketplace.orders.push({
      id: 'ord-dispute-future', items: ['Nairobi Roast Coffee — 500g'], total: 32.5,
      status: 'disputed', ts: Date.now(), escrowId: 'escrow-1', sellerAddress: SELLER_ONE,
      createTxHash: 'ESCROWTXHASH', recorded: true,
    });
    store.commit();

    render(<><Marketplace navigate={() => {}} products={CATALOG} /><ToastHost /></>);
    await openOrders();
    fireEvent.click(await screen.findByText('Release to seller'));

    await waitFor(() => expect(marketplaceApi.getEscrow).toHaveBeenCalledWith('escrow-1'));
    const blockedMessage = await screen.findByText(/on-chain dispute window has not elapsed/);
    expect(blockedMessage.closest('.toast')).toHaveClass('warning');
    expect(requestMnemonic).not.toHaveBeenCalled();
    expect(releaseFunds).not.toHaveBeenCalled();
    expect(store.state.marketplace.orders[0].status).toBe('disputed');
  });

  test('a disputed order can release to the seller after the chain release time and records the hash', async () => {
    vi.mocked(marketplaceApi.getEscrow).mockResolvedValue({
      ok: true, data: { escrow: disputedEscrow() },
    } as never);
    vi.mocked(releaseFunds).mockResolvedValue({ txHash: 'DISPUTERELEASEHASH' });
    store.state.marketplace.orders.push({
      id: 'ord-dispute-ready', items: ['Nairobi Roast Coffee — 500g'], total: 32.5,
      status: 'disputed', ts: Date.now(), escrowId: 'escrow-1', sellerAddress: SELLER_ONE,
      createTxHash: 'ESCROWTXHASH', recorded: true,
    });
    store.commit();

    render(<><Marketplace navigate={() => {}} products={CATALOG} /><ToastHost /></>);
    await openOrders();
    expect(releaseFunds).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByText('Release to seller'));

    await waitFor(() => expect(releaseFunds).toHaveBeenCalledWith({
      mnemonic: MNEMONIC, buyer: BUYER_ADDRESS, escrowId: 'escrow-1',
    }));
    expect(requestMnemonic).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(marketplaceOrders.update).toHaveBeenCalledWith('ord-dispute-ready', {
      status: 'delivered', releaseTxHash: 'DISPUTERELEASEHASH',
    }));
    expect(store.state.marketplace.orders[0].status).toBe('delivered');
    expect(await screen.findByText('✓ Escrow released')).toBeInTheDocument();
  });

  test('a disputed order already refunded on-chain is not offered a second release signature', async () => {
    vi.mocked(marketplaceApi.getEscrow).mockResolvedValue({
      ok: true, data: { escrow: disputedEscrow({ status: 'refunded' }) },
    } as never);
    store.state.marketplace.orders.push({
      id: 'ord-dispute-refunded', items: ['Nairobi Roast Coffee — 500g'], total: 32.5,
      status: 'disputed', ts: Date.now(), escrowId: 'escrow-1', sellerAddress: SELLER_ONE,
      createTxHash: 'ESCROWTXHASH', recorded: true,
    });
    store.commit();

    render(<><Marketplace navigate={() => {}} products={CATALOG} /><ToastHost /></>);
    await openOrders();
    fireEvent.click(await screen.findByText('Release to seller'));

    expect(await screen.findByText(/already shows these funds refunded to the buyer/)).toBeInTheDocument();
    expect(requestMnemonic).not.toHaveBeenCalled();
    expect(releaseFunds).not.toHaveBeenCalled();
  });

  test('checkout is blocked with a clear message when no wallet is loaded', async () => {
    store.state.wallet.address = '';
    store.state.wallet.pinEncryptedMnemonic = '';
    store.commit();

    render(<><Marketplace navigate={() => {}} products={CATALOG} /><ToastHost /></>);

    fireEvent.click(screen.getAllByText('Add to cart')[0]);
    fireEvent.click(screen.getByText(/🛒 Cart \(1\)/));
    fireEvent.click(screen.getByText('Checkout (escrow)'));

    expect(createEscrow).not.toHaveBeenCalled();
    expect(requestMnemonic).not.toHaveBeenCalled();
    expect(await screen.findByText('Set up your wallet before checking out')).toBeInTheDocument();
  });

  test('an account with no linked wallet is sent to link one instead of burning a signing prompt', async () => {
    // The escrow address comes off the account, not the request
    // (marketplaceOrders.js:357), so an unlinked account cannot order at all.
    // It used to find that out after unlocking the wallet.
    store.state.user.walletAddress = null;
    store.commit();

    const go = vi.fn();
    render(<><Marketplace navigate={go} products={CATALOG} /><ToastHost /></>);

    fireEvent.click(screen.getAllByText('Add to cart')[0]);
    fireEvent.click(screen.getByText(/🛒 Cart \(1\)/));
    fireEvent.click(screen.getByText('Checkout (escrow)'));

    expect(createEscrow).not.toHaveBeenCalled();
    expect(requestMnemonic).not.toHaveBeenCalled();
    expect(await screen.findByText(/Link a wallet to your account before you order/)).toBeInTheDocument();
    expect(go).toHaveBeenCalledWith('/wallet/connect');
  });

  test('an unlinked account is not handed a sell form it could never publish', async () => {
    store.state.user.walletAddress = null;
    store.commit();

    const go = vi.fn();
    render(<><Marketplace navigate={go} products={CATALOG} /><ToastHost /></>);

    fireEvent.click(screen.getByText('＋ Sell a product or service'));

    expect(screen.queryByText('Publish listing')).toBeNull();
    expect(marketplaceCatalog.create).not.toHaveBeenCalled();
    expect(await screen.findByText(/Link a wallet to your account before you list anything/)).toBeInTheDocument();
  });

  test('a failed escrow broadcast leaves the cart intact instead of silently clearing it', async () => {
    vi.mocked(createEscrow).mockRejectedValue(new Error('insufficient funds'));

    render(<Marketplace navigate={() => {}} products={CATALOG} />);

    fireEvent.click(screen.getAllByText('Add to cart')[0]);
    fireEvent.click(screen.getByText(/🛒 Cart \(1\)/));
    fireEvent.click(screen.getByText('Checkout (escrow)'));

    await waitFor(() => expect(createEscrow).toHaveBeenCalledTimes(1));

    // Cart button should still show the item — checkout did not silently
    // "succeed" locally despite the real broadcast failing.
    expect(screen.getByText(/🛒 Cart \(1\)/)).toBeInTheDocument();
  });

  test('an empty catalog from the API renders an honest empty shelf, not invented products', async () => {
    vi.mocked(marketplaceCatalog.list).mockResolvedValue({ ok: true, data: EMPTY_CATALOG } as never);
    render(<Marketplace navigate={() => {}} />);

    await waitFor(() => expect(marketplaceCatalog.list).toHaveBeenCalled());

    expect(screen.queryByText('Add to cart')).toBeNull();
    expect(screen.queryAllByText('Details')).toHaveLength(0);
    expect(await screen.findByText('No listings yet')).toBeInTheDocument();
    expect(screen.getByText(/No seller has posted anything/)).toBeInTheDocument();
    // The way out of an empty shelf is the real one: sign in and post a
    // listing. Header and empty state both offer it, hence getAllByText.
    expect(screen.getAllByText('＋ Sell a product or service').length).toBeGreaterThan(0);
    expect(screen.queryByText(/Checkout, escrow and disputes below are live/)).toBeNull();
  });

  test('an empty shelf under one kind tab says which shelf it is', async () => {
    // Products exist but nobody has offered a job: "no seller has posted
    // anything" would contradict the Products tab sitting beside it.
    vi.mocked(marketplaceCatalog.list).mockResolvedValue({ ok: true, data: EMPTY_CATALOG } as never);
    render(<Marketplace navigate={() => {}} />);

    fireEvent.click(await screen.findByText(/🔧 Services/));

    expect(await screen.findByText(/No seller has offered a job on Mallchain yet/)).toBeInTheDocument();
    expect(screen.queryByText(/No seller has posted anything to the Mallchain catalog/)).toBeNull();
  });

  test('listings served by the catalog endpoint appear on the shelf', async () => {
    vi.mocked(marketplaceCatalog.list).mockResolvedValue({
      ok: true,
      data: { ...EMPTY_CATALOG, listings: CATALOG, pagination: { ...EMPTY_CATALOG.pagination, total: 2, pages: 1 } },
    } as never);
    render(<Marketplace navigate={() => {}} />);

    expect(await screen.findByText('Nairobi Roast Coffee — 500g')).toBeInTheDocument();
    expect(screen.getByText('Maasai Beaded Bracelet')).toBeInTheDocument();
    fireEvent.click(screen.getAllByText('Add to cart')[0]);
    expect(screen.getByText(/🛒 Cart \(1\)/)).toBeInTheDocument();
  });

  test('a catalog request that fails says it failed instead of claiming the market is empty', async () => {
    vi.mocked(marketplaceCatalog.list).mockResolvedValue({ ok: false, error: 'catalog unavailable (503)' } as never);
    render(<Marketplace navigate={() => {}} />);

    expect(await screen.findByText('The catalog could not be loaded')).toBeInTheDocument();
    expect(screen.getByText(/catalog unavailable/)).toBeInTheDocument();
    expect(screen.queryByText('No listings yet')).toBeNull();
  });

  test('a catalog with nothing matching the filters says so instead of claiming there is no marketplace', async () => {
    render(<Marketplace navigate={() => {}} products={CATALOG} />);
    // Let the authenticated order sync settle before the synchronous filter
    // assertions; otherwise its state update lands outside React's act scope.
    await waitFor(() => expect(marketplaceOrders.list).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByPlaceholderText(/Search products/), { target: { value: 'zzz-nothing' } });

    expect(screen.getByText('No listings match')).toBeInTheDocument();
    expect(screen.queryByText('No listings yet')).toBeNull();

    fireEvent.click(screen.getByText('Clear filters'));

    expect(screen.getAllByText('Add to cart')).toHaveLength(CATALOG.length);
  });
});

describe('Marketplace guest access', () => {
  let upload: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    store.reset();
    vi.mocked(createEscrow).mockReset();
    vi.mocked(releaseFunds).mockReset();
    vi.mocked(openDispute).mockReset();
    vi.mocked(marketplaceApi.getEscrow).mockReset();
    vi.mocked(requestMnemonic).mockReset();
    vi.mocked(requestMnemonic).mockResolvedValue(MNEMONIC);
    for (const fn of [marketplaceCatalog.list, marketplaceCatalog.get, marketplaceCatalog.mine,
      marketplaceCatalog.create, marketplaceCatalog.update, marketplaceCatalog.remove,
      marketplaceCatalog.shop, marketplaceCatalog.saveShop, marketplaceCatalog.shopPage,
      marketplaceCatalog.listReviews, marketplaceCatalog.submitReview,
      marketplaceCatalog.updateReview, marketplaceCatalog.deleteReview,
      marketplaceOrders.list, marketplaceOrders.create, marketplaceOrders.update] as const) {
      vi.mocked(fn as never).mockReset();
    }
    vi.mocked(marketplaceCatalog.listReviews).mockResolvedValue({
      ok: true,
      data: {
        ok: true,
        listingId: 'prod-1',
        reviews: [],
        summary: { average: null, count: 0, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } },
        pagination: { page: 1, limit: 20, total: 0, pages: 0 },
        viewer: { signedIn: false, hasPurchased: false, canReview: false, myReview: null },
      },
    } as never);
    vi.mocked(marketplaceCatalog.list).mockResolvedValue({
      ok: true,
      data: { ...EMPTY_CATALOG, listings: CATALOG, pagination: { ...EMPTY_CATALOG.pagination, total: CATALOG.length, pages: 1 } },
    } as never);
    vi.mocked(marketplaceOrders.list).mockResolvedValue({
      ok: true,
      data: { ok: true, orders: [], total: 0, limit: 50, statuses: [], currency: EMPTY_CATALOG.currency },
    } as never);
    vi.mocked(marketplaceOrders.create).mockResolvedValue({ ok: false, error: 'unreachable' } as never);
    upload = vi.spyOn(api, 'upload').mockResolvedValue({ ok: true, data: { ok: true, files: [], count: 0 } } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('a guest gets the public catalog and shell without account reads or uploads', async () => {
    const { container } = render(<Marketplace navigate={() => {}} />);

    expect(await screen.findByText('Nairobi Roast Coffee — 500g')).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Public marketplace' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '#/auth?mode=login');
    expect(container.querySelector('.public-marketplace')).toBeInTheDocument();
    expect(marketplaceCatalog.list).toHaveBeenCalledTimes(1);
    expect(marketplaceOrders.list).not.toHaveBeenCalled();
    expect(marketplaceCatalog.mine).not.toHaveBeenCalled();
    expect(marketplaceCatalog.shop).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  test('a guest can keep a cart and wishlist, but checkout is intercepted before signing', async () => {
    // A wallet left on the device is not an account session and must not be
    // enough to start checkout or an authenticated receipt write.
    store.state.wallet.address = BUYER_ADDRESS;
    store.state.wallet.pinEncryptedMnemonic = 'encrypted-blob';
    store.commit();
    const navigate = vi.fn();

    render(<Marketplace navigate={navigate} products={CATALOG} />);
    fireEvent.click(screen.getAllByTitle('Wishlist')[0]);
    expect(screen.getAllByTitle('Wishlist')[0]).toHaveTextContent('❤️');
    fireEvent.click(screen.getAllByText('Add to cart')[0]);
    fireEvent.click(screen.getByText(/🛒 Cart \(1\)/));
    fireEvent.click(screen.getByText('Checkout (escrow)'));

    expect(navigate).toHaveBeenCalledWith('/auth?mode=login');
    expect(requestMnemonic).not.toHaveBeenCalled();
    expect(createEscrow).not.toHaveBeenCalled();
    expect(marketplaceOrders.create).not.toHaveBeenCalled();
    expect(screen.getByText(/🛒 Cart \(1\)/)).toBeInTheDocument();
  });

  test('orders, seller listings and the sell form all intercept a guest before any account call', () => {
    const navigate = vi.fn();
    render(<Marketplace navigate={navigate} products={CATALOG} />);

    fireEvent.click(screen.getByText(/📦 Orders/));
    fireEvent.click(screen.getByText(/🏷 My listings/));
    fireEvent.click(screen.getByText('＋ Sell a product or service'));

    expect(navigate).toHaveBeenCalledTimes(3);
    expect(navigate).toHaveBeenNthCalledWith(1, '/auth?mode=login');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByPlaceholderText('e.g. Nairobi Roast Coffee — 500g')).toBeNull();
    expect(marketplaceOrders.list).not.toHaveBeenCalled();
    expect(marketplaceCatalog.mine).not.toHaveBeenCalled();
    expect(marketplaceCatalog.shop).not.toHaveBeenCalled();
    expect(marketplaceCatalog.create).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  test('a session lapse closes account panels without changing orders or the local cart', async () => {
    store.state.user.authed = true;
    store.state.wallet.address = BUYER_ADDRESS;
    store.state.wallet.pinEncryptedMnemonic = 'encrypted-blob';
    store.state.marketplace.orders.push({
      id: 'ord-lapsed-session', items: ['Nairobi Roast Coffee — 500g'], total: 32.5,
      status: 'processing', ts: Date.now(), escrowId: 'escrow-1', sellerAddress: SELLER_ONE,
      createTxHash: 'ESCROWTXHASH', recorded: true,
    });
    store.commit();

    render(<Marketplace navigate={() => {}} products={CATALOG} />);
    fireEvent.click(screen.getAllByText('Add to cart')[0]);
    await openOrders();
    expect(await screen.findByText('ord-lapsed-session')).toBeInTheDocument();

    act(() => {
      store.state.user.authed = false;
      store.commit();
    });

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(/🛒 Cart \(1\)/)).toBeInTheDocument();
    expect(store.state.marketplace.orders[0].status).toBe('processing');
    expect(marketplaceOrders.update).not.toHaveBeenCalled();
    expect(marketplaceOrders.create).not.toHaveBeenCalled();
    expect(releaseFunds).not.toHaveBeenCalled();
    expect(openDispute).not.toHaveBeenCalled();
  });
});
