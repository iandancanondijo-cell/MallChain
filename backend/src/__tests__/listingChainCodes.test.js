/**
 * The chain-code layer, tested below the route.
 *
 * Three things have to stay true for an on-chain listing code to be worth
 * printing on a receipt, and each is a separate module here:
 *
 *  1. The canonical payload (utils/listingContentHash.js) is one fixed list of
 *     fields. It is hashed by the seller's browser and re-hashed by the API, so
 *     a silent change to either — or dropping `quantity` back in — makes every
 *     anchored listing read as stale. Golden vectors pin the bytes.
 *  2. The service catalogue (utils/serviceTaxonomy.js) is what the seller's form
 *     offers, and the pre-fill a service listing gets. An entry whose `unit` or
 *     `category` is outside the vocabularies the schema validates against would
 *     make the form offer a choice the API rejects.
 *  3. Reading a node (services/marketplaceListingChain.js) is the only way a
 *     `chain` block gets written. "Not on the chain" and "the node did not
 *     answer" must stay different answers, and identity (whose code is this)
 *     must stay separate from lifecycle (is it retired) and staleness (does the
 *     anchor still match) — otherwise a retired code stops being *this
 *     listing's* code and the storefront loses an identity it already showed a
 *     buyer.
 *
 * The route-level rules — a code is only stored after a node read, a service
 * needs a `type`, a product cannot carry a `service` block — are in
 * marketplaceCatalog.test.js.
 */
const crypto = require('crypto');

jest.mock('../utils/chainClient', () => ({ get: jest.fn() }));

const chainClient = require('../utils/chainClient');
const {
  SERVICE_TYPES,
  SERVICE_TYPE_SLUGS,
  SERVICE_UNITS,
  SERVICE_SCHEDULING,
  SERVICE_LOCATIONS,
  SERVICE_RECURRENCE,
  serviceType,
  taxonomyPayload,
} = require('../utils/serviceTaxonomy');
const { chainCategoryOf, canonicalLines, listingContentHash } = require('../utils/listingContentHash');
const {
  QUERY_BASE,
  readChainListing,
  readListingSeq,
  normaliseListing,
  verifyListingRecord,
} = require('../services/marketplaceListingChain');

const SELLER = 'mall1nma8m9jl3e5mscr0rrn93hq43thw7ve6xfee4f';
const OTHER_SELLER = 'mall1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqslg7xq';

// models/MarketplaceListing.js enum. A taxonomy entry outside this list would
// produce a document mongoose refuses to save.
const LISTING_CATEGORIES = ['food', 'fashion', 'home', 'tech', 'agriculture', 'health', 'services', 'other'];

const PRODUCT = {
  kind: 'product',
  category: 'food',
  title: 'Nairobi Roast Coffee — 500g',
  description: 'Single origin, whole bean.',
  price: 32.5,
  sku: 'KB-500-01',
  brand: 'Kilimanjaro Roasters',
  condition: 'new',
  tags: ['coffee', 'single-origin'],
  attributes: [{ name: 'Weight', value: '500 g' }, { name: 'Roast', value: 'Medium' }],
};

const SERVICE = {
  kind: 'service',
  category: 'services',
  title: 'Leak repair and pipe replacement',
  description: 'Leak tracing, pipe replacement and fixture refitting, parts billed separately.',
  price: 45,
  sku: '',
  tags: [],
  attributes: [],
  service: {
    type: 'plumbing',
    unit: 'visit',
    durationMinutes: 90,
    scheduling: 'by_appointment',
    location: 'onsite',
    recurrence: 'one_off',
    leadTimeHours: 4,
    deliverables: ['Written diagnosis', '12-month workmanship warranty'],
    area: 'Nairobi metro',
  },
};

