import { useEffect, useState } from 'react';
import { store } from '../../store/store';
import { useStoreVersion, StatusChip, Stepper, Modal, toast, toastKind } from '../../components/ui';
import { ThemeToggle } from '../../components/ThemeToggle';
import {
  createEscrow, releaseFunds, openDispute,
  registerListing, updateListing, markFulfilled, collectAfterWindow, claimRefund,
  MarketplaceTxError,
} from '../../services/marketplaceTx';
import { requestMnemonic } from '../../services/mnemonicAccess';
import { marketplaceApi, escrowRequiresFulfillment, escrowUnix, type ChainEscrow } from '../../services/marketplaceApi';
import {
  marketplaceCatalog,
  formatMarketplaceToken,
  formatMarketplaceTokenBaseUnits,
  formatMarketplaceTokenLineTotal,
  marketplaceTokenBaseUnits,
  MARKETPLACE_TOKEN_DECIMALS,
} from '../../services/marketplaceCatalog';
import type {
  CatalogListing,
  CatalogSort,
  ChainAnchor,
  CodeLookupResponse,
  ListingAttribute,
  ListingCondition,
  ListingInput,
  ListingKind,
  SellerProfile,
  ServiceDetail,
  ServiceTaxonomyResponse,
  ShopRecord,
  ShopSummary,
} from '../../services/marketplaceCatalog';
import {
  marketplaceOrders,
  mergeOrders,
  toLocalOrder,
  mintLocalOrderId,
  type LocalOrder,
  type OrderItemInput,
  type OrderStatus,
} from '../../services/marketplaceOrders';
import { ListingImage, MAX_PRODUCT_IMAGES } from './ProductMedia';
import ListingDetail, { CardFacts, chainStateOf, sellerLine } from './ListingDetail';
import { KIND_LABELS, SERVICE_UNIT_LABELS } from './serviceTerms';
import { resolveAssetUrl } from '../../services/assets';
import { useAddressBook } from '../../hooks/useAddressBook';
import { RecipientPicker } from '../../components/RecipientPicker';
import ListingForm from './ListingForm';
import SellerShop from './SellerShop';
import { config } from '../../services/config';
import './ProductMedia.css';
import '../../styles/public-pages.css';

export interface Product {
  id: string;
  name: string;
  /** The seller's chosen display name — '' when they never set one. */
  seller: string;
  sellerAddress: string;
  price: number;
  /**
   * Computed from the listing's real reviews; absent until at least one buyer
   * has reviewed it. The UI omits the star line when it is undefined.
   */
  rating?: number;
  /** Number of reviews behind `rating`; absent when there are none. */
  reviewCount?: number;
  img: string;
  cat: string;
  description?: string;
  quantity?: number;
  status?: 'active' | 'paused' | 'removed';

  /**
   * Goods or a job. Absent means the caller did not say, which the UI renders as
   * a product — the server's own default for a row created before kinds existed.
   */
  kind?: ListingKind;
  /** The job terms; only ever present on a service. */
  service?: ServiceDetail | null;
  /**
   * The chain's identity for this listing. Optional because the `products` seam
   * accepts rows a caller holds in memory, which have no chain half. A live row
   * always carries it, including `state: 'unregistered'`.
   */
  chain?: ChainAnchor;