describe('service taxonomy', () => {
  it('covers everyday jobs across every service-shaped category', () => {
    expect(SERVICE_TYPES.length).toBeGreaterThanOrEqual(30);
    // The point of the catalogue is breadth: a buyer looking for a plumber and
    // a buyer looking for a tutor must both find their form pre-filled.
    expect(new Set(SERVICE_TYPES.map((t) => t.category)).size).toBeGreaterThanOrEqual(6);
  });

  it('offers only vocabulary the create/update schemas accept', () => {
    const bad = [];
    for (const entry of SERVICE_TYPES) {
      if (!SERVICE_UNITS.includes(entry.unit)) bad.push(`${entry.slug}.unit=${entry.unit}`);
      if (!SERVICE_SCHEDULING.includes(entry.scheduling)) bad.push(`${entry.slug}.scheduling=${entry.scheduling}`);
      if (!SERVICE_LOCATIONS.includes(entry.location)) bad.push(`${entry.slug}.location=${entry.location}`);
      if (!SERVICE_RECURRENCE.includes(entry.recurrence)) bad.push(`${entry.slug}.recurrence=${entry.recurrence}`);
      if (!LISTING_CATEGORIES.includes(entry.category)) bad.push(`${entry.slug}.category=${entry.category}`);
    }
    expect(bad).toEqual([]);
  });

  it('names every entry with a unique slug and something to render', () => {
    expect(new Set(SERVICE_TYPE_SLUGS).size).toBe(SERVICE_TYPES.length);
    expect(SERVICE_TYPE_SLUGS).toEqual(SERVICE_TYPES.map((t) => t.slug));
    for (const entry of SERVICE_TYPES) {
      // /^[a-z0-9_]{1,40}$/ is what the browse filter and the route accept.
      expect(entry.slug).toMatch(/^[a-z0-9_]{1,40}$/);
      expect(entry.label.trim().length).toBeGreaterThan(0);
      expect(entry.glyph.trim().length).toBeGreaterThan(0);
      expect(Number.isInteger(entry.durationMinutes)).toBe(true);
      expect(entry.durationMinutes).toBeGreaterThan(0);
    }
  });

  it('resolves a slug case- and whitespace-insensitively, and says null for a job it has never seen', () => {
    expect(serviceType(' Plumbing ')).toMatchObject({ slug: 'plumbing', unit: 'visit' });
    // A seller who bores wells is offering a real service. The route stores the
    // slug either way; the catalogue only decides what the form suggests.
    expect(serviceType('borehole_drilling')).toBeNull();
    expect(serviceType(undefined)).toBeNull();
  });

  it('ships the vocabularies and the catalogue together so a form cannot offer a rejected option', () => {
    const payload = taxonomyPayload();
    expect(Object.keys(payload).sort()).toEqual(['locations', 'recurrence', 'scheduling', 'types', 'units']);
    expect(payload.units).toBe(SERVICE_UNITS);
    expect(payload.types).toBe(SERVICE_TYPES);
  });
});

describe('chainCategoryOf', () => {
  it('uses the product category, since that is already the specific thing', () => {
    expect(chainCategoryOf(PRODUCT)).toBe('food');
  });

  it('uses the job slug for a service so the SKU says PLU and not SER', () => {
    expect(chainCategoryOf(SERVICE)).toBe('plumbing');
  });

  it('falls back to the listing category when the service has no slug', () => {
    expect(chainCategoryOf({ kind: 'service', category: 'home', service: { unit: 'visit' } })).toBe('home');
  });

  it('answers "other" rather than an empty segment for a listing with neither', () => {
    expect(chainCategoryOf({ kind: 'service' })).toBe('other');
    expect(chainCategoryOf({})).toBe('other');
    expect(chainCategoryOf(undefined)).toBe('other');
  });
});

describe('canonical content hash', () => {
  it('produces the pinned payload for a product', () => {
    expect(canonicalLines(PRODUCT)).toEqual([
      'mallchain-listing-v1',
      'kind=product',
      'category=food',
      'title=Nairobi Roast Coffee — 500g',
      'description=Single origin, whole bean.',
      'price=32.500000',
      'sku=KB-500-01',
      'brand=Kilimanjaro Roasters',
      'condition=new',
      'tags=coffee,single-origin',
      'attributes=Roast:Medium&Weight:500 g',
    ]);
    expect(listingContentHash(PRODUCT))
      .toBe('f325ad81dd674d68f3966f7e36c7b4d7b23c70c5000bb24db1968773474da275');
  });

  it('appends the terms of the job for a service, and only then', () => {
    expect(canonicalLines(SERVICE)).toContain(
      'service=plumbing|visit|onsite|by_appointment|one_off|90|4|12-month workmanship warranty,Written diagnosis|Nairobi metro'
    );
    expect(listingContentHash(SERVICE))
      .toBe('080d260c304664e0e6462e98878766bedda21a36cc34fd6f9f06975dde1c1114');
    // A product has no job terms to promise, so the line must not appear —
    // otherwise every product hash depends on an empty field that could later
    // be filled in by a different code path.
    expect(canonicalLines(PRODUCT).some((l) => l.startsWith('service='))).toBe(false);
  });

  it('does not change when the fields it deliberately excludes change', () => {
    const before = listingContentHash({ ...PRODUCT, quantity: 12, status: 'active', image: '☕', media: ['u-1-a.jpg'] });
    const after = listingContentHash({
      ...PRODUCT,
      quantity: 1,                 // sold down — anchoring this would un-anchor on every purchase
      status: 'paused',
      image: '📦',
      media: ['u-1-reexported.jpg'], // re-uploading the same photograph is not a changed promise
      sellerAddress: OTHER_SELLER,
      createdAt: new Date('2020-01-01'),
    });
    expect(after).toBe(before);
  });

  it('changes when anything the buyer was shown changes', () => {
    const base = listingContentHash(PRODUCT);
    expect(listingContentHash({ ...PRODUCT, price: 32.51 })).not.toBe(base);
    expect(listingContentHash({ ...PRODUCT, title: 'Nairobi Roast Coffee — 1kg' })).not.toBe(base);
    expect(listingContentHash({ ...PRODUCT, description: 'Different roast.' })).not.toBe(base);
    expect(listingContentHash({ ...PRODUCT, tags: ['coffee'] })).not.toBe(base);
    expect(listingContentHash({ ...PRODUCT, brand: '' })).not.toBe(base);
    expect(listingContentHash({ ...SERVICE, service: { ...SERVICE.service, unit: 'hour' } })).not.toBe(listingContentHash(SERVICE));
  });

  it('renders the same promise from a differently ordered or padded record', () => {
    // Sellers edit through PATCH, so the same content can arrive in any order.
    const shuffledTags = { ...PRODUCT, tags: ['single-origin', 'coffee'] };
    expect(listingContentHash(shuffledTags)).toBe(listingContentHash(PRODUCT));
    const shuffledAttrs = { ...PRODUCT, attributes: [...PRODUCT.attributes].reverse() };
    expect(listingContentHash(shuffledAttrs)).toBe(listingContentHash(PRODUCT));
    const padded = { ...PRODUCT, title: `  ${PRODUCT.title}  `, price: '32.500000' };
    expect(listingContentHash(padded)).toBe(listingContentHash(PRODUCT));
    // Whitespace that belongs to the copy itself survives trimming.
    expect(listingContentHash({ ...PRODUCT, title: 'Nairobi  Roast' })).not.toBe(listingContentHash({ ...PRODUCT, title: 'Nairobi Roast' }));
  });

  it('keeps price at the chain six-decimal granularity, and blank when it is not a number', () => {
    expect(canonicalLines({ ...PRODUCT, price: 0.000001 })).toContain('price=0.000001');
    expect(canonicalLines({ ...PRODUCT, price: undefined })).toContain('price=');
    expect(canonicalLines({ ...PRODUCT, price: 'abc' })).toContain('price=');
  });

  it('defaults kind to product, so a record written before services existed keeps its hash', () => {
    const preService = { ...PRODUCT };
    delete preService.kind;
    expect(canonicalLines(preService)[1]).toBe('kind=product');
    expect(listingContentHash(preService)).toBe(listingContentHash(PRODUCT));
  });

  it('is exactly the sha256 of the joined lines, so a client can reproduce it byte for byte', () => {
    const manual = crypto
      .createHash('sha256')
      .update(canonicalLines(SERVICE).join('\n'), 'utf8')
      .digest('hex');
    expect(listingContentHash(SERVICE)).toBe(manual);
  });
});