  /**
   * The rest of the product record, optional because a caller feeding the
   * `products` seam by hand (a test, a parent that already holds a page) is
   * not obliged to know it. Absent renders as "not stated" — never as a
   * placeholder. `CatalogListing` satisfies this interface, so a live row
   * carries all of it through to the detail view unchanged.
   */
  media?: string[];
  primaryImage?: string | null;
  sku?: string;
  brand?: string;
  condition?: ListingCondition;
  tags?: string[];
  attributes?: ListingAttribute[];
  shop?: ShopSummary | null;
  sellerProfile?: SellerProfile | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

// x/marketplace escrow holds real bank-module coins (see
// x/marketplace/keeper/escrow.go), not the custom MLCNS ledger — so escrow
// amounts are denominated in the chain's native gas token ("stake" on the
// wire, 6 decimals), not MLCNS. A listing's `price` is therefore a token
// amount as the seller states it; there is no fiat/exchange-rate pipeline in
// front of it (documented simplification, not a bug).
const GAS_DENOM = 'stake';
const GAS_DECIMALS = MARKETPLACE_TOKEN_DECIMALS;
const DISPUTE_WINDOW_SECONDS = 7 * 24 * 3600;

/**
 * What the native coin is called to the people spending it. The denom on the
 * wire is `stake`; the wallet's balance card already labels the same coin
 * "MALL" (features/wallet/WalletHub.tsx `sym: 'MALL'`), and product copy uses
 * that name everywhere — MLCNS stays an on-chain/API term.
 */
const TOKEN_UNIT = 'MALL';

/**
 * A token amount, never a fiat one. These prices used to go through
 * `fmtMoney(price, prefs.currency)`, which painted "$29.99" / "KSh 3,900" on
 * an amount that settles on-chain in MALL — the storefront advertised a
 * dollar price for something no dollar is ever moved in.
 */
function fmtToken(n: number): string {
  return formatMarketplaceToken(n, TOKEN_UNIT);
}

/**
 * Cart units → priced lines for the receipt.
 *
 * The escrow needs one amount per seller, so a cart is expanded into a flat
 * list of product copies. The order record must not copy that flattening:
 * /api/marketplace/orders re-derives the total from `qty × price`, and two
 * identical rows of the same product would read as two different items.
 */
function toOrderLines(items: Product[]): OrderItemInput[] {
  const lines = new Map<string, OrderItemInput>();
  for (const p of items) {
    const existing = lines.get(p.id);
    if (existing) existing.qty += 1;
    else lines.set(p.id, { listingId: p.id, name: p.name, qty: 1, price: p.price });
  }
  return [...lines.values()];
}

// The catalog API owns the category list (it is a Mongo enum, so the
// storefront must not invent one). These are labels only; the value sent in a
// filter is the lowercase key.
const CATEGORY_LABELS: Record<string, string> = {
  food: 'Food', fashion: 'Fashion', home: 'Home', tech: 'Tech',
  agriculture: 'Agriculture', health: 'Health', services: 'Services', other: 'Other',
};
const FALLBACK_CATEGORIES = ['food', 'fashion', 'home', 'tech'];

// One page of the catalog. Browsing filters this page locally so typing in the
// search box stays instant; a catalog larger than this says so rather than
// quietly hiding the rest.
const CATALOG_PAGE_SIZE = 60;

const SHIP_FLOW = ['processing', 'shipped', 'transit', 'delivered'] as const;

/** The same shape the backend accepts for a pasted code (its `/code/:code` route
 *  and the catalog search both use it). Kept here so the storefront never sends
 *  a string the node would answer with a 400. */
const CODE_PATTERN = /^MLC[LPS]?-[A-Z0-9-]{4,34}$/;

/** A unix second from the chain, phrased for a buyer, or '' when unset. */
function deadlineText(unix: number): string {
  if (!unix) return '';
  return new Date(unix * 1000).toLocaleString();
}

/**
 * What a held payment is waiting on, phrased for whoever is reading it.
 *
 * `status` says where the money sits; `requireFulfillment` + `fulfilledAt` say
 * whether the work has been recorded — and only that second pair decides
 * whether a release signature would be accepted right now. Showing one without
 * the other is how a seller ends up signing a transaction the chain is going to
 * reject.
 */
function escrowStage(e: ChainEscrow): { label: string; tone: 'green' | 'amber' | 'red' | 'muted'; detail: string } {
  const now = Math.floor(Date.now() / 1000);
  const gated = escrowRequiresFulfillment(e);
  const fulfilled = escrowUnix(e.fulfilledAt);
  const confirmDeadline = escrowUnix(e.confirmDeadline);
  const refundAfter = escrowUnix(e.refundAfter);

  if (e.status === 'released') {
    return {
      label: 'Paid to the seller',
      tone: 'green',
      detail: e.releaseTime ? `The chain moved the funds on ${deadlineText(e.releaseTime)}` : 'The chain reports these funds released',
    };
  }
  if (e.status === 'refunded') {
    return { label: 'Refunded to the buyer', tone: 'muted', detail: 'The seller approved the refund; the module no longer holds these funds' };
  }
  if (e.status === 'disputed') {
    return {
      label: 'In dispute',
      tone: 'red',
      detail: 'Held until one party signs a release or a refund. Nothing here resolves on a timer.',
    };
  }
  if (!gated) {
    return {
      label: 'Waiting on the buyer',
      tone: 'muted',
      detail: 'Not bound to a chain listing code, so it releases when the buyer says the order arrived'
        + (refundAfter ? `. The buyer may reclaim it themselves after ${deadlineText(refundAfter)}` : ''),
    };
  }
  if (!fulfilled) {
    return {
      label: 'Waiting on a delivery record',
      tone: 'amber',
      detail: 'The chain will not pay until the seller records what was delivered or performed'
        + (refundAfter ? `. The buyer may reclaim the funds themselves after ${deadlineText(refundAfter)}` : ''),
    };
  }
  if (!confirmDeadline) {
    return { label: 'Delivery recorded', tone: 'green', detail: `Recorded on chain ${deadlineText(fulfilled)}` };
  }
  if (now >= confirmDeadline) {
    return {
      label: 'Collectable now',
      tone: 'green',
      detail: `Delivered ${deadlineText(fulfilled)}; the buyer’s dispute window closed ${deadlineText(confirmDeadline)}`,
    };
  }
  return {
    label: 'Delivery recorded',
    tone: 'amber',
    detail: `Recorded ${deadlineText(fulfilled)} — the buyer can still dispute until ${deadlineText(confirmDeadline)}`,
  };
}

/** Enough of an address to recognise it, since a payout target is worth reading. */
function shortAddress(address: string): string {
  if (!address) return 'unknown address';
  return address.length >= 18 ? `${address.slice(0, 10)}…${address.slice(-6)}` : address;
}

/**
 * An escrow amount is an exact base-unit integer from the node. Anything that is
 * not — a field this build does not know how to read — is printed raw rather than
 * parsed into a plausible number, because a payout figure is not worth rounding.
 */
function escrowAmountText(e: ChainEscrow): string {
  const raw = String(e.amount ?? '').trim();
  if (!/^\d+$/.test(raw)) return raw ? `${raw} ${e.denom || TOKEN_UNIT}` : `Unreadable amount (${e.denom || TOKEN_UNIT})`;
  return formatMarketplaceTokenBaseUnits(BigInt(raw), TOKEN_UNIT);
}

/**
 * The storefront. Products come from GET /api/marketplace/catalog — real
 * listings posted by real accounts, empty when nobody has posted yet. Buying
 * is unchanged and still on-chain: the cart becomes one MsgCreateEscrow per
 * seller, holding `stake` coins until the buyer confirms delivery.
 *
 * `products` remains an explicit seam so the escrow/checkout flow can be
 * driven from a test or a parent that already holds a page of listings,
 * without the component ever carrying hardcoded sellers of its own.
 */
export default function Marketplace({ navigate, products: productsOverride }: { navigate: (p: string) => void; products?: Product[] }) {
  useStoreVersion();
  const st = store.state;
  const [cat, setCat] = useState('All');
  const [q, setQ] = useState('');
  const [sellerFilter, setSellerFilter] = useState('');
  const { contacts } = useAddressBook(store.state.user.authed);
  const [sort, setSort] = useState<CatalogSort>('new');
  const [detail, setDetail] = useState<Product | null>(null);
  const [cartOpen, setCartOpen] = useState(false);
  const [ordersOpen, setOrdersOpen] = useState(false);
  const [checkingOut, setCheckingOut] = useState(false);
  const [busyOrderId, setBusyOrderId] = useState<string | null>(null);

  const [catalog, setCatalog] = useState<Product[]>([]);
  const [catalogState, setCatalogState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [catalogError, setCatalogError] = useState('');
  const [categories, setCategories] = useState<string[]>(FALLBACK_CATEGORIES);
  const [total, setTotal] = useState(0);
  const [refresh, setRefresh] = useState(0);

  // Account-side order records (GET /api/marketplace/orders). 'local-only' is
  // the honest state for a signed-out tab: what is on screen is this device's
  // history, not the account's.
  const [ordersState, setOrdersState] = useState<'idle' | 'loading' | 'ready' | 'failed' | 'anonymous'>('idle');
  const [ordersError, setOrdersError] = useState('');
  const [recordingOrderId, setRecordingOrderId] = useState<string | null>(null);

  const [mineOpen, setMineOpen] = useState(false);
  const [mine, setMine] = useState<CatalogListing[]>([]);
  const [saving, setSaving] = useState(false);
  const [conditions, setConditions] = useState<string[]>([]);

  /**
   * Which shelf is on screen. A buyer looking for a plumber and a buyer looking
   * for a plumber's wrench want different halves of the same catalog, so the
   * switch is a filter the server applies (`kind_counts` from the same response
   * counts the whole shelf, not the loaded page).
   */
  const [kindTab, setKindTab] = useState<'all' | ListingKind>('all');
  const [kindCounts, setKindCounts] = useState<Record<ListingKind, number> | null>(null);
  // One job from the catalogue ('' = the whole services shelf). Only meaningful
  // with kindTab === 'service'; cleared when the tab moves, because a product
  // page filtered by "plumbing" is an empty page that looks like a bug.
  const [serviceTab, setServiceTab] = useState('');
  const [anchoredOnly, setAnchoredOnly] = useState(false);

  // The job catalogue: what the sell form offers as options and what the
  // services shelf offers as filters. Read once, on first use, rather than on
  // every shelf load.
  const [taxonomy, setTaxonomy] = useState<ServiceTaxonomyResponse | null>(null);

  /**
   * A code pasted from a receipt is an exact lookup answered by the node, so it
   * gets its own box rather than riding on the search field: a page of listings
   * filtered locally cannot contain a code that lives on chain but not on this
   * shelf, and "no results" would be a wrong answer rather than an empty one.
   */
  const [codeInput, setCodeInput] = useState('');
  const [codeState, setCodeState] = useState<'idle' | 'searching' | 'found' | 'none' | 'unreachable'>('idle');
  const [codeResult, setCodeResult] = useState<{ code: string; chain: CodeLookupResponse['chain']; listing: CatalogListing | null } | null>(null);

  // Whether the chain's listing registry answers at all, and how many codes it
  // has minted — the difference between "nobody has registered a listing yet"
  // and "the node is not answering", which look identical from a listing row.
  const [registry, setRegistry] = useState<{ reachable: boolean; codesMinted: number } | null>(null);

  /**
   * The seller's own sales: the escrows a node holds for their address. This is
   * where a payment is unlocked, because on Mallchain the seller records the
   * delivery and only then can the money move — no such view, no payout.
   */
  const [salesOpen, setSalesOpen] = useState(false);
  const [sales, setSales] = useState<ChainEscrow[]>([]);
  const [salesState, setSalesState] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  const [salesError, setSalesError] = useState('');
  const [busyEscrowId, setBusyEscrowId] = useState<string | null>(null);
  /** The escrow whose delivery is being recorded, and the note being written. */
  const [fulfillTarget, setFulfillTarget] = useState<ChainEscrow | null>(null);
  const [fulfillNote, setFulfillNote] = useState('');
  /** Which listing is waiting on a MsgRegisterListing signature. */
  const [mintingId, setMintingId] = useState<string | null>(null);
  /** The code lookup's own message line — a 404 and a 503 say different things. */
  const [registryMessage, setRegistryMessage] = useState('');

  /**
   * Escrows read back off the node, keyed by id, for the orders a buyer holds.
   * A receipt's status is a label this browser applied; the escrow is the money,
   * and only the escrow can say whether the seller's delivery record has
   * actually landed. Populated on demand — the shelf has no business polling a
   * node for every past order on page load.
   */
  const [escrowFacts, setEscrowFacts] = useState<Record<string, ChainEscrow>>({});
  const [checkingEscrowId, setCheckingEscrowId] = useState<string | null>(null);

  /**
   * The listing being edited, or null. `'new'` is not a listing — a create and
   * an edit share one form (see ListingForm) because the server's POST and PATCH
   * take the same fields, so the only difference between the two is which call
   * the submit makes and whether the form starts blank or starts as what the
   * seller saved before.
   */
  const [editing, setEditing] = useState<CatalogListing | 'new' | null>(null);

  // The seller's own shop (GET /catalog/store through /mine's payload) and the
  // panel that shows it to a buyer. There is deliberately no shop-form state
  // here: shops are created and edited on the marketplace main website, and
  // the shop CTA redirects there — see openShop.
  const [myShop, setMyShop] = useState<ShopRecord | null>(null);
  const [shopNoticeOpen, setShopNoticeOpen] = useState(false);
  const [browseShop, setBrowseShop] = useState<string | null>(null);

  // Explicitly passing an array — even an empty one — means the caller owns
  // the shelf. Omitting the prop means "go and ask the catalog API".
  const fromApi = productsOverride === undefined;
  const guest = !st.user.authed;

  // A session can lapse while a seller form or account panel is already open.
  // Close those surfaces as soon as the account disappears: their uploaders and
  // mutations are account-owned, even though browsing and the local cart remain
  // available to a guest.
  useEffect(() => {
    if (st.user.authed) return;
    setOrdersOpen(false);
    setMineOpen(false);
    setShopNoticeOpen(false);
    setSalesOpen(false);
    setEditing(null);
    setMine([]);
    setMyShop(null);
    setSales([]);
    setSalesState('idle');
  }, [st.user.authed]);

  /**
   * The client-side first door for every account-owned action. The server still
   * enforces authentication; this guard exists so a guest never starts an
   * authenticated read, upload or signing prompt just to be told to sign in.
   * Cart and wishlist state deliberately stay in the local store.
   */
  const requireAccount = (action: string): boolean => {
    if (st.user.authed) return true;
    toastKind(`Sign in to ${action} — your cart and wishlist stay on this device`, 'info');
    navigate('/auth?mode=login');
    return false;
  };

  /**
   * Sign-in alone does not let someone trade: escrow is addressed to the wallet
   * linked to the account, read off the account server-side and never from the
   * request, so an unlinked account is refused — after the seller wrote the
   * listing or the buyer unlocked the wallet. Only an explicit `null` counts as
   * unlinked; `undefined` means /auth/me has not answered yet.
   */
  const requireLinkedWallet = (action: string): boolean => {
    if (st.user.walletAddress !== null) return true;
    toastKind(`Link a wallet to your account before you ${action} — escrow pays out to that address`, 'warning');
    navigate('/wallet/connect');
    return false;
  };

  useEffect(() => {
    if (!fromApi) {
      setCatalog(productsOverride as Product[]);
      setCatalogState('ready');
      setTotal(productsOverride.length);
      return;
    }
    let alive = true;
    setCatalogState('loading');
    marketplaceCatalog.list({
      limit: CATALOG_PAGE_SIZE,
      sort,
      kind: kindTab === 'all' ? undefined : kindTab,
      // A plumber and a physiotherapist are both "services"; the job slug is what
      // makes that shelf usable, and the server applies it so the whole shelf is
      // searched rather than just this page.
      service: kindTab === 'service' && serviceTab ? serviceTab : undefined,
      anchored: anchoredOnly || undefined,
    }).then((r) => {
      if (!alive) return;
      if (!r.ok || !r.data) {
        setCatalogState('failed');
        setCatalogError(r.error || 'The catalog could not be reached');
        return;
      }
      setCatalog(r.data.listings as Product[]);
      setTotal(r.data.pagination?.total ?? r.data.listings.length);
      if (r.data.categories?.length) setCategories(r.data.categories);
      // The sell form's condition dropdown is the server's enum, not a list
      // this component invented — same reason `categories` came from here.
      if (r.data.conditions?.length) setConditions(r.data.conditions);
      // Counts of the whole shelf per kind, from the server. The tab labels are
      // these numbers or nothing; a count of the loaded page would move when the
      // buyer types in the search box and stop meaning what it appears to mean.
      setKindCounts(r.data.kind_counts ?? null);
      setCatalogState('ready');
    });
    return () => { alive = false; };
  }, [fromApi, refresh, sort, kindTab, serviceTab, anchoredOnly, productsOverride]);

  /**
   * Is the chain's listing registry answering, and how many codes has it
   * minted? Read once per mount: a badge that says "anchored on chain" has to
   * tell an empty registry apart from a dead node, and a listing row cannot.
   */
  useEffect(() => {
    if (!fromApi) return;
    let alive = true;
    marketplaceCatalog.chainStatus().then((r) => {
      if (!alive) return;
      if (r.ok && r.data) {
        setRegistry({ reachable: r.data.reachable, codesMinted: Number(r.data.codes_minted ?? 0) });
      } else {
        // 503 is a real answer with a reason attached; say so rather than
        // leaving the shelf silent about the chain.
        setRegistry({ reachable: false, codesMinted: 0 });
      }
    });
    return () => { alive = false; };
  }, [fromApi, refresh]);

  /**
   * Pull the account's order history. This is the step that makes a purchase
   * follow the buyer to another device: the server's rows replace the local
   * rows they describe (matched by escrow id, then create tx hash), and a
   * local row with no server counterpart stays visible but marked unrecorded.
   *
   * Signed out, the list is whatever this browser holds and the panel says so.
   */
  useEffect(() => {
    if (!st.user.authed) {
      setOrdersState('anonymous');
      return;
    }
    let alive = true;
    setOrdersState('loading');
    marketplaceOrders.list({ limit: 50 }).then((r) => {
      if (!alive) return;
      if (!r.ok || !r.data) {
        // Keep the local list visible; losing the sync is not a reason to
        // hide what the buyer actually ordered on this device.
        setOrdersState('failed');
        setOrdersError(r.error || 'Your account\'s order history could not be reached');
        return;
      }
      st.marketplace.orders = mergeOrders(st.marketplace.orders, r.data.orders);
      store.commit();
      setOrdersState('ready');
    });
    return () => { alive = false; };
    // authed is the only trigger: a checkout re-records its own row, and
    // polling this would collide with the storefront's request budget.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [st.user.authed]);

  const products = catalog;
  // Resolved once: a stored '/uploads/store/…' path is relative to the API
  // origin, and anything else a document might hold is refused rather than
  // rendered (see services/assets.ts).
  const myShopLogo = resolveAssetUrl(myShop?.logoUrl);

  /**
   * The seller's own view: their listings (every status, including the ones
   * buyers cannot see) and their shop. One call — `/mine` answers both, so a
   * seller's page cannot show a shop that the server does not have.
   */
  const loadMine = () => {
    if (!requireAccount('manage your listings')) return;
    setMineOpen(true);
    marketplaceCatalog.mine().then((r) => {
      if (r.ok && r.data) {
        setMine(r.data.listings);
        setMyShop(r.data.shop ?? null);
      } else {
        toast(r.error || 'Could not load your listings', false);
      }
    });
  };

  /** Opening either seller form is account-gated before an uploader mounts. */
  const startNewListing = () => {
    if (!requireAccount('publish a listing')) return;
    if (!requireLinkedWallet('list anything')) return;
    setEditing('new');
    void loadTaxonomy(true);
  };
  const startEditListing = (l: CatalogListing) => {
    if (!requireAccount('edit a listing')) return;
    setEditing(l);
    void loadTaxonomy(true);
  };

  /**
   * The job catalogue: the vocabularies the sell form builds its options from
   * and the job types the services shelf filters by. `announce` is for the
   * seller, who is about to answer five questions without guidance if the read
   * failed; a buyer's filter row simply does not render, which needs no message.
   * A failure is not cached, so the next open form retries.
   */
  const loadTaxonomy = async (announce: boolean) => {
    if (taxonomy) return;
    const r = await marketplaceCatalog.serviceTaxonomy();
    if (r.ok && r.data) setTaxonomy(r.data);
    else if (announce) toastKind('The service catalogue could not be reached — you can still name the job yourself', 'warning');
  };

  const openShop = () => {
    // Shops are not created through the mallchain interface — they are created
    // and managed on the marketplace main website, which reads the same
    // backend catalog and the same linked wallet, so anything opened there is
    // already visible here. The address is a build-time config value; when a
    // deployment was never given one, the door says so instead of opening a
    // shop form this app no longer owns.
    if (!requireAccount('manage your shop')) return;
    if (config.marketplaceSiteUrl) {
      window.open(config.marketplaceSiteUrl, '_blank', 'noopener,noreferrer');
    } else {
      setShopNoticeOpen(true);
    }
  };

  /**
   * Publish or save, through the one form.
   *
   * The payload arrives already shaped by ListingForm (which mirrors the
   * server's own limits); what is decided here is only which call it goes to,
   * and that the shelf and the seller's own list both show the saved row
   * afterwards instead of waiting for a reload.
   */
  const submitListing = async (payload: ListingInput) => {
    const mode = editing;
    if (!mode) return; // the form only mounts while one is open
    if (!requireAccount(mode === 'new' ? 'publish a listing' : 'save your listing')) return;
    if (!payload.title || !payload.price) {
      toastKind('A listing needs a title and a price before it can be published', 'warning');
      return;
    }
    setSaving(true);
    try {
      const r = mode === 'new'
        ? await marketplaceCatalog.create({ ...payload, title: payload.title, price: payload.price })
        : await marketplaceCatalog.update(mode.id, payload);
      if (!r.ok || !r.data?.listing) {
        toast(r.error || (mode === 'new' ? 'Could not publish the listing' : 'Could not save the listing'), false);
        return;
      }
      const saved = r.data.listing;
      setEditing(null);
      toast(mode === 'new'
        ? 'Listing published — buyers can find it in the catalog'
        : 'Listing updated — buyers see the saved details immediately');
      // Both views are the seller's to be correct about: the shelf they browse
      // and the list they manage.
      setCatalog((rows) => (mode === 'new'
        ? [saved as Product, ...rows]
        : rows.map((x) => (x.id === saved.id ? (saved as Product) : x))));
      setMine((rows) => (mode === 'new'
        ? [saved, ...rows]
        : rows.map((x) => (x.id === saved.id ? saved : x))));
      setRefresh((n) => n + 1);
    } finally {
      setSaving(false);
    }
  };

  const setListingStatus = async (id: string, status: 'active' | 'paused') => {
    if (!requireAccount('change a listing')) return;
    const r = await marketplaceCatalog.update(id, { status });
    if (!r.ok) { toast(r.error || 'Could not update the listing', false); return; }
    toast(status === 'paused' ? 'Listing paused — hidden from buyers' : 'Listing is live again');
    setMine((rows) => rows.map((x) => (x.id === id ? { ...x, status } : x)));
    setRefresh((n) => n + 1);
  };

  const removeListing = async (id: string) => {
    if (!requireAccount('remove a listing')) return;
    const r = await marketplaceCatalog.remove(id);
    if (!r.ok) { toast(r.error || 'Could not remove the listing', false); return; }
    toast('Listing removed');
    setMine((rows) => rows.filter((x) => x.id !== id));
    setRefresh((n) => n + 1);
  };

  /**
   * Ask the chain for this listing's identity.
   *
   * The seller's own wallet signs MsgRegisterListing — the backend never holds a
   * key — and the codes come back from the chain's own event log, so a seller
   * cannot propose, guess or reserve one. They are then posted to
   * /chain-code, which reads them off a node and refuses a record naming a
   * different seller, kind, category or title before storing anything.
   *
   * The hash signed is `chain.current_hash`, computed server-side from the one
   * canonical definition (backend/src/utils/listingContentHash.js). Re-deriving
   * it here would put a second implementation in the platform, free to drift
   * from the first — and a listing anchored on a hash nobody else computes is an
   * anchor nothing can check.
   */
  const mintChainCode = async (l: CatalogListing) => {
    if (!requireAccount('register a listing on chain')) return;
    if (!st.wallet.pinEncryptedMnemonic || !st.wallet.address) {
      toastKind('Set up your wallet before minting a chain code — the code is issued to a wallet', 'warning');
      return;
    }
    if (l.sellerAddress && l.sellerAddress !== st.wallet.address) {
      toastKind(`This listing pays out to ${l.sellerAddress.slice(0, 12)}…, which is not the wallet connected now. Connect that wallet to mint its code`, 'warning');
      return;
    }
    if (!l.chain?.current_hash) {
      toast('The catalog could not produce a content hash for this listing — reload and try again', false);
      return;
    }
    setMintingId(l.id);
    try {
      const mnemonic = await requestMnemonic();
      if (!mnemonic) return;
      const { txHash, listingId, sku } = await registerListing({
        mnemonic,
        seller: st.wallet.address,
        // x/marketplace's ListingKind enum: 1 = goods, 2 = a job performed.
        kind: l.kind === 'service' ? 2 : 1,
        category: l.chain.chain_category || l.cat,
        title: l.name,
        contentHash: l.chain.current_hash,
      });
      const stored = await marketplaceCatalog.attachChainCode(l.id, { listing_id: listingId, sku, register_tx: txHash });
      if (!stored.ok || !stored.data?.listing) {
        // The code IS on the chain; only the shelf copy failed. Saying so beats
        // implying the mint failed, which would invite a second paid tx.
        toast(`Chain code ${listingId} is on chain, but the catalog could not store it — ${stored.error || 'no answer from the order service'}`, false);
        return;
      }
      const saved = stored.data.listing;
      setMine((rows) => rows.map((x) => (x.id === saved.id ? saved : x)));
      setCatalog((rows) => rows.map((x) => (x.id === saved.id ? (saved as Product) : x)));
      toastKind(
        saved.chain.hash_matches
          ? `Chain code minted — ${saved.chain.sku}. Buyers can look it up on the chain`
          : `Chain code minted — ${saved.chain.sku}, but the node’s anchor no longer matches this listing`,
        saved.chain.hash_matches ? 'success' : 'warning',
        8000,
      );
      setRefresh((n) => n + 1);
    } catch (e) {
      toast(e instanceof MarketplaceTxError ? e.message : 'Could not mint the chain code', false);
    } finally {
      setMintingId(null);
    }
  };

  /**
   * Point an existing chain code at the listing's current copy.
   *
   * Editing a listing after registering it leaves the anchor behind: the chain
   * still holds the hash it was given, so the badge goes amber. MsgUpdateListing
   * moves that hash — the code itself is immutable, which is the whole reason a
   * receipt can quote it — and the catalog row is then re-read from a node so the
   * stored hash is the chain's, not this browser's claim.
   */
  const reanchorListing = async (l: CatalogListing) => {
    const listingId = l.chain?.listing_id;
    if (!listingId || !l.chain?.current_hash) {
      toastKind('This listing has no chain code to re-anchor yet — mint one first', 'warning');
      return;
    }
    if (l.sellerAddress && l.sellerAddress !== st.wallet.address) {
      toastKind(`Only the wallet this listing pays out to can re-anchor ${listingId}`, 'warning');
      return;
    }
    setMintingId(l.id);
    try {
      const mnemonic = await requestMnemonic();
      if (!mnemonic) return;
      await updateListing({
        mnemonic,
        seller: st.wallet.address,
        listingId,
        title: l.name,
        contentHash: l.chain.current_hash,
      });
      const stored = await marketplaceCatalog.attachChainCode(l.id, { listing_id: listingId });
      if (!stored.ok || !stored.data?.listing) {
        toast(`The chain re-anchored ${listingId}, but the catalog could not re-read it — ${stored.error || 'no answer from the node'}`, false);
        return;
      }
      const saved = stored.data.listing;
      setMine((rows) => rows.map((x) => (x.id === saved.id ? saved : x)));
      setCatalog((rows) => rows.map((x) => (x.id === saved.id ? (saved as Product) : x)));
      toastKind(
        saved.chain.hash_matches
          ? `Chain code ${saved.chain.sku} now matches this listing again`
          : `Chain code ${saved.chain.sku} still does not match this listing — the node answered with a different hash`,
        saved.chain.hash_matches ? 'success' : 'warning',
        8000,
      );
      setRefresh((n) => n + 1);
    } catch (e) {
      toast(e instanceof MarketplaceTxError ? e.message : 'Could not re-anchor the listing on chain', false);
    } finally {
      setMintingId(null);
    }
  };

  /**
   * Look a code up the way a receipt means it: against the node. A listing that
   * the chain knows and the shelf does not is an answer (`listing: null`), and
   * the panel says which of the two it found rather than showing an empty card.
   */
  const lookupCode = async () => {
    const code = codeInput.trim().toUpperCase();
    if (!code) return;
    if (!CODE_PATTERN.test(code)) {
      setCodeState('none');
      setCodeResult(null);
      setRegistryMessage('That is not a Mallchain listing code. They start MLCL-, MLCP- (a product) or MLCS- (a service).');
      return;
    }
    setCodeState('searching');
    setRegistryMessage('');
    const r = await marketplaceCatalog.resolveCode(code);
    if (!r.ok) {
      // 404 and 503 are different findings and must not share a message: one is
      // "this code was never minted", the other is "a node was not asked".
      setCodeState('unreachable');
      setCodeResult(null);
      setRegistryMessage(r.error || 'The chain could not be asked about this code');
      return;
    }
    if (!r.data) { setCodeState('idle'); return; }
    setCodeResult({ code: r.data.code, chain: r.data.chain, listing: r.data.listing });
    setCodeState('found');
  };

  /**
   * The seller's sales, straight from the escrow records a node holds for their
   * address. Not from listings: what a seller needs to see is which payments are
   * waiting on them to record a delivery, and a listing cannot say that.
   */
  const loadSales = async () => {
    if (!requireAccount('see your sales')) return;
    if (!st.wallet.address) {
      toastKind('Connect your wallet first — the chain identifies a seller by address', 'warning');
      return;
    }
    setSalesOpen(true);
    setSalesState('loading');
    const r = await marketplaceApi.listEscrows({ seller: st.wallet.address });
    if (!r.ok) {
      setSalesState('failed');
      setSalesError(r.error || 'No node answered the escrow query');
      return;
    }
    setSales(r.data?.escrows ?? []);
    setSalesState('ready');
  };

  /** Re-read the seller's escrows without flashing the loading state — used
   *  after a signing so the panel ends on what the node says, not on what this
   *  browser expects the tx did. */
  const refreshSales = async () => {
    const r = await marketplaceApi.listEscrows({ seller: st.wallet.address });
    if (r.ok) setSales(r.data?.escrows ?? []);
  };

  /**
   * The seller's delivery / completion record — the only thing that unlocks a
   * gated escrow. Until this lands, the chain refuses to pay, whichever party
   * asks. The note rides on the receipt, so a buyer disputing months later can
   * read what the seller said they delivered.
   */
  const recordFulfillment = async () => {
    const escrow = fulfillTarget;
    if (!escrow) return;
    const note = fulfillNote.trim();
    if (!note) {
      toastKind('Say what was delivered or performed — the note is the buyer’s record of the claim', 'warning');
      return;
    }
    setBusyEscrowId(escrow.id);
    try {
      const mnemonic = await requestMnemonic();
      if (!mnemonic) return;
      const { confirmDeadline } = await markFulfilled({
        mnemonic,
        seller: st.wallet.address,
        escrowId: escrow.id,
        note,
      });
      setSales((rows) => rows.map((x) => (x.id === escrow.id
        ? {
            ...x,
            fulfilledAt: Math.floor(Date.now() / 1000),
            fulfillmentNote: note,
            confirmDeadline: confirmDeadline || x.confirmDeadline,
          }
        : x)));
      setFulfillTarget(null);
      setFulfillNote('');
      toastKind(
        confirmDeadline
          ? `Delivery recorded on chain — the buyer can dispute until ${deadlineText(confirmDeadline)}, then you can collect`
          : 'Delivery recorded on chain — the buyer’s confirmation window has started',
        'success',
        8000,
      );
      void refreshSales();
    } catch (e) {
      toast(e instanceof MarketplaceTxError ? e.message : 'Could not record the delivery', false);
    } finally {
      setBusyEscrowId(null);
    }
  };

  /**
   * Collect a gated payment the buyer never disputed.
   *
   * Only offered once the node's own `confirmDeadline` has passed: before that
   * the keeper refuses the message, and a button that is certain to fail is
   * worse than a line of text saying when it will work.
   */
  const collectPayment = async (escrow: ChainEscrow) => {
    const deadline = escrowUnix(escrow.confirmDeadline);
    if (!escrowRequiresFulfillment(escrow) || !escrowUnix(escrow.fulfilledAt)) {
      toastKind('No delivery is recorded on this escrow yet, so the chain will not pay it out', 'warning');
      return;
    }
    if (!deadline || Math.floor(Date.now() / 1000) < deadline) {
      toastKind(`The buyer’s dispute window closes ${deadlineText(deadline) || '(the escrow carries no window)'} — nothing was signed`, 'warning', 8000);
      return;
    }
    setBusyEscrowId(escrow.id);
    try {
      const mnemonic = await requestMnemonic();
      if (!mnemonic) return;
      await collectAfterWindow({ mnemonic, seller: st.wallet.address, escrowId: escrow.id });
      setSales((rows) => rows.map((x) => (x.id === escrow.id ? { ...x, status: 'released' } : x)));
      toastKind('Collected — the chain paid this escrow into your wallet', 'success', 8000);
      void refreshSales();
    } catch (e) {
      toast(e instanceof MarketplaceTxError ? e.message : 'Could not collect the payment', false);
    } finally {
      setBusyEscrowId(null);
    }
  };

  const catMatches = (value: string) =>
    cat === 'All' || (CATEGORY_LABELS[value] ?? value) === cat || value.toLowerCase() === cat.toLowerCase();

  const list = products.filter((p) =>
    catMatches(p.cat)
    // Applied here too, not only server-side: a caller feeding the `products`
    // seam holds its own rows, and the tabs would otherwise do nothing to them.
    && (kindTab === 'all' || (p.kind ?? 'product') === kindTab)
    && (kindTab !== 'service' || !serviceTab || p.service?.type === serviceTab)
    && (!anchoredOnly || p.chain?.state === 'active')
    && p.name.toLowerCase().includes(q.toLowerCase())
    && (!sellerFilter || p.sellerAddress.toLowerCase() === sellerFilter.toLowerCase())
  );
  const moreBeyondPage = Math.max(0, total - products.length);
  const inWish = (id: string) => st.marketplace.wishlist.includes(id);
  const inCart = (id: string) => st.marketplace.cart.some((c) => c.id === id);
  const cartTotalBaseUnits = st.marketplace.cart.reduce((sum, c) => {
    const product = products.find((p) => p.id === c.id);
    const units = product ? marketplaceTokenBaseUnits(product.price) : null;
    return units ? sum + units * BigInt(c.qty) : sum;
  }, 0n);
  // How many distinct chain-coded listings are in the cart, i.e. how many
  // escrows will come out gated. The buyer should read that before signing, not
  // discover it when a release is refused.
  const cartCodes = new Set(products
    .filter((p) => st.marketplace.cart.some((c) => c.id === p.id))
    .filter((p) => p.chain?.state === 'active' && p.chain.listing_id)
    .map((p) => p.chain!.listing_id));

  const toggleWish = (id: string) => {
    st.marketplace.wishlist = inWish(id) ? st.marketplace.wishlist.filter((w) => w !== id) : [...st.marketplace.wishlist, id];
    store.commit();
    toast(inWish(id) ? 'Removed from wishlist' : 'Added to wishlist');
  };

  const addCart = (id: string) => {
    const existing = st.marketplace.cart.find((c) => c.id === id);
    if (existing) existing.qty += 1;
    else st.marketplace.cart.push({ id, qty: 1 });
    store.commit();
    toast('Added to cart');
  };

  const checkout = async () => {
    if (!requireAccount('check out')) return;
    if (!requireLinkedWallet('order')) return;
    if (!st.wallet.pinEncryptedMnemonic || !st.wallet.address) {
      toastKind('Set up your wallet before checking out', 'warning');
      return;
    }
    if (st.marketplace.cart.length === 0) return;

    // Resolve and validate the whole basket before asking for a mnemonic. A
    // stale local cart can outlive a delisted product; silently skipping it used
    // to report "Escrow locked" even when no seller group could be created.
    const bySeller = new Map<string, Product[]>();
    for (const c of st.marketplace.cart) {
      const p = products.find((x) => x.id === c.id);
      if (!p) {
        toast('Cannot check out: one or more cart items are no longer available. Remove them and try again');
        return;
      }
      if (!Number.isInteger(c.qty) || c.qty < 1 || c.qty > 999) {
        toast(`Cannot check out “${p.name}”: quantity must be a whole number from 1 to 999`);
        return;
      }
      if (marketplaceTokenBaseUnits(p.price) === null) {
        toast(`Cannot check out “${p.name}”: its price must be a positive MALL amount with no more than six decimal places`);
        return;
      }
      if (!p.sellerAddress) {
        toast(`Cannot check out “${p.name}”: the listing has no seller address`);
        return;
      }
      const existing = bySeller.get(p.sellerAddress) || [];
      for (let i = 0; i < c.qty; i++) existing.push(p);
      bySeller.set(p.sellerAddress, existing);
    }
    if (bySeller.size === 0) return;

    const mnemonic = await requestMnemonic();
    if (!mnemonic) return;

    setCheckingOut(true);
    try {
      // One escrow per seller — a real MsgCreateEscrow is buyer↔seller,
      // so a cart spanning multiple sellers becomes one order (and one
      // signed transaction) per seller.
      const newOrders: (typeof st.marketplace.orders)[number][] = [];
      // Which escrows the chain will only pay after a recorded delivery. Counted
      // from what the node actually bound (`escrow_bound_to_listing`), not from
      // what this client asked for.
      const gated: string[] = [];
      let partialFailure: string | null = null;
      for (const [sellerAddress, items] of bySeller) {
        try {
          const totalBaseUnits = items.reduce((sum, p) => {
            const units = marketplaceTokenBaseUnits(p.price);
            if (units === null) {
              throw new MarketplaceTxError(`Cannot escrow “${p.name}”: its price is not an exact six-decimal MALL amount`);
            }
            return sum + units;
          }, 0n);
          const total = Number(totalBaseUnits) / 10 ** GAS_DECIMALS;
          const description = items.map((p) => p.name).join(', ').slice(0, 200);
          const lines = toOrderLines(items);

          // Bind the escrow to the chain-minted listing when the whole group is
          // that one listing. A bound escrow is a GATED one: x/marketplace
          // refuses to pay the seller until they record delivery (goods) or
          // completion (a service), which is the whole point of buying through
          // the chain. A mixed group cannot bind to a single code, so it stays
          // ungated and the buyer keeps the manual release — honest, and the
          // receipt says which one it is.
          const codes = [...new Set(items
            .filter((p) => p.chain?.state === 'active' && p.chain.listing_id)
            .map((p) => p.chain!.listing_id))];
          const boundListingId = codes.length === 1 ? codes[0] : '';

          const { escrowId, txHash, listingId: boundCode } = await createEscrow({
            mnemonic,
            buyer: st.wallet.address,
            seller: sellerAddress,
            amount: totalBaseUnits.toString(),
            denom: GAS_DENOM,
            description,
            disputeWindowSeconds: DISPUTE_WINDOW_SECONDS,
            listingId: boundListingId,
          });
          if (boundCode && escrowId) gated.push(escrowId);

          // The escrow is already locked at this point, so recording the receipt
          // is allowed to fail and must never fail the checkout with it. What it
          // cannot do is pretend: an unsaved row keeps its local id and shows a
          // "Save to account" action.
          let order: LocalOrder = {
            id: mintLocalOrderId(),
            items: items.map((p) => p.name),
            total,
            status: 'processing',
            ts: Date.now(),
            escrowId,
            sellerAddress,
            createTxHash: txHash,
            lines,
            recorded: false,
          };
          try {
            const saved = await marketplaceOrders.create({
              buyerAddress: st.wallet.address,
              sellerAddress,
              escrowId: escrowId || '',
              createTxHash: txHash || '',
              items: lines,
              total,
              description,
            });
            if (saved.ok && saved.data?.order) order = toLocalOrder(saved.data.order);
            else order.saveError = saved.error || 'the order service refused the receipt';
          } catch (e) {
            order.saveError = e instanceof Error ? e.message : 'network error';
          }
          newOrders.push(order);
        } catch (e) {
          partialFailure = e instanceof MarketplaceTxError ? e.message : 'Checkout failed';
          break;
        }
      }

      if (newOrders.length > 0) {
        const completedSellers = new Set(
          newOrders.map((order) => order.sellerAddress).filter((address): address is string => Boolean(address)),
        );
        st.marketplace.orders.unshift(...newOrders);
        // A later seller can fail after an earlier escrow is already locked.
        // Remove only completed sellers so retrying cannot duplicate that real
        // on-chain purchase; failed and unattempted lines remain in the cart.
        st.marketplace.cart = st.marketplace.cart.filter((line) => {
          const product = products.find((item) => item.id === line.id);
          return !product || !completedSellers.has(product.sellerAddress);
        });
        store.commit();

        const savedCount = newOrders.filter((order) => order.recorded).length;
        const unsaved = newOrders.length - savedCount;
        // What the money is waiting on, stated per escrow rather than as a
        // general promise: a bound escrow cannot pay out until the seller records
        // the delivery, an unbound one still needs the buyer's own release.
        const gateLine = gated.length
          ? `${gated.length} of ${newOrders.length} held until the seller records delivery or completion on chain`
          : 'held until you confirm delivery, or the seller approves a refund';
        toast(
          unsaved === 0
            ? `Escrow locked for ${newOrders.length} order(s) — receipts saved. Funds ${gateLine}`
            : `Escrow locked for ${newOrders.length} order(s) — ${unsaved} receipt(s) could not be saved and stay on this device until you retry from Orders. Funds ${gateLine}`,
        );

        // Raise it in the user's notification feed.
        store.pushNotification(
          'Order Confirmed',
          unsaved === 0
            ? `${newOrders.length} order(s) placed with escrow protection — receipts on your account`
            : `${newOrders.length} order(s) placed with escrow protection (${unsaved} receipt(s) not yet saved to your account)`,
          'transaction',
          'transactions',
        );
      }

      if (partialFailure) {
        toast(
          newOrders.length > 0
            ? `${partialFailure} — ${newOrders.length} seller order(s) completed; remaining items stay in your cart`
            : partialFailure,
        );
        return;
      }

      if (st.marketplace.cart.length === 0) setCartOpen(false);
    } catch (e) {
      const msg = e instanceof MarketplaceTxError ? e.message : 'Checkout failed';
      toast(msg);
    } finally {
      setCheckingOut(false);
    }
  };

  /**
   * Mirror a status change onto the account's order record.
   *
   * The escrow is what moved (or did not); this only keeps the receipt's
   * shipping label in sync with the row on screen. A failure here is never
   * presented as a failed delivery: the funds are already where the chain put
   * them, so the message says the status is on this device only.
   */
  const syncOrder = async (
    o: LocalOrder,
    patch: { status: OrderStatus; releaseTxHash?: string; disputeTxHash?: string }
  ) => {
    if (!o.recorded || !st.user.authed) return;
    const r = await marketplaceOrders.update(o.id, patch);
    if (!r.ok) toast(`Status kept on this device only — ${r.error || 'the order service could not be reached'}`);
  };

  /**
   * Save an order that checkout could not record, using the line detail it was
   * bought with. Rows older than account receipts carry no line detail, and
   * splitting the total evenly across item names would be inventing prices —
   * so those say so instead of POSTing a fabricated receipt.
   */
  const recordOrder = async (id: string) => {
    const o = st.marketplace.orders.find((x) => x.id === id);
    if (!o || o.recorded) return;
    if (!requireAccount('save orders to your account')) return;
    if (!o.lines || o.lines.length === 0) {
      toast('This purchase predates account receipts — its line items were never saved, so it cannot be recorded');
      return;
    }
    if (!o.sellerAddress) { toast('This order has no seller address, so it cannot be recorded'); return; }

    setRecordingOrderId(id);
    try {
      const r = await marketplaceOrders.create({
        buyerAddress: st.wallet.address,
        sellerAddress: o.sellerAddress,
        escrowId: o.escrowId || '',
        createTxHash: o.createTxHash || '',
        items: o.lines,
        total: o.total,
        description: o.items.join(', ').slice(0, 200),
      });
      if (!r.ok || !r.data?.order) {
        // Keep the row, keep the reason: the buyer can retry from here.
        o.saveError = r.error || 'the order service refused the receipt';
        store.commit();
        toast(`Could not save this order — ${o.saveError}`, false);
        return;
      }
      const saved = toLocalOrder(r.data.order);
      // The label the buyer already advanced locally is not lost by saving the
      // receipt; push it after the record exists so the server can accept it.
      const row: LocalOrder = { ...saved, status: o.status, releaseTxHash: o.releaseTxHash };
      const at = st.marketplace.orders.findIndex((x) => x.id === id);
      if (at >= 0) st.marketplace.orders[at] = row;
      else st.marketplace.orders.unshift(row);
      store.commit();
      if (row.status !== 'processing') await syncOrder(row, { status: row.status, releaseTxHash: row.releaseTxHash });
      toast(`Order ${saved.id} saved to your account${saved.escrowVerified ? ' — amount checked against the escrow' : ' — amount not yet checked against the escrow'}`);
    } finally {
      setRecordingOrderId(null);
    }
  };

  /**
   * Release is always an explicit buyer-signed action. For a disputed escrow,
   * read the chain's own status and ReleaseTime first: the deadline is set when
   * the dispute transaction executes, not when this browser filed it.
   */
  const releaseOrder = async (id: string, source: 'delivery' | 'dispute') => {
    if (!requireAccount(source === 'dispute' ? 'release a disputed order' : 'confirm delivery')) return;
    const o = st.marketplace.orders.find((x) => x.id === id);
    if (!o) return;
    if (source === 'delivery' && o.status !== 'transit') return;
    if (source === 'dispute' && o.status !== 'disputed') return;
    if (!st.wallet.pinEncryptedMnemonic || !st.wallet.address || !o.escrowId) {
      toast('Wallet or escrow reference missing — cannot release funds');
      return;
    }

    setBusyOrderId(id);
    try {
      if (source === 'dispute') {
        const result = await marketplaceApi.getEscrow(o.escrowId);
        if (!result.ok || !result.data?.escrow) {
          toast(`Could not check the on-chain dispute window — ${result.error || 'escrow query unavailable'}`, false);
          return;
        }
        const escrow = result.data.escrow;
        if (escrow.buyer && escrow.buyer !== st.wallet.address) {
          toast('This escrow belongs to a different buyer wallet — release was not signed');
          return;
        }
        if (escrow.status === 'released') {
          toast('The chain already shows these funds released to the seller — no second release was signed');
          return;
        }
        if (escrow.status === 'refunded') {
          toast('The chain already shows these funds refunded to the buyer — there is nothing left to release');
          return;
        }
        if (escrow.status !== 'disputed') {
          toast(`The chain reports this escrow as “${escrow.status}”, not disputed — release was not signed`);
          return;
        }
        const releaseTime = Number(escrow.releaseTime);
        if (!Number.isFinite(releaseTime) || releaseTime <= 0) {
          toast('The chain did not provide a valid dispute release time — release was not signed');
          return;
        }
        if (Date.now() < releaseTime * 1000) {
          toastKind(`The on-chain dispute window has not elapsed. Release becomes available after ${new Date(releaseTime * 1000).toLocaleString()}; no transaction was signed`, 'warning', 8000);
          return;
        }
      }

      if (source === 'delivery') {
        // A gated escrow cannot be released before the seller's record exists:
        // the keeper refuses the message. Asking the node first turns a certain
        // failure (and paid gas) into an explanation. A node that will not
        // answer does not block the release — the chain is the authority and
        // refuses it itself if the record is genuinely missing.
        const result = await marketplaceApi.getEscrow(o.escrowId);
        if (result.ok && result.data?.escrow) {
          const escrow = result.data.escrow;
          setEscrowFacts((f) => ({ ...f, [o.escrowId as string]: escrow }));
          if (escrow.status === 'released' || escrow.status === 'refunded') {
            toast(`The chain already shows these funds ${escrow.status} — no release was signed`);
            return;
          }
          if (escrowRequiresFulfillment(escrow) && !escrowUnix(escrow.fulfilledAt)) {
            const refundAfter = deadlineText(escrowUnix(escrow.refundAfter));
            toastKind(
              'The seller has not recorded this delivery on chain, so the escrow will not release. Their note appears on '
              + `your receipt when they do${refundAfter ? `; if they never do, you can reclaim the funds yourself after ${refundAfter}` : ''}`,
              'warning',
              8000,
            );
            return;
          }
        }
      }

      const releaseMnemonic = await requestMnemonic();
      if (!releaseMnemonic) return;
      const { txHash } = await releaseFunds({ mnemonic: releaseMnemonic, buyer: st.wallet.address, escrowId: o.escrowId });
      o.status = 'delivered';
      o.releaseTxHash = txHash;
      store.commit();
      await syncOrder(o, { status: 'delivered', releaseTxHash: txHash });

      store.pushNotification(
        source === 'dispute' ? 'Dispute Released' : 'Delivery Confirmed',
        source === 'dispute'
          ? 'Dispute window elapsed and the buyer released escrow to the seller'
          : 'Escrow released to seller — order complete',
        'transaction',
        'transactions'
      );
      toast(source === 'dispute'
        ? 'Dispute release window elapsed — escrow released to seller'
        : 'Delivery confirmed — escrow released to seller');
    } catch (e) {
      toast(e instanceof MarketplaceTxError ? e.message : 'Failed to release escrow funds', false);
    } finally {
      setBusyOrderId(null);
    }
  };

  /**
   * Read one order's escrow back off the node and hold the answer on the receipt.
   *
   * The status label a buyer clicked is not evidence of anything; this is the
   * only place they can see whether the seller's delivery record has landed, and
   * read the note the seller attached to it.
   */
  const checkOrderEscrow = async (o: LocalOrder) => {
    if (!o.escrowId) { toast('This receipt has no escrow id, so there is nothing to check on chain'); return; }
    setCheckingEscrowId(o.escrowId);
    const r = await marketplaceApi.getEscrow(o.escrowId);
    setCheckingEscrowId(null);
    if (!r.ok || !r.data?.escrow) {
      toast(`The chain could not be asked about escrow #${o.escrowId} — ${r.error || 'no answer from the node'}`);
      return;
    }
    if (r.data.escrow.buyer && st.wallet.address && r.data.escrow.buyer !== st.wallet.address) {
      toast('That escrow belongs to a different wallet — it is not the one this receipt points at');
      return;
    }
    setEscrowFacts((f) => ({ ...f, [o.escrowId as string]: r.data!.escrow }));
  };

  /**
   * The buyer's way out of a silent seller. Once the escrow's own refund deadline
   * passes with no delivery recorded, MsgClaimRefund returns the funds without
   * needing the seller to approve anything — so a counterparty who goes quiet
   * cannot hold money open for ever.
   */
  const claimOrderRefund = async (o: LocalOrder) => {
    if (!o.escrowId) return;
    const escrowId = o.escrowId;
    const escrow = escrowFacts[escrowId];
    if (!escrow) { toast('Check the escrow on chain first — the refund deadline comes from the chain, not this device'); return; }
    const refundAfter = escrowUnix(escrow.refundAfter);
    if (!refundAfter) { toast('This escrow carries no refund deadline, so no refund can be claimed from it'); return; }
    if (escrowUnix(escrow.fulfilledAt)) {
      toast('The seller has recorded a delivery, so this is a dispute rather than a refund — file one from the order');
      return;
    }
    if (Math.floor(Date.now() / 1000) < refundAfter) {
      toastKind(`The chain lets you reclaim these funds after ${deadlineText(refundAfter)}; nothing was signed`, 'warning', 8000);
      return;
    }
    if (!st.wallet.address) { toast('Connect your wallet first'); return; }
    setBusyOrderId(o.id);
    try {
      const mnemonic = await requestMnemonic();
      if (!mnemonic) return;
      await claimRefund({ mnemonic, buyer: st.wallet.address, escrowId });
      // The receipt vocabulary has no "refunded"; 'cancelled' is the honest
      // nearest label, and the chain row below says what actually happened.
      o.status = 'cancelled';
      store.commit();
      await syncOrder(o, { status: 'cancelled' });
      toastKind('Refund claimed — the chain returned the funds to your wallet, and the receipt is marked cancelled', 'success', 8000);
      await checkOrderEscrow(o);
    } catch (e) {
      toast(e instanceof MarketplaceTxError ? e.message : 'Could not claim the refund', false);
    } finally {
      setBusyOrderId(null);
    }
  };

  const advanceOrder = async (id: string) => {
    if (!requireAccount('manage your orders')) return;
    const o = st.marketplace.orders.find((x) => x.id === id);
    if (!o) return;
    const i = SHIP_FLOW.indexOf(o.status as (typeof SHIP_FLOW)[number]);
    if (i < 0 || i >= SHIP_FLOW.length - 1) return;

    if (i === SHIP_FLOW.length - 2) {
      // Final step: confirming delivery is what actually releases escrow
      // funds to the seller — must be signed by the buyer.
      await releaseOrder(id, 'delivery');
      return;
    }

    o.status = SHIP_FLOW[i + 1];
    store.commit();
    await syncOrder(o, { status: o.status });
  };

  const fileDispute = async (id: string) => {
    if (!requireAccount('open a dispute')) return;
    const o = st.marketplace.orders.find((x) => x.id === id);
    if (!o) return;
    if (!st.wallet.pinEncryptedMnemonic || !st.wallet.address || !o.escrowId) {
      toast('Wallet or escrow reference missing — cannot open a dispute');
      return;
    }
    const mnemonic = await requestMnemonic();
    if (!mnemonic) return;
    setBusyOrderId(id);
    try {
      await openDispute({ mnemonic, buyer: st.wallet.address, escrowId: o.escrowId });
      o.status = 'disputed';
      store.commit();
      await syncOrder(o, { status: 'disputed' });
      
      // Raise it in the user's notification feed.
      store.pushNotification(
        'Dispute Filed',
        'Dispute opened on-chain — funds held in escrow; resolution requires a seller refund or buyer release after the dispute window',
        'transaction',
        'transactions'
      );

      toast('Dispute opened on-chain — funds stay in escrow until the seller approves a refund or, after the dispute window, the buyer releases them to the seller; nothing resolves automatically');
    } catch (e) {
      toast(e instanceof MarketplaceTxError ? e.message : 'Failed to open dispute', false);
    } finally {
      setBusyOrderId(null);
    }
  };

  return (
    <div className={guest ? 'public-folio public-marketplace' : undefined}>
      {guest && (
        <>
          <a
            className="public-folio-skip"
            href="#/marketplace"
            onClick={(event) => {
              event.preventDefault();
              window.document.getElementById('marketplace-content')?.focus();
            }}
          >
            Skip to products
          </a>
          <header className="public-folio-header">
            <div className="public-folio-header-inner">
              <div className="folio-brand-row">
                <a className="public-folio-brand" href="#/landing" aria-label="Mallchain home">
                  <img src="/mallchain.svg" alt="" width="30" height="30" />
                  <span>Mallchain</span>
                </a>
                <ThemeToggle />
              </div>
              <nav className="public-folio-top-nav" aria-label="Public marketplace">
                <a href="#/marketplace" aria-current="page">Marketplace</a>
                <a href="#/explorer">Explorer</a>
                <a href="#/tokenomics">Tokenomics</a>
                <a href="#/docs">Documentation</a>
              </nav>
              <a className="btn btn-ghost public-folio-account" href="#/auth?mode=login">Sign in</a>
            </div>
          </header>
        </>
      )}

      <div
        className={guest ? 'public-marketplace-content' : undefined}
        id={guest ? 'marketplace-content' : undefined}
        tabIndex={guest ? -1 : undefined}
      >
      <div className="view-head">
        <div className="view-head-main">
          <h1 className="text-gradient">Marketplace</h1>
          <span className="sub">Products and services from real sellers · paid in MALL into on-chain escrow — the seller is paid when the order is fulfilled, not when you pay</span>
        </div>
        <div className="view-head-actions">
          <button className="btn btn-ghost btn-sm" onClick={() => requireAccount('open your orders') && setOrdersOpen(true)}>📦 Orders ({st.marketplace.orders.length})</button>
          <button className="btn btn-ghost btn-sm" onClick={loadMine}>🏷 My listings</button>
          {/* A seller's money is not in their listings, it is in the escrows a node
              holds for their address — and on Mallchain one of those is only
              payable after the seller records the delivery. */}
          <button className="btn btn-ghost btn-sm" onClick={loadSales}>💼 My sales</button>
          {/* The shop belongs to an account, so the way into its form is only
              offered where an account exists to own it. */}
          {st.user.authed && (
            <button className="btn btn-ghost btn-sm" onClick={openShop}>🏪 My shop</button>
          )}
          <button className="btn btn-ghost btn-sm" onClick={startNewListing}>＋ Sell a product or service</button>
          <button className="btn btn-primary btn-sm" onClick={() => setCartOpen(true)}>🛒 Cart ({st.marketplace.cart.reduce((a, c) => a + c.qty, 0)})</button>
        </div>
      </div>

      <div className="mp-filters">
        <div className="mp-filter-row" role="search" aria-label="Search marketplace">
          <input className="input search" placeholder="Search products or services…" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="row" role="group" aria-label="Kind of listing" style={{ gap: 6 }}>
            {([
              ['all', kindCounts ? String(kindCounts.product + kindCounts.service) : ''],
              ['product', kindCounts ? String(kindCounts.product) : ''],
              ['service', kindCounts ? String(kindCounts.service) : ''],
            ] as [ 'all' | ListingKind, string ][]).map(([value, count]) => (
              <button
                key={value}
                type="button"
                className={'btn btn-ghost btn-sm' + (kindTab === value ? ' gold' : '')}
                aria-pressed={kindTab === value}
                onClick={() => { setKindTab(value); setServiceTab(''); if (value === 'service') void loadTaxonomy(false); }}
              >
                {value === 'all' ? 'Everything' : value === 'service' ? '🔧 Services' : '📦 Products'}
                {count && ` (${count})`}
              </button>
            ))}
          </div>
          <select className="input" value={sort} onChange={(e) => setSort(e.target.value as CatalogSort)} aria-label="Sort listings">
            <option value="new">Newest first</option>
            <option value="oldest">Oldest first</option>
            <option value="price_asc">Price: low to high</option>
            <option value="price_desc">Price: high to low</option>
          </select>
        </div>

        {/* Jobs that actually have a listing, most listed first. The counts come
            from the same census the taxonomy endpoint answers with, so a chip
            that reads "Cleaning (3)" is the server saying three listings carry
            that slug — not this page's slice of them. */}
        {kindTab === 'service' && (taxonomy?.types?.length ?? 0) > 0 && (
          <div className="mp-filter-row" role="group" aria-label="Kind of service">
            <span className="mp-filter-label">Service</span>
            <button
              type="button"
              className={'btn btn-ghost btn-sm' + (serviceTab === '' ? ' gold' : '')}
              aria-pressed={serviceTab === ''}
              onClick={() => setServiceTab('')}
            >
              All jobs
            </button>
            {taxonomy!.types
              .filter((t) => (t.listings ?? 0) > 0)
              .sort((a, b) => (b.listings ?? 0) - (a.listings ?? 0))
              .slice(0, 12)
              .map((t) => (
                <button
                  key={t.slug}
                  type="button"
                  className={'btn btn-ghost btn-sm' + (serviceTab === t.slug ? ' gold' : '')}
                  aria-pressed={serviceTab === t.slug}
                  onClick={() => setServiceTab((prev) => (prev === t.slug ? '' : t.slug))}
                >
                  {t.glyph} {t.label} ({t.listings})
                </button>
              ))}
          </div>
        )}

        <div className="mp-filter-row" role="group" aria-label="Filter listings">
          <span className="mp-filter-label">Category</span>
          {['All', ...categories.map((c) => CATEGORY_LABELS[c] ?? c)].map((c) => (
            <button key={c} className={'btn btn-ghost btn-sm' + (cat === c ? ' gold' : '')} aria-pressed={cat === c} onClick={() => setCat(c)}>{c}</button>
          ))}
          <button
            type="button"
            className={'btn btn-ghost btn-sm' + (anchoredOnly ? ' gold' : '')}
            aria-pressed={anchoredOnly}
            title="Only listings whose code the chain minted and a node confirmed"
            onClick={() => setAnchoredOnly((v) => !v)}
          >
            ⛓ Chain code only
          </button>
        </div>

        <div className="mp-filter-row mp-lookup" role="search" aria-label="Look up a Mallchain listing code">
          <span className="mp-filter-label">Chain code</span>
          <input
            className="input"
            placeholder="Paste a chain code (MLCL-, MLCP-, MLCS-)"
            aria-label="Mallchain listing code"
            value={codeInput}
            maxLength={40}
            onChange={(e) => { setCodeInput(e.target.value); setCodeState('idle'); setRegistryMessage(''); }}
            onKeyDown={(e) => { if (e.key === 'Enter') void lookupCode(); }}
          />
          <button className="btn btn-ghost btn-sm" onClick={lookupCode} disabled={!codeInput.trim() || codeState === 'searching'}>
            {codeState === 'searching' ? 'Asking the chain…' : 'Check code'}
          </button>
          {/* Whether the registry answers at all: without this, "no listing has a
              chain code" and "the node is down" look the same to a buyer. */}
          {registry && (registry.reachable
            ? <span className="tiny muted">{registry.codesMinted} code{registry.codesMinted === 1 ? '' : 's'} minted by the chain</span>
            : <span className="chip">Chain registry not answering — codes shown are what the catalog stored</span>)}
        </div>
      </div>

      {registryMessage && (
        <div className="tiny mb" style={{ color: codeState === 'unreachable' ? 'var(--red)' : 'var(--txt-3)' }}>{registryMessage}</div>
      )}

      {codeState === 'found' && codeResult && (
        <div className="card mb" style={{ background: 'var(--bg-2)', padding: 12 }}>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <b className="mono">{codeResult.chain.sku}</b>
            <span className="tiny muted">id</span>
            <span className="mono" style={{ fontSize: 12 }}>{codeResult.chain.id}</span>
            <span className="chip">{KIND_LABELS[codeResult.chain.kind] ?? codeResult.chain.kind}</span>
            <span className="chip">{codeResult.chain.state}</span>
          </div>
          <div className="tiny muted" style={{ marginTop: 6 }}>
            {codeResult.chain.title} · registered by <span className="mono" style={{ fontSize: 11 }}>{codeResult.chain.seller}</span>
          </div>
          {codeResult.listing ? (
            <div className="row" style={{ marginTop: 8, gap: 8, flexWrap: 'wrap' }}>
              <button className="btn btn-primary btn-sm" onClick={() => setDetail(codeResult.listing as Product)}>Open this listing</button>
              <button className="btn btn-ghost btn-sm" onClick={() => { setBrowseShop(codeResult.chain.seller); setCodeState('idle'); }}>Visit the seller</button>
            </div>
          ) : (
            <div className="tiny muted" style={{ marginTop: 8 }}>
              The chain issued this code, but no listing on the shelf points at it — the seller may have removed the catalog
              copy while the code stays reserved. The record above is what the chain holds.
            </div>
          )}
        </div>
      )}

      {st.user.authed && contacts.length > 0 && (
        <div className="filter-row" aria-label="Find a saved seller">
          <RecipientPicker
            contacts={contacts}
            value={sellerFilter}
            onChange={setSellerFilter}
            label="Find a saved seller"
          />
          {sellerFilter && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSellerFilter('')}>Show all sellers</button>}
        </div>
      )}

      {catalogState === 'loading' && (
        <div className="empty-state">
          <div className="es-ico">🛍</div>
          <div className="es-t">Loading the catalog…</div>
          <div className="es-m">Reading what sellers have actually listed on Mallchain.</div>
        </div>
      )}

      {catalogState === 'failed' && (
        <div className="empty-state">
          <div className="es-ico">⚠️</div>
          <div className="es-t">The catalog could not be loaded</div>
          <div className="es-m">{catalogError}</div>
          <button className="btn btn-ghost btn-sm" onClick={() => setRefresh((n) => n + 1)}>Try again</button>
        </div>
      )}

      {catalogState === 'ready' && list.length === 0 && (
        <div className="empty-state">
          <div className="es-ico">🛍</div>
          {products.length === 0 ? (
            <>
              <div className="es-t">No listings yet</div>
              <div className="es-m">
                {total === 0
                  ? kindTab === 'all'
                    ? 'No seller has posted anything to the Mallchain catalog yet. You can still browse product and shop pages as more listings arrive. Sign in with a wallet to check out or publish a listing.'
                    : `No seller has offered ${kindTab === 'service' ? 'a job' : 'a product'} on Mallchain yet — the other shelf has listings, this one is open for whoever offers it. Sign in with a wallet to post yours.`
                  : `${total} listing(s) exist but none loaded in this view.`}
              </div>
              <button className="btn btn-primary btn-sm" onClick={startNewListing}>＋ Sell a product or service</button>
            </>
          ) : (
            <>
              <div className="es-t">No listings match</div>
              <div className="es-m">
                {serviceTab
                  ? `No “${taxonomy?.types.find((t) => t.slug === serviceTab)?.label ?? serviceTab}” listing matches ${q ? `“${q}”` : 'these filters'}.`
                  : `Nothing in ${cat === 'All' ? 'any category' : cat} ${kindTab === 'service' ? 'of the services shelf' : kindTab === 'product' ? 'of the products shelf' : ''} matches ${q ? `“${q}”` : 'these filters'}.`}
              </div>
              <button className="btn btn-ghost btn-sm" onClick={() => { setQ(''); setCat('All'); setKindTab('all'); setServiceTab(''); setAnchoredOnly(false); }}>Clear filters</button>
            </>
          )}
        </div>
      )}
      {catalogState === 'ready' && moreBeyondPage > 0 && (
        <div className="tiny muted mb">
          Showing {products.length} of {total} listings — narrow the search or pick a category to see the rest.
        </div>
      )}
      <div className="c-grid stagger">
        {catalogState === 'ready' && list.map((p) => {
          const chain = chainStateOf(p.chain);
          const kind: ListingKind = p.kind ?? 'product';
          return (
          <div key={p.id} className="c-card card-hover card-glow bg-gradient-card">
            <div className="c-banner">
              {/* The seller's own photograph when they uploaded one; the icon
                  they chose when they did not; and a stated fallback when a
                  stored image will not load, so a deleted file cannot pass
                  itself off as the product. */}
              <ListingImage media={p.media} glyph={p.img} alt={p.name} size={46} />
              <div>
                <div className="nm">{p.name}</div>
                <div className="cr">
                  {sellerLine(p)}
                  {typeof p.rating === 'number'
                    ? ` · ★ ${p.rating}${typeof p.reviewCount === 'number' ? ` (${p.reviewCount})` : ''}`
                    : ''}
                </div>
                <CardFacts product={p} />
              </div>
              <button className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={() => toggleWish(p.id)} title="Wishlist">
                {inWish(p.id) ? '❤️' : '🤍'}
              </button>
            </div>
            <div className="c-body">
              <div style={{ fontSize: 18, fontWeight: 800, color: 'var(--gold)' }}>
                {fmtToken(p.price)}
                {kind === 'service' && p.service?.unit
                  ? <span className="tiny muted" style={{ fontWeight: 600 }}> {SERVICE_UNIT_LABELS[p.service.unit] ?? `per ${p.service.unit}`}</span>
                  : null}
              </div>
              {/* The two things a buyer cannot get from the name or the price:
                  whether this is a thing or a job, and whether the chain minted
                  a code for it. A chip is enough; the detail is in the listing. */}
              <div className="row" style={{ gap: 6, marginTop: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <span className="chip">{kind === 'service' ? '🔧 Service' : '📦 Product'}</span>
                {chain.code && (
                  <span className={'chip' + (chain.tone === 'green' ? ' green' : '')} title={chain.text}>
                    ⛓ <span className="mono" style={{ fontSize: 11 }}>{chain.code}</span>
                  </span>
                )}
                {kind === 'service' && p.service?.durationMinutes
                  ? <span className="tiny muted">≈{p.service.durationMinutes} min</span>
                  : null}
              </div>
              <div className="c-foot" style={{ padding: 0, border: 'none' }}>
                <button className="btn btn-ghost" onClick={() => setDetail(p)}>Details</button>
                <button className="btn btn-primary" disabled={inCart(p.id)} onClick={() => addCart(p.id)}>{inCart(p.id) ? 'In cart' : kind === 'service' ? 'Book' : 'Add to cart'}</button>
              </div>
            </div>
          </div>
          );
        })}
      </div>

      {detail && (
        <ListingDetail
          product={detail}
          tokenUnit={TOKEN_UNIT}
          inCart={inCart(detail.id)}
          onClose={() => setDetail(null)}
          onAddToCart={() => { addCart(detail.id); setDetail(null); }}
          onVisitShop={(address) => { setDetail(null); setBrowseShop(address); }}
        />
      )}

      {editing && (
        <ListingForm
          mode={editing === 'new' ? 'create' : 'edit'}
          listing={editing === 'new' ? null : editing}
          categories={categories}
          conditions={conditions}
          serviceTaxonomy={taxonomy}
          saving={saving}
          onClose={() => setEditing(null)}
          onSubmit={(payload) => { void submitListing(payload); }}
        />
      )}

      {shopNoticeOpen && (
        <Modal title="Shops are managed on the marketplace website" onClose={() => setShopNoticeOpen(false)}>
          <p className="muted">
            Mallchain and the marketplace website are one marketplace: the same products and
            services, the same linked wallet, the same orders. Shops are created and edited on
            the marketplace website, and everything a shop adds appears here beside the
            seller's listings.
          </p>
          <p className="muted">
            This deployment has not been given the marketplace website's address yet, so there
            is nowhere to open.
          </p>
          <p className="tiny mono" style={{ color: 'var(--txt-3)' }}>
            Set VITE_MARKETPLACE_SITE_URL when building this app to enable the redirect.
          </p>
        </Modal>
      )}

      {browseShop && (
        <SellerShop
          address={browseShop}
          onClose={() => setBrowseShop(null)}
          onOpenListing={(l) => { setBrowseShop(null); setDetail(l as Product); }}
        />
      )}

      {mineOpen && (
        <Modal title="My listings" onClose={() => setMineOpen(false)} wide>
          <div className="pm-shop-head">
            <div className="grow">
              <div style={{ fontWeight: 800 }}>
                {myShop ? myShop.shopName : 'No shop name yet'}
              </div>
              <div className="tiny muted">
                {myShop
                  ? `Buyers see this on every listing${myShop.location ? ` · ${myShop.location}` : ''}${myShop.contactHandle ? ` · ${myShop.contactHandle}` : ''}`
                  : 'You have not opened a shop. Buyers still see your account name and wallet address on each listing.'}
              </div>
            </div>
            {myShopLogo && (
              <img className="pm-img pm-img-round" src={myShopLogo.url} alt="" width={40} height={40} />
            )}
            <button className="btn btn-ghost btn-sm" onClick={openShop}>
              {myShop ? 'Edit shop' : '＋ Open a shop'}
            </button>
            {myShop && (
              <button className="btn btn-ghost btn-sm" onClick={() => { setMineOpen(false); setBrowseShop(myShop.sellerAddress); }}>
                🏪 View as a buyer
              </button>
            )}
          </div>

          {mine.length === 0 && (
            <div className="empty" style={{ color: 'var(--txt-3)', padding: 20 }}>
              You have not posted a listing yet.
              <div style={{ marginTop: 10 }}>
                <button className="btn btn-primary btn-sm" onClick={() => { setMineOpen(false); startNewListing(); }}>＋ Sell a product or service</button>
              </div>
            </div>
          )}
          {mine.length > 0 && (
            <div className="tiny muted" style={{ marginBottom: 8 }}>
              Everything you have posted, paused and removed listings included — buyers only ever see the active ones.
              Up to {MAX_PRODUCT_IMAGES} images and 40 detail lines per listing.
            </div>
          )}
          {mine.map((l) => {
            const chain = chainStateOf(l.chain);
            const busy = mintingId === l.id;
            return (
            <div key={l.id} className="list-row">
              <ListingImage media={l.media} glyph={l.img} alt={l.name} size={36} />
              <div className="grow">
                <div className="t">{l.name}</div>
                <div className="m">
                  {fmtToken(l.price)}{l.kind === 'service' ? ` ${(SERVICE_UNIT_LABELS[l.service?.unit ?? ''] ?? `per ${l.service?.unit}`).toLowerCase()}` : ` · qty ${l.quantity}`} · {CATEGORY_LABELS[l.cat] ?? l.cat}
                  {(l.media?.length ?? 0) > 0 ? ` · ${l.media.length} image(s)` : ' · icon only'}
                  {l.sku ? ` · your code ${l.sku}` : ''}
                </div>
                <div className="m mono" style={{ fontSize: 10.5 }}>{l.id}</div>
                {/* The chain half of the record, said as plainly as it is true:
                    minted and matching, minted and stale, withdrawn, or absent. */}
                <div className="row" style={{ gap: 6, marginTop: 3, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span className={'tiny' + (chain.tone === 'green' ? ' gold' : ' muted')}>
                    ⛓ {chain.code ? `${chain.code} — ` : ''}{chain.text}
                  </span>
                </div>
              </div>
              <StatusChip status={l.status === 'active' ? 'delivered' : l.status === 'paused' ? 'processing' : 'cancelled'} />
              {!chain.code && l.status !== 'removed' && (
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() => mintChainCode(l)}
                  disabled={busy}
                  title="Signs a MsgRegisterListing with your wallet. The chain issues the listing ID and the product code; nobody can choose them."
                >
                  {busy ? 'Minting…' : '⛓ Mint chain code'}
                </button>
              )}
              {chain.code && !l.chain?.hash_matches && l.status !== 'removed' && (
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() => reanchorListing(l)}
                  disabled={busy}
                  title="Signs a MsgUpdateListing so the chain's content hash matches this copy again. The code itself never changes."
                >
                  {busy ? 'Updating…' : 'Re-anchor on chain'}
                </button>
              )}
              <button className="btn btn-ghost btn-sm" onClick={() => { setMineOpen(false); startEditListing(l); }}>Edit</button>
              {l.status === 'active' ? (
                <button className="btn btn-ghost btn-sm" onClick={() => setListingStatus(l.id, 'paused')}>Pause</button>
              ) : l.status === 'paused' ? (
                <button className="btn btn-ghost btn-sm" onClick={() => setListingStatus(l.id, 'active')}>Relist</button>
              ) : (
                <span className="tiny muted">removed</span>
              )}
              {l.status !== 'removed' && (
                <button className="btn btn-danger btn-sm" onClick={() => removeListing(l.id)}>Remove</button>
              )}
            </div>
            );
          })}
          {mine.length > 0 && (
            <div className="tiny muted" style={{ marginTop: 10 }}>
              A chain code is what turns a listing into something a receipt can quote: the chain mints it, and a buyer can paste it
              into the marketplace search to see this exact record. Minting costs one transaction fee and is optional — but until a
              listing has one, its purchases cannot be gated on a recorded delivery.
            </div>
          )}
        </Modal>
      )}

      {salesOpen && (
        <Modal title="My sales" onClose={() => setSalesOpen(false)} wide>
          <div className="muted" style={{ fontSize: 12, marginBottom: 10 }}>
            Every payment a node currently holds for <span className="mono" style={{ fontSize: 11 }}>{shortAddress(st.wallet.address)}</span>.
            On Mallchain the money moves on a record rather than a word: where a listing has a chain code, its escrow stays in the
            module until you sign that the item was delivered or the job was done.
          </div>

          {salesState === 'loading' && (
            <div className="empty" style={{ color: 'var(--txt-3)', padding: 20 }}>Reading the chain’s escrow records…</div>
          )}
          {salesState === 'failed' && (
            <div className="empty-state">
              <div className="es-ico">⚠️</div>
              <div className="es-t">The chain could not be read</div>
              <div className="es-m">{salesError}</div>
              <button className="btn btn-ghost btn-sm" onClick={loadSales}>Try again</button>
            </div>
          )}
          {salesState === 'ready' && sales.length === 0 && (
            <div className="empty-state">
              <div className="es-ico">💼</div>
              <div className="es-t">No payment is being held for this wallet</div>
              <div className="es-m">
                When a buyer checks out of one of your chain-coded listings, their funds appear here as soon as the escrow locks —
                before you deliver, and before you are paid.
              </div>
              <button className="btn btn-primary btn-sm" onClick={() => { setSalesOpen(false); setMineOpen(true); void loadMine(); }}>
                Check your listings
              </button>
            </div>
          )}
          {sales.map((e) => {
            const stage = escrowStage(e);
            const busy = busyEscrowId === e.id;
            const gated = escrowRequiresFulfillment(e);
            const fulfilled = escrowUnix(e.fulfilledAt);
            const deadline = escrowUnix(e.confirmDeadline);
            const windowClosed = Boolean(deadline) && Math.floor(Date.now() / 1000) >= deadline;
            return (
              <div key={e.id} className="card mb" style={{ background: 'var(--bg-2)', padding: 12 }}>
                <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                  <b className="mono" style={{ fontSize: 12 }}>Escrow #{e.id}</b>
                  <span className={'chip' + (stage.tone === 'green' ? ' green' : stage.tone === 'red' ? ' red' : '')}>{stage.label}</span>
                  <b className="gold" style={{ marginLeft: 'auto' }}>{escrowAmountText(e)}</b>
                </div>
                <div className="tiny muted" style={{ marginTop: 6 }}>
                  {e.description || 'No description on the escrow'}
                  {' · buyer '}<span className="mono" style={{ fontSize: 11 }}>{shortAddress(e.buyer)}</span>
                  {e.listingId ? <> {' · listing '}<span className="mono" style={{ fontSize: 11 }}>{e.listingId}</span></> : ' · not bound to a chain listing code'}
                </div>
                <div className="tiny muted" style={{ marginTop: 4 }}>{stage.detail}</div>
                {e.fulfillmentNote && (
                  <div className="tiny" style={{ marginTop: 6, paddingLeft: 8, borderLeft: '2px solid var(--gold)' }}>
                    You recorded: “{e.fulfillmentNote}”
                  </div>
                )}
                <div className="row" style={{ gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                  {gated && !fulfilled && e.status === 'held' && (
                    <button
                      className="btn btn-primary btn-sm"
                      onClick={() => { setFulfillTarget(e); setFulfillNote(''); }}
                      disabled={busy}
                    >
                      {busy ? 'Signing…' : '✓ Record delivery / completion'}
                    </button>
                  )}
                  {gated && fulfilled && e.status === 'held' && (
                    windowClosed ? (
                      <button className="btn btn-primary btn-sm" onClick={() => collectPayment(e)} disabled={busy}>
                        {busy ? 'Signing…' : 'Collect payment'}
                      </button>
                    ) : (
                      <span className="tiny muted">Collectable after {deadlineText(deadline)}</span>
                    )
                  )}
                  {e.status === 'pending' && (
                    <span className="tiny muted">The broadcast has not been executed yet — the node is holding the transaction.</span>
                  )}
                  {(e.status === 'released' || e.status === 'refunded') && (
                    <span className="tiny muted">
                      The transaction that moved it is in the chain’s own history under escrow #{e.id}.
                    </span>
                  )}
                  <button className="btn btn-ghost btn-sm" onClick={loadSales}>Refresh from the chain</button>
                </div>
              </div>
            );
          })}

          {sales.length > 0 && (
            <div className="tiny muted">
              Amounts and deadlines come from the node, not from this browser. A recorded delivery starts the buyer’s dispute window;
              if they raise none, you collect the payment yourself once that window closes. Nothing pays out on a timer alone.
            </div>
          )}
        </Modal>
      )}

      {fulfillTarget && (
        <Modal title="Record the delivery on chain" onClose={() => setFulfillTarget(null)}>
          <div className="tiny muted mb">
            Escrow #{fulfillTarget.id} · <b className="gold">{escrowAmountText(fulfillTarget)}</b>
            {fulfillTarget.listingId ? <> · listing <span className="mono">{fulfillTarget.listingId}</span></> : null}
          </div>
          <label className="lbl" htmlFor="fulfill-note">What did you deliver or perform?</label>
          <textarea
            id="fulfill-note"
            className="input"
            rows={4}
            maxLength={500}
            placeholder="e.g. Two 50kg bags delivered to the buyer at Westlands, signed for by the receiver — or: office deep-clean completed, 3 rooms, 4 hours"
            value={fulfillNote}
            onChange={(ev) => setFulfillNote(ev.target.value)}
          />
          <div className="row" style={{ justifyContent: 'space-between', marginTop: 4 }}>
            <span className="tiny muted">{fulfillNote.length}/500 · the chain’s limit for this note</span>
            <span className="tiny muted">{deadlineText(escrowUnix(fulfillTarget.confirmDeadline)) ? 'Window already running' : 'Starts the buyer’s dispute window'}</span>
          </div>
          <div className="tiny muted" style={{ marginTop: 10 }}>
            This is signed by your wallet and stored on the escrow. Until it lands, the chain will not release these funds to you and
            the buyer cannot claim them back early. If what you wrote turns out to be wrong, a dispute is the way to unwind it — the
            record itself cannot be edited or deleted.
          </div>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={() => setFulfillTarget(null)} disabled={busyEscrowId === fulfillTarget.id}>Cancel</button>
            <button
              className="btn btn-primary"
              onClick={recordFulfillment}
              disabled={!fulfillNote.trim() || busyEscrowId === fulfillTarget.id}
            >
              {busyEscrowId === fulfillTarget.id ? 'Signing…' : 'Sign delivery record'}
            </button>
          </div>
        </Modal>
      )}

      {cartOpen && (
        <Modal title="Your cart" onClose={() => setCartOpen(false)}>
          {st.marketplace.cart.length === 0 && <div className="empty" style={{ color: 'var(--txt-3)', padding: 20, textAlign: 'center' }}>Your cart is empty.</div>}
          {st.marketplace.cart.map((c) => {
            const p = products.find((x) => x.id === c.id);
            return (
              <div key={c.id} className="list-row">
                <ListingImage media={p?.media} glyph={p?.img} alt={p?.name || 'Cart item'} size={36} />
                <div className="grow"><div className="t">{p?.kind === 'service' ? '🔧 ' : '📦 '}{p?.name}</div><div className="m">qty {c.qty}{p?.kind === 'service' && p.service?.unit ? ` × ${(SERVICE_UNIT_LABELS[p.service.unit] ?? `per ${p.service.unit}`).replace('fixed price for the job', 'fixed price')}` : ` × ${fmtToken(p?.price || 0)}`}</div></div>
                <b>{formatMarketplaceTokenLineTotal(p?.price || 0, c.qty, TOKEN_UNIT)}</b>
              </div>
            );
          })}
          {st.marketplace.cart.length > 0 && (
            <>
              <div style={{ textAlign: 'right', fontSize: 15, fontWeight: 800, marginTop: 8 }}>Total: <span className="gold">{formatMarketplaceTokenBaseUnits(cartTotalBaseUnits, TOKEN_UNIT)}</span></div>
              <div className="tiny mb">
                Checkout requires a signed-in account and a wallet. Funds are locked in one on-chain escrow per seller;
                network gas is separate from this total.
                {cartCodes.size > 0 && (
                  <> {cartCodes.size} of the listing{cartCodes.size === 1 ? '' : 's'} here carry a chain code, so{' '}
                    {cartCodes.size === 1 ? 'its escrow' : 'those escrows'} cannot pay out until the seller signs a record of what
                    was delivered or performed.
                  </>
                )}
                {' '}Release is always a signature: yours once the work is recorded as done, the seller’s if they refund you, or
                your own refund claim if they go quiet past the escrow’s deadline. Nothing pays out on a timer.
              </div>
              <div className="modal-actions">
                <button className="btn btn-ghost" onClick={() => setCartOpen(false)} disabled={checkingOut}>Keep shopping</button>
                <button className="btn btn-primary" onClick={checkout} disabled={checkingOut}>{checkingOut ? 'Locking escrow…' : 'Checkout (escrow)'}</button>
              </div>
            </>
          )}
        </Modal>
      )}

      {ordersOpen && (
        <Modal title="Your orders" onClose={() => setOrdersOpen(false)} wide>
          <div className="muted" style={{ fontSize: 12, marginBottom: 10 }}>
            {ordersState === 'loading' && 'Loading your account\'s order history…'}
            {ordersState === 'ready' && 'Order history from your account — the same receipts on every device you sign in from.'}
            {ordersState === 'failed' && `Account history unavailable: ${ordersError} — showing what this device recorded.`}
            {ordersState === 'anonymous' && 'Signed out: these are the orders recorded in this browser only. Sign in to see your account\'s full history.'}
            {ordersState === 'idle' && ''}
          </div>
          {st.marketplace.orders.length === 0 && <div className="empty" style={{ color: 'var(--txt-3)', padding: 20 }}>No orders yet — place your first order.</div>}
          {st.marketplace.orders.map((o) => {
            const step = SHIP_FLOW.indexOf(o.status as (typeof SHIP_FLOW)[number]) + (o.status === 'delivered' ? 1 : 0);
            const busy = busyOrderId === o.id;
            const saving = recordingOrderId === o.id;
            const fact = o.escrowId ? escrowFacts[o.escrowId] : undefined;
            const stage = fact ? escrowStage(fact) : null;
            const waitingOnSeller = Boolean(fact) && escrowRequiresFulfillment(fact) && !escrowUnix(fact?.fulfilledAt) && fact?.status === 'held';
            const refundable = waitingOnSeller && escrowUnix(fact?.refundAfter) > 0 && Math.floor(Date.now() / 1000) >= escrowUnix(fact?.refundAfter);
            // What the amount is backed by. Four honest states, and the escrow
            // reference itself is shown whenever it exists — an unsaved
            // receipt still names the escrow the buyer can go check on-chain.
            const escrowLine = o.escrowId
              ? `Escrow #${o.escrowId}${o.recorded === false
                  ? ' · not yet recorded to your account, so not cross-checked'
                  : o.escrowVerified
                    ? ' · amount verified on-chain'
                    : ' · amount not checked against the chain'}`
              : o.recorded === false
                ? ''
                : 'No on-chain escrow recorded — this amount is the receipt, not a chain fact';
            return (
              <div key={o.id} className="card card-glow bg-gradient-card mb" style={{ background: 'var(--bg-2)' }}>
                <div className="row">
                  <div className="grow"><b>{o.id}</b> <span className="muted">· {new Date(o.ts).toLocaleDateString()}</span></div>
                  <StatusChip status={o.status} />
                  <b className="gold">{fmtToken(o.total)}</b>
                </div>
                <div className="muted" style={{ fontSize: 12, margin: '6px 0' }}>{o.items.join(', ')}</div>
                {escrowLine && <div className="tiny muted">{escrowLine}</div>}
                {/* The chain's own answer about this payment, when it has been
                    read. Until then the row above is a label, not a fact. */}
                {stage && (
                  <div className="row" style={{ gap: 6, marginTop: 4, alignItems: 'baseline', flexWrap: 'wrap' }}>
                    <span className={'chip' + (stage.tone === 'green' ? ' green' : stage.tone === 'red' ? ' red' : '')}>⛓ {stage.label}</span>
                    <span className="tiny muted">{stage.detail}</span>
                  </div>
                )}
                {fact?.fulfillmentNote && (
                  <div className="tiny" style={{ marginTop: 4, paddingLeft: 8, borderLeft: '2px solid var(--gold)' }}>
                    The seller recorded: “{fact.fulfillmentNote}”
                  </div>
                )}
                {o.recorded === false && (
                  <div className="row" style={{ marginTop: 4 }}>
                    <span className="chip">On this device only</span>
                    <button className="btn btn-ghost btn-sm" onClick={() => recordOrder(o.id)} disabled={saving}>
                      {saving ? 'Saving…' : 'Save to account'}
                    </button>
                    {o.saveError && <span className="tiny muted">{o.saveError}</span>}
                  </div>
                )}
                {SHIP_FLOW.includes(o.status as (typeof SHIP_FLOW)[number]) && <Stepper steps={[...SHIP_FLOW]} current={step} />}
                <div className="row">
                  {o.escrowId && (
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={() => checkOrderEscrow(o)}
                      disabled={checkingEscrowId === o.escrowId}
                      title="Reads this escrow off a node: what the chain holds, whether the seller recorded the delivery, and when a refund becomes yours to take"
                    >
                      {checkingEscrowId === o.escrowId ? 'Reading the chain…' : fact ? 'Re-read the chain' : 'Read the chain'}
                    </button>
                  )}
                  {o.status !== 'delivered' && o.status !== 'cancelled' && o.status !== 'disputed' && !(waitingOnSeller && o.status === 'transit') && (
                    <button className="btn btn-primary btn-sm" onClick={() => advanceOrder(o.id)} disabled={busy}>
                      {busy ? 'Releasing…' : 'Advance status'}
                    </button>
                  )}
                  {waitingOnSeller && o.status === 'transit' && (
                    <span className="chip">🔒 Releases when the seller records the delivery</span>
                  )}
                  {refundable && (
                    <button className="btn btn-primary btn-sm" onClick={() => claimOrderRefund(o)} disabled={busy}>
                      {busy ? 'Signing…' : 'Claim my refund'}
                    </button>
                  )}
                  {o.status === 'delivered' && <span className="chip green">✓ Escrow released</span>}
                  {/* MsgOpenDispute only works while the module still holds the
                      funds; after a release there is nothing left to dispute,
                      so the button is gone rather than promising a 400. */}
                  {(o.status === 'processing' || o.status === 'shipped' || o.status === 'transit') && (
                    <button className="btn btn-danger btn-sm" onClick={() => fileDispute(o.id)} disabled={busy}>
                      {busy ? 'Filing…' : 'File dispute'}
                    </button>
                  )}
                  {o.status === 'disputed' && (
                    <div className="row" style={{ flexWrap: 'wrap' }}>
                      <span className="chip">⚖ Disputed — funds held; no automatic resolution</span>
                      <button
                        className="btn btn-primary btn-sm"
                        onClick={() => releaseOrder(o.id, 'dispute')}
                        disabled={busy || !o.escrowId}
                      >
                        {busy ? 'Checking / releasing…' : 'Release to seller'}
                      </button>
                      <span className="tiny muted">Checks the escrow’s on-chain release time before signing. The seller can still approve a refund.</span>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </Modal>
      )}
      </div>

      {guest && (
        <footer className="public-folio-footer">
          <div>
            <span>Mallchain marketplace</span>
            <p>Public listings, seller shops and MALL prices. Sign in to order or sell.</p>
          </div>
          <nav aria-label="Marketplace documents">
            <a href="#/terms">Terms</a>
            <a href="#/privacy">Privacy</a>
            <a href="#/tokenomics">Tokenomics</a>
            <a href="#/security-audit">Security &amp; disclosure</a>
          </nav>
        </footer>
      )}
    </div>
  );
}