describe('normaliseListing', () => {
  const wireSnake = {
    id: 'MLCL-000007-QR',
    sku: 'MLCS-PLU-000007-2M',
    kind: 'LISTING_KIND_SERVICE',
    category: 'plumbing',
    seller: SELLER,
    title: SERVICE.title,
    content_hash: 'ABCD',
    state: 'LISTING_STATE_ACTIVE',
    created_at: '1764720000',
    updated_at: '1764806400',
  };

  it('reads a gogoproto snake_case body', () => {
    expect(normaliseListing(wireSnake)).toMatchObject({
      id: 'MLCL-000007-QR',
      sku: 'MLCS-PLU-000007-2M',
      kind: 'service',
      category: 'plumbing',
      contentHash: 'abcd',
      state: 'active',
      createdAt: 1764720000,
      updatedAt: 1764806400,
      retiredAt: 0,
    });
  });

  it('reads a camelCase body to the same record', () => {
    const camel = {
      id: wireSnake.id, sku: wireSnake.sku, kind: 'service', category: 'plumbing',
      seller: SELLER, title: SERVICE.title, contentHash: 'ABCD', state: 'active',
      createdAt: 1764720000, updatedAt: 1764806400,
    };
    expect(normaliseListing(camel)).toEqual(normaliseListing(wireSnake));
  });

  it('maps enum numbers as well as enum names', () => {
    expect(normaliseListing({ id: 'X', kind: 2, state: 2 }).kind).toBe('service');
    expect(normaliseListing({ id: 'X', kind: 2, state: 2 }).state).toBe('retired');
    expect(normaliseListing({ id: 'X', kind: 1, state: 1 })).toMatchObject({ kind: 'product', state: 'active' });
  });

  it('leaves an unmapped or unset enum blank rather than guessing "product"', () => {
    // Guessing would make a kind the node never stated a verification failure
    // the seller cannot see the reason for.
    expect(normaliseListing({ id: 'X', kind: 0, state: 0 })).toMatchObject({ kind: '', state: '' });
    expect(normaliseListing({ id: 'X', kind: 'LISTING_KIND_UNSPECIFIED' })).toMatchObject({ kind: '' });
  });
});

describe('verifyListingRecord', () => {
  /** The node's answer for this exact catalog listing. */
  function chainRecordFor(doc, overrides = {}) {
    return normaliseListing({
      id: 'MLCL-000007-QR',
      sku: 'MLCS-PLU-000007-2M',
      kind: doc.kind,
      category: chainCategoryOf(doc),
      seller: doc.sellerAddress,
      title: doc.title,
      content_hash: listingContentHash(doc),
      state: 'LISTING_STATE_ACTIVE',
      created_at: '1764720000',
      ...overrides,
    });
  }

  const listingDoc = { ...SERVICE, sellerAddress: SELLER, quantity: 99 };

  it('accepts a record that describes this listing', () => {
    const verdict = verifyListingRecord(listingDoc, chainRecordFor(listingDoc));
    expect(verdict).toMatchObject({ ok: true, problems: [], state: 'active', hash_matches: true });
    expect(verdict.expected_hash).toBe(listingContentHash(listingDoc));
    expect(verdict.anchored_hash).toBe(verdict.expected_hash);
    // The quantity is excluded from the hash on purpose, so a stock change
    // must not read as a broken identity.
    expect(verifyListingRecord({ ...listingDoc, quantity: 3 }, chainRecordFor(listingDoc)).ok).toBe(true);
  });

  it('refuses a code registered to a different wallet', () => {
    const verdict = verifyListingRecord(listingDoc, chainRecordFor(listingDoc, { seller: OTHER_SELLER }));
    expect(verdict.ok).toBe(false);
    expect(verdict.problems.join(' ')).toContain(OTHER_SELLER);
  });

  it('says so when the record names no seller at all', () => {
    const verdict = verifyListingRecord(listingDoc, chainRecordFor(listingDoc, { seller: '' }));
    expect(verdict.ok).toBe(false);
    expect(verdict.problems.join(' ')).toContain('no seller');
  });

  it('refuses a service code attached to a product listing', () => {
    // The kind letter is baked into the sku (MLCP vs MLCS), so this is the one
    // mismatch a buyer can see for themselves in the printed code.
    const productDoc = { ...PRODUCT, sellerAddress: SELLER, kind: 'product' };
    const verdict = verifyListingRecord(productDoc, chainRecordFor(listingDoc));
    expect(verdict.ok).toBe(false);
    expect(verdict.problems.join(' ')).toMatch(/service.*product/);
  });

  it('refuses a code whose category segment is not this listing\'s', () => {
    const verdict = verifyListingRecord(listingDoc, chainRecordFor(listingDoc, { category: 'cleaning' }));
    expect(verdict.ok).toBe(false);
    expect(verdict.problems.join(' ')).toMatch(/category segment is cleaning.*listing's is plumbing/);
  });

  it('refuses a code minted for different copy', () => {
    const verdict = verifyListingRecord(listingDoc, chainRecordFor(listingDoc, { title: 'Gutter cleaning' }));
    expect(verdict.ok).toBe(false);
    expect(verdict.problems.join(' ')).toMatch(/title/i);
  });

  it('lists every problem at once instead of making the seller fix one round-trip at a time', () => {
    const verdict = verifyListingRecord(listingDoc, chainRecordFor(listingDoc, { seller: OTHER_SELLER, title: 'Other job' }));
    expect(verdict.problems).toHaveLength(2);
  });

  it('tolerates blank fields from a node that does not echo them', () => {
    // The gateway can answer with only id/sku/state; that is still this code.
    const sparse = normaliseListing({ id: 'MLCL-000007-QR', sku: 'MLCS-PLU-000007-2M' });
    const verdict = verifyListingRecord(listingDoc, sparse);
    expect(verdict.ok).toBe(false); // no seller is not proof of *this* seller
    expect(verdict.problems).toHaveLength(1);
    expect(verdict.state).toBe('');
  });

  it('still accepts a retired code — it is this listing\'s code, and the state is reported beside it', () => {
    const verdict = verifyListingRecord(listingDoc, chainRecordFor(listingDoc, { state: 'LISTING_STATE_RETIRED' }));
    expect(verdict.ok).toBe(true);
    expect(verdict.state).toBe('retired');
  });

  it('reports a stale anchor without rejecting it', () => {
    const stale = chainRecordFor(listingDoc, { content_hash: '0'.repeat(64) });
    const verdict = verifyListingRecord(listingDoc, stale);
    expect(verdict.ok).toBe(true);
    expect(verdict.hash_matches).toBe(false);
    expect(verdict.anchored_hash).toBe('0'.repeat(64));
    expect(verdict.expected_hash).toBe(listingContentHash(listingDoc));
  });

  it('never calls an empty anchor a match', () => {
    // A listing registered without a content hash proves identity, nothing more.
    const verdict = verifyListingRecord(listingDoc, chainRecordFor(listingDoc, { content_hash: '' }));
    expect(verdict.hash_matches).toBe(false);
    expect(verdict.anchored_hash).toBe('');
  });
});

describe('readChainListing', () => {
  beforeEach(() => chainClient.get.mockReset());

  const wire = {
    listing: {
      id: 'MLCL-000007-QR',
      sku: 'MLCS-PLU-000007-2M',
      kind: 'LISTING_KIND_SERVICE',
      category: 'plumbing',
      seller: SELLER,
      title: SERVICE.title,
      content_hash: 'aa'.repeat(32),
      state: 'LISTING_STATE_ACTIVE',
    },
  };

  it('asks the node\'s listing query path for exactly the code given', async () => {
    chainClient.get.mockResolvedValue({ data: wire });
    const found = await readChainListing('MLCL-000007-QR');
    expect(chainClient.get).toHaveBeenCalledWith(`${QUERY_BASE}/listing/MLCL-000007-QR`);
    expect(found.state).toBe('found');
    expect(found.listing).toMatchObject({ id: 'MLCL-000007-QR', kind: 'service', state: 'active' });
  });

  it('accepts a bare body with no listing wrapper', async () => {
    chainClient.get.mockResolvedValue({ data: wire.listing });
    expect((await readChainListing('MLCL-000007-QR')).listing.sku).toBe('MLCS-PLU-000007-2M');
  });

  it('trims the code before querying', async () => {
    chainClient.get.mockResolvedValue({ data: wire });
    await readChainListing('  mlcl-000007-qr  ');
    expect(chainClient.get.mock.calls[0][0]).toBe(`${QUERY_BASE}/listing/mlcl-000007-qr`);
  });

  it('calls an absent code not_found rather than unreachable', async () => {
    // The gateway answers a gRPC not-found as HTTP 200 + a status body on this
    // node, so the message is the only signal.
    chainClient.get.mockResolvedValue({ data: { code: 5, message: 'listing not found', details: [] } });
    expect(await readChainListing('MLCL-999999-ZZ')).toMatchObject({ state: 'not_found', code: 'MLCL-999999-ZZ' });
  });

  it('calls an empty answer not_found too', async () => {
    chainClient.get.mockResolvedValue({ data: {} });
    expect((await readChainListing('MLCL-000001-AA')).state).toBe('not_found');
  });

  it('calls any other status body unreachable', async () => {
    // code 12 / "unknown request path" is the gateway rejecting the PATH, which
    // is a bug on our side or a dead node — never evidence about this code.
    chainClient.get.mockResolvedValue({ data: { code: 12, message: 'unknown request path' } });
    const res = await readChainListing('MLCL-000001-AA');
    expect(res.state).toBe('unreachable');
    expect(res.reason).toBe('unknown request path');
  });

  it('reads a thrown 500 carrying "not found" as not_found', async () => {
    chainClient.get.mockRejectedValue({ response: { status: 500, data: { message: 'key not found for code listing/MLCL-000009' } } });
    expect((await readChainListing('MLCL-000009-AA')).state).toBe('not_found');
  });

  it('keeps a node that is simply down distinguishable from a code that does not exist', async () => {
    chainClient.get.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:1317'));
    const res = await readChainListing('MLCL-000001-AA');
    expect(res.state).toBe('unreachable');
    expect(res.reason).toMatch('ECONNREFUSED');
    // The distinction the whole module exists for: 'unreachable' is a reason to
    // defer a write, 'not_found' is a reason to refuse it. Treating a restart as
    // absence would drop verified codes from the catalog.
    expect(res.state).not.toBe('not_found');
  });

  it('refuses to query on an empty code instead of hitting the list path', async () => {
    expect(await readChainListing('')).toMatchObject({ state: 'invalid' });
    expect(chainClient.get).not.toHaveBeenCalled();
  });
});

describe('readListingSeq', () => {
  beforeEach(() => chainClient.get.mockReset());

  it('reads the minted-code counter, which uint64 renders as a string', async () => {
    chainClient.get.mockResolvedValue({ data: { seq: '23' } });
    expect(await readListingSeq()).toEqual({ state: 'found', seq: 23 });
  });

  it('answers 0 for a chain that has minted nothing rather than unreachable', async () => {
    chainClient.get.mockResolvedValue({ data: { seq: '0' } });
    expect(await readListingSeq()).toEqual({ state: 'found', seq: 0 });
  });

  it('reports unreachable when the body has no seq to read', async () => {
    chainClient.get.mockResolvedValue({ data: { code: 12, message: 'unknown request path' } });
    expect((await readListingSeq()).state).toBe('unreachable');
  });

  it('reports unreachable when the node does not answer', async () => {
    chainClient.get.mockRejectedValue(new Error('timeout of 8000ms exceeded'));
    const res = await readListingSeq();
    expect(res.state).toBe('unreachable');
    expect(res.reason).toMatch('timeout');
  });
});
