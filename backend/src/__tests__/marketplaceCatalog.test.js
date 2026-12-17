/**
 * The marketplace catalog's contract, tested at the route.
 *
 * What this pins down, in order of how it would hurt to get wrong:
 *
 *  1. The seller address on a listing comes from the ACCOUNT, never from the
 *     request body — checkout pays escrow to that address, so a body-supplied
 *     one is a payment-routing hole.
 *  2. PATCH only changes what was sent. The create schema has Joi defaults on
 *     five keys; reusing it for updates silently reset description, category,
 *     quantity and status on a price-only edit. The suite asserts the
 *     untouched fields survive.
 *  3. A malformed id is a 400 that names the field, not a 500 — the class of
 *     bug the rest of this session removed from ~140 handlers.
 *  4. Browsing is public and reports an honest empty catalog rather than a
 *     fabricated shelf: zero rows in Mongo is zero listings in the response,
 *     and no rating field is ever emitted, because nothing in the platform
 *     produces one.
 *
 * Models are mocked (no mongod needed); the router, its Joi schemas, the real
 * auth middleware's req.user contract and the shared errorHandler are all the
 * production code paths.
 */
const express = require('express');
const request = require('supertest');

const ADDRESS = 'mall1nma8m9jl3e5mscr0rrn93hq43thw7ve6xfee4f';
const OTHER = 'mall1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqslg7xq';

jest.mock('../models/MarketplaceListing', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  countDocuments: jest.fn(),
  create: jest.fn(),
  // GET /service-taxonomy censuses live listings per job slug. Without this the
  // call throws a TypeError instead of degrading to "no counts", which would
  // make the route's own degrade-don't-fail path untestable.
  aggregate: jest.fn(),
}));

// Catalog browse reads the rating aggregate for a page of listings. Without a
// mock the real model would try to reach a database that this suite does not
// run, which would turn every browse test into a slow buffering timeout.
jest.mock('../models/MarketplaceReview', () => ({
  aggregate: jest.fn(),
}));

/**
 * The three reads the catalog joins for shop and seller identity, backed by a
 * fixture the tests fill rather than by jest.fn()s.
 *
 * Plain functions for the same reason decryptUserPii below is one:
 * `jest.resetAllMocks()` strips implementations, and the route's
 * degrade-don't-fail read path would then swallow the whole join into "no
 * shop data" — which is correct production behaviour but makes a test of the
 * join impossible to write. `mockJoin` is mutable, per-test, and the same
 * documents a real Mongo would return.
 */
const mockJoin = { stores: [], accounts: [], settings: [], fail: [] };

/**
 * One chain helper for the three joins, with a `fail` switch.
 *
 * The failure is a fixture rather than a reassigned mock method: overwriting
 * `MarketplaceStore.find` inside a test would leak into every later test in
 * the file, because these are plain functions that `resetAllMocks()` does not
 * restore. `mockJoin.fail` is cleared by the outer beforeEach with everything
 * else.
 */
function mockChain(value) {
  const node = {
    sort: jest.fn(() => node),
    skip: jest.fn(() => node),
    limit: jest.fn(() => node),
    lean: jest.fn().mockResolvedValue(value),
    then: (onF, onR) => Promise.resolve(value).then(onF, onR),
  };
  return node;
}

/** More than one join can be down at once, so `fail` is a list. */
function mockFailing(what) {
  if (!mockJoin.fail.includes(what)) return null;
  const node = {
    sort: () => node, skip: () => node, limit: () => node,
    lean: () => Promise.reject(new Error('connection reset by peer')),
    then: (onF, onR) => Promise.reject(new Error('connection reset by peer')).then(onF, onR),
  };
  return node;
}

// Mongo id clauses come in both shapes the catalog reads use: `$in` for a
// batch of sellers, a bare scalar for one. This turns either into a predicate
// over the document's own value.
function mockIdClause(raw) {
  if (raw === undefined) return () => true;
  const set = (Array.isArray(raw.$in) ? raw.$in : [raw]).map(String);
  return (value) => set.includes(String(value));
}

jest.mock('../models/MarketplaceStore', () => ({
  find: (filter) => mockFailing('shop') ?? mockChain(
    mockJoin.stores.filter((s) => mockIdClause(filter?.sellerUserId)(s.sellerUserId))
  ),
  findOne: (filter) => {
    const found = filter?.sellerUserId !== undefined
      ? mockJoin.stores.find((s) => String(s.sellerUserId) === String(filter.sellerUserId))
      : mockJoin.stores.find((s) => s.sellerAddress === filter?.sellerAddress);
    return mockChain(found ?? null);
  },
  // Stands in for the upsert so a shop saved by one request can be read back
  // by the next one in the same test — that round-trip is the point.
  findOneAndUpdate: (filter, update) => {
    const existing = mockJoin.stores.find((s) => String(s.sellerUserId) === String(filter.sellerUserId));
    if (existing) Object.assign(existing, update.$set);
    else mockJoin.stores.push({ sellerUserId: filter.sellerUserId, ...update.$set });
    return mockChain(existing ?? mockJoin.stores[mockJoin.stores.length - 1]);
  },
}));

jest.mock('../models/UserSettings', () => ({
  find: (filter) => mockFailing('visibility') ?? mockChain(
    mockJoin.settings.filter((s) => mockIdClause(filter?.userId)(s.userId))
  ),
}));

// The routes read the linked wallet off the (encrypted-at-rest) user document
// through decryptUserPii, exactly like withdrawalAml.js does.
// A plain function rather than jest.fn(): each describe's beforeEach calls
// jest.resetAllMocks(), which strips implementations off mock fns — and a
// decryptUserPii that returns undefined reads as "this account has no linked
// wallet", so every POST came back 403.
jest.mock('../models/user', () => ({
  decryptUserPii: (u) => u || {},
  find: (filter) => mockFailing('account') ?? mockChain(
    mockJoin.accounts.filter((a) => mockIdClause(filter?._id)(a._id))
  ),
}));

jest.mock('../middleware/rateLimiter', () => ({
  limiters: {
    lenient: (_req, _res, next) => next(),
    standard: (_req, _res, next) => next(),
  },
}));

// Only the HTTP boundary to the node is stubbed. `services/marketplaceListingChain.js`
// — the read-back, the casing tolerance, the identity check — runs for real,
// because "the route refused a code the node does not confirm" is the property
// under test, and stubbing the verifier along with the transport would assert
// nothing about it. The gateway's shapes here are the ones the escrow routes
// documented on the live node: a gRPC status body at HTTP 200.
jest.mock('../utils/chainClient', () => ({ get: jest.fn() }));
const chainClient = require('../utils/chainClient');

// The suite tests the catalog's own authorization rules (owner vs everyone
// else vs superadmin), so the JWT layer is stubbed the way settings.test.js
// and contracts.test.js stub it: whoever this returns is req.user.
const mockState = { user: null };
jest.mock('../middleware/auth', () =>
  jest.fn((req, _res, next) => {
    req.user = mockState.user;
    next();
  })
);

// Only the JWT layer is stubbed — requireAdmin's role check reads the req.user
// the mock above just set. `middleware/categoryAccess` is NOT mocked: it is
// pure req.user inspection with no I/O, so the /manage and moderation tests
// exercise the real category gatekeeper, which is the thing that decides
// whether a mining admin can read the marketplace queue.
jest.mock('../middleware/adminAuth', () => ({
  requireAdmin: (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'auth required' });
    if (req.user.role !== 'admin' && req.user.role !== 'superadmin') {
      return res.status(403).json({ error: 'admin access required' });
    }
    return next();
  },
  requireSuperAdmin: (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'auth required' });
    if (req.user.role !== 'superadmin') return res.status(403).json({ error: 'superadmin access required' });
    return next();
  },
}));

const MarketplaceListing = require('../models/MarketplaceListing');
const MarketplaceReview = require('../models/MarketplaceReview');
const { errorHandler } = require('../utils/errorHandler');

// The catalog's join is fixture-backed, so nothing may leak a shop or an
// account from one test into the next. An outer beforeEach runs before the
// per-describe ones, which is what makes this the last word on state.
beforeEach(() => {
  mockJoin.stores = [];
  mockJoin.accounts = [];
  mockJoin.settings = [];
  mockJoin.fail = [];
});

function castError(path) {
  const err = new Error(`Cast to ObjectId failed for value "abc123" (type string) at path "${path}" for model "MarketplaceListing"`);
  err.name = 'CastError';
  err.path = path;
  err.stringValue = 'abc123';
  return err;
}

// Mongoose query chain: find().sort().skip().limit().lean(), findOne().lean(),
// each awaitable at every step.
function chain(value) {
  const node = {
    sort: jest.fn(() => node),
    skip: jest.fn(() => node),
    limit: jest.fn(() => node),
    lean: jest.fn().mockResolvedValue(value),
    then: (onF, onR) => Promise.resolve(value).then(onF, onR),
  };
  return node;
}

const SAVED = {
  _id: '6520f0000000000000000001',
  sellerUserId: 'user-1',
  sellerName: 'Safari Beans Co.',
  sellerAddress: ADDRESS,
  title: 'Nairobi Roast Coffee — 500g',
  description: 'Single origin, whole bean.',
  category: 'food',
  price: 32.5,
  quantity: 12,
  image: '☕',
  status: 'active',
  createdAt: new Date('2026-10-02T08:00:00.000Z'),
  updatedAt: new Date('2026-10-02T08:00:00.000Z'),
};

function listingWith(overrides) {
  return { ...SAVED, ...overrides };
}

// req.user as requireAuth leaves it: the hydrated user document, PII fields
// still ciphertext (decryptUserPii above returns them as-is for the fixture).
function buildApp({ user = { _id: 'user-1', username: 'safaribeans', name: 'Safari Beans Co.', walletAddress: ADDRESS, role: 'user' } } = {}) {
  mockState.user = user;
  // Re-installed on every build because each describe's beforeEach calls
  // jest.resetAllMocks(), which also wipes this module-level mock's
  // implementation — leaving it reset means `auth` silently never calls
  // next() and every authenticated request hangs until Jest's 5s timeout.
  require('../middleware/auth').mockImplementation((req, _res, next) => {
    req.user = mockState.user;
    next();
  });
  const app = express();
  app.use(express.json());
  app.use('/api/marketplace/catalog', require('../routes/marketplaceCatalog'));
  // errorHandler is a factory (index.js mounts `app.use(errorHandler())`);
  // mounting the factory itself registers a 0-arity normal middleware, which
  // Express then SKIPS for errored requests — every 4xx/5xx fell through to
  // finalhandler and came back as bare HTML with no code field.
  app.use(errorHandler());
  return app;
}

describe('GET /api/marketplace/catalog', () => {
  beforeEach(() => jest.resetAllMocks());

  it('maps Mongo rows to the storefront shape and reports the currency the price is in', async () => {
    MarketplaceListing.find.mockReturnValue(chain([SAVED]));
    MarketplaceListing.countDocuments.mockResolvedValue(1);

    const res = await request(buildApp()).get('/api/marketplace/catalog');

    expect(res.status).toBe(200);
    expect(res.body.listings).toHaveLength(1);
    expect(res.body.listings[0]).toMatchObject({
      id: SAVED._id,
      name: SAVED.title,
      seller: SAVED.sellerName,
      sellerAddress: ADDRESS,
      price: 32.5,
      quantity: 12,
      img: '☕',
      cat: 'food',
      status: 'active',
    });
    expect(res.body.currency).toEqual({ denom: 'stake', display: 'MALL', decimals: 6 });
    expect(res.body.pagination).toMatchObject({ page: 1, limit: 24, total: 1, pages: 1 });
  });

  it('omits rating when no review data exists to compute one from', async () => {
    MarketplaceListing.find.mockReturnValue(chain([SAVED]));
    MarketplaceListing.countDocuments.mockResolvedValue(1);
    MarketplaceReview.aggregate.mockResolvedValue([]);

    const res = await request(buildApp()).get('/api/marketplace/catalog');

    expect(res.body.listings[0]).not.toHaveProperty('rating');
  });

  it('emits the real rating aggregate when buyers have reviewed the listing', async () => {
    MarketplaceListing.find.mockReturnValue(chain([SAVED]));
    MarketplaceListing.countDocuments.mockResolvedValue(1);
    MarketplaceReview.aggregate.mockResolvedValue([{ _id: SAVED._id, total: 9, count: 2 }]);

    const res = await request(buildApp()).get('/api/marketplace/catalog');

    expect(res.body.listings[0].rating).toBe(4.5);
    expect(res.body.listings[0].reviewCount).toBe(2);
  });

  it('answers an empty catalog with an empty list, not seeded products', async () => {
    MarketplaceListing.find.mockReturnValue(chain([]));
    MarketplaceListing.countDocuments.mockResolvedValue(0);

    const res = await request(buildApp()).get('/api/marketplace/catalog');

    expect(res.body.listings).toEqual([]);
    expect(res.body.pagination.total).toBe(0);
    expect(MarketplaceListing.find).toHaveBeenCalledWith({ status: 'active' });
  });

  it('filters by a known category and ignores an invented one', async () => {
    MarketplaceListing.find.mockReturnValue(chain([]));
    MarketplaceListing.countDocuments.mockResolvedValue(0);
    const app = buildApp();

    await request(app).get('/api/marketplace/catalog?category=tech');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0]).toEqual({ status: 'active', category: 'tech' });

    await request(app).get('/api/marketplace/catalog?category=weapons');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0]).toEqual({ status: 'active' });
  });

  it('escapes regex metacharacters in a search term', async () => {
    MarketplaceListing.find.mockReturnValue(chain([]));
    MarketplaceListing.countDocuments.mockResolvedValue(0);

    await request(buildApp()).get('/api/marketplace/catalog?q=.*%2B?');

    const filter = MarketplaceListing.find.mock.calls.at(-1)[0];
    // %2B, not a bare "+": a query string decodes "+" to a space, which is
    // what the first version of this assertion mistook for broken escaping.
    expect(filter.$or[0].title.$regex).toBe('\\.\\*\\+\\?');
    expect(filter.$or[0].title.$options).toBe('i');
  });

  it('accepts an exact seller address for browse-by-shop and nothing regex-shaped', async () => {
    MarketplaceListing.find.mockReturnValue(chain([]));
    MarketplaceListing.countDocuments.mockResolvedValue(0);
    const app = buildApp();

    await request(app).get(`/api/marketplace/catalog?seller=${ADDRESS}`);
    expect(MarketplaceListing.find.mock.calls.at(-1)[0].sellerAddress).toBe(ADDRESS);

    await request(app).get('/api/marketplace/catalog?seller=mall1.*');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0].sellerAddress).toBeUndefined();
  });

  it('caps page size so one browse cannot pull the whole collection', async () => {
    MarketplaceListing.find.mockReturnValue(chain([]));
    MarketplaceListing.countDocuments.mockResolvedValue(0);

    await request(buildApp()).get('/api/marketplace/catalog?limit=5000&page=abc');

    const chainNode = MarketplaceListing.find.mock.results[0].value;
    expect(chainNode.skip.mock.calls.at(-1)[0]).toBe(0);   // page=abc → 1
    expect(chainNode.limit.mock.calls.at(-1)[0]).toBe(50); // capped, not 5000
  });
});

describe('GET /api/marketplace/catalog/:id', () => {
  beforeEach(() => jest.resetAllMocks());

  it('404s a listing that does not exist', async () => {
    MarketplaceListing.findOne.mockReturnValue(chain(null));
    const res = await request(buildApp()).get(`/api/marketplace/catalog/${SAVED._id}`);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('hides a removed listing from public browse', async () => {
    MarketplaceListing.findOne.mockReturnValue(chain(null));
    const res = await request(buildApp()).get(`/api/marketplace/catalog/${SAVED._id}`);
    expect(MarketplaceListing.findOne.mock.calls.at(-1)[0]).toEqual({ _id: SAVED._id, status: 'active' });
    expect(res.status).toBe(404);
  });

  it('answers a malformed id with 400 INVALID_RESOURCE_ID, not 500', async () => {
    const app = buildApp();
    // findOne(...).lean() must reject, the way mongoose's own chain does.
    MarketplaceListing.findOne.mockImplementation(() => {
      const node = chain(null);
      node.lean = jest.fn(() => Promise.reject(castError('_id')));
      return node;
    });

    const res = await request(app).get('/api/marketplace/catalog/abc123');

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_RESOURCE_ID');
    // Names the field; never echoes what the client sent.
    expect(res.body.error.message).toMatch(/_id/);
    expect(res.body.error.message).not.toMatch('abc123');
  });

  it('serves "mine" to the seller route instead of reading it as an id', async () => {
    MarketplaceListing.find.mockReturnValue(chain([SAVED]));
    const res = await request(buildApp()).get('/api/marketplace/catalog/mine');
    expect(res.status).toBe(200);
    expect(MarketplaceListing.find).toHaveBeenCalledWith({ sellerUserId: 'user-1' });
  });
});

describe('GET /api/marketplace/catalog/manage', () => {
  beforeEach(() => jest.resetAllMocks());

  const MARKET_ADMIN = { _id: 'mod-1', name: 'Marketplace Ops', walletAddress: OTHER, role: 'admin', adminCategory: 'marketplace' };
  const MINING_ADMIN = { _id: 'mod-2', name: 'Mines Ops', walletAddress: OTHER, role: 'admin', adminCategory: 'mining' };

  it('gives a marketplace admin every status, including the ones browse cannot see', async () => {
    MarketplaceListing.find.mockReturnValue(chain([SAVED, listingWith({ _id: '6520f0000000000000000002', status: 'removed' })]));
    // Counted per status, so a stub that ignores its argument cannot tell a
    // page's rows from the catalog's census.
    MarketplaceListing.countDocuments.mockImplementation(async (f) => ({ active: 7, paused: 2, removed: 1 }[f.status] ?? 10));

    const res = await request(buildApp({ user: MARKET_ADMIN })).get('/api/marketplace/catalog/manage');

    expect(res.status).toBe(200);
    // No status clause: unlike `GET /`, this is not an active-only view.
    expect(MarketplaceListing.find.mock.calls.at(-1)[0]).toEqual({});
    expect(res.body.listings.map((l) => l.status)).toEqual(['active', 'removed']);
    expect(res.body.statuses).toEqual(['active', 'paused', 'removed']);
    expect(res.body.counts).toEqual({ active: 7, paused: 2, removed: 1 });
    expect(res.body.pagination.total).toBe(10);
  });

  it('attaches the seller account id, which the storefront shape deliberately omits', async () => {
    MarketplaceListing.find.mockReturnValue(chain([SAVED]));
    MarketplaceListing.countDocuments.mockResolvedValue(1);

    const res = await request(buildApp({ user: MARKET_ADMIN })).get('/api/marketplace/catalog/manage');

    expect(res.body.listings[0].sellerUserId).toBe('user-1');
  });

  it('filters by a known status and falls back to active for an invented one', async () => {
    MarketplaceListing.find.mockReturnValue(chain([]));
    MarketplaceListing.countDocuments.mockResolvedValue(0);
    const app = buildApp({ user: MARKET_ADMIN });

    await request(app).get('/api/marketplace/catalog/manage?status=paused');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0]).toEqual({ status: 'paused' });

    await request(app).get('/api/marketplace/catalog/manage?status=deleted');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0]).toEqual({ status: 'active' });

    await request(app).get('/api/marketplace/catalog/manage?category=tech&status=all');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0]).toEqual({ category: 'tech' });
  });

  it('answers /manage itself, never reading the word as a listing id', async () => {
    MarketplaceListing.find.mockReturnValue(chain([]));
    MarketplaceListing.countDocuments.mockResolvedValue(0);

    const res = await request(buildApp({ user: MARKET_ADMIN })).get('/api/marketplace/catalog/manage');

    expect(res.status).toBe(200);
    expect(MarketplaceListing.findOne).not.toHaveBeenCalled();
  });

  it('refuses a regular user and an admin from another category', async () => {
    MarketplaceListing.find.mockReturnValue(chain([SAVED]));
    const app = buildApp();

    const asUser = await request(app).get('/api/marketplace/catalog/manage');
    expect(asUser.status).toBe(403);

    mockState.user = MINING_ADMIN;
    const asSibling = await request(app).get('/api/marketplace/catalog/manage');
    expect(asSibling.status).toBe(403);
    // requireCategory's deliberate vagueness: it never names the category.
    expect(asSibling.body.error).toBe('category access denied');
    expect(MarketplaceListing.find).not.toHaveBeenCalled();
  });
});

describe('POST /api/marketplace/catalog', () => {
  beforeEach(() => jest.resetAllMocks());

  it('takes the payout address from the account, not the body', async () => {
    MarketplaceListing.create.mockImplementation(async (doc) => ({ ...SAVED, ...doc, toObject: () => ({ ...SAVED, ...doc }) }));

    const res = await request(buildApp())
      .post('/api/marketplace/catalog')
      .send({
        title: 'Maasai Beaded Bracelet',
        category: 'fashion',
        price: 14,
        quantity: 3,
      });

    expect(res.status).toBe(201);
    const created = MarketplaceListing.create.mock.calls.at(-1)[0];
    expect(created.sellerAddress).toBe(ADDRESS);
    expect(created.sellerUserId).toBe('user-1');
    expect(created.sellerName).toBe('safaribeans');
  });

  it('rejects a body-supplied sellerAddress outright — escrow pays to whatever this says', async () => {
    const res = await request(buildApp())
      .post('/api/marketplace/catalog')
      .send({ title: 'Maasai Beaded Bracelet', price: 14, sellerAddress: OTHER });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/sellerAddress/i);
    expect(MarketplaceListing.create).not.toHaveBeenCalled();
  });

  it('refuses a seller with no linked wallet, because escrow would have nowhere to go', async () => {
    const res = await request(buildApp({ user: { _id: 'user-1', name: 'Nobody' } }))
      .post('/api/marketplace/catalog')
      .send({ title: 'Anything at all', price: 1 });

    expect(res.status).toBe(403);
    expect(res.body.error.message).toMatch(/wallet/i);
    expect(MarketplaceListing.create).not.toHaveBeenCalled();
  });

  it('rejects a price that cannot be paid (zero, negative, non-numeric)', async () => {
    const app = buildApp();
    for (const price of [0, -5, 'thirty-two']) {
      const res = await request(app).post('/api/marketplace/catalog').send({ title: 'Test listing', price });
      expect(res.status).toBe(400);
    }
    expect(MarketplaceListing.create).not.toHaveBeenCalled();
  });

  it('accepts an exact six-decimal MALL price and rejects finer precision', async () => {
    MarketplaceListing.create.mockImplementation(async (doc) => ({ ...SAVED, ...doc, toObject: () => ({ ...SAVED, ...doc }) }));
    const app = buildApp();

    const accepted = await request(app)
      .post('/api/marketplace/catalog')
      .send({ title: 'Precise listing', price: 1.234567 });
    expect(accepted.status).toBe(201);
    expect(MarketplaceListing.create.mock.calls.at(-1)[0].price).toBe(1.234567);

    const rejected = await request(app)
      .post('/api/marketplace/catalog')
      .send({ title: 'Too precise', price: 1.2345678 });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.message).toMatch(/price.*6 decimal|6 decimal.*places/i);
    expect(MarketplaceListing.create).toHaveBeenCalledTimes(1);
  });

  it('rejects a title shorter than 3 characters and an unknown category', async () => {
    const app = buildApp();
    expect((await request(app).post('/api/marketplace/catalog').send({ title: 'ab', price: 1 })).status).toBe(400);
    expect((await request(app).post('/api/marketplace/catalog').send({ title: 'Good title', price: 1, category: 'firearms' })).status).toBe(400);
    expect(MarketplaceListing.create).not.toHaveBeenCalled();
  });

  it('defaults quantity, image and status instead of failing a valid listing', async () => {
    MarketplaceListing.create.mockImplementation(async (doc) => ({ ...SAVED, ...doc, toObject: () => ({ ...SAVED, ...doc }) }));

    const res = await request(buildApp())
      .post('/api/marketplace/catalog')
      .send({ title: 'Plain listing', price: 2.5 });

    expect(res.status).toBe(201);
    expect(MarketplaceListing.create.mock.calls.at(-1)[0]).toMatchObject({ quantity: 1, status: 'active', image: '📦' });
  });
});

describe('PATCH /api/marketplace/catalog/:id', () => {
  beforeEach(() => jest.resetAllMocks());

  function savedDoc(overrides = {}) {
    const doc = listingWith(overrides);
    doc.save = jest.fn().mockResolvedValue(doc);
    doc.toObject = () => doc;
    return doc;
  }

  it('changes only the fields it was sent', async () => {
    const doc = savedDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(buildApp())
      .patch(`/api/marketplace/catalog/${SAVED._id}`)
      .send({ price: 29.99 });

    expect(res.status).toBe(200);
    expect(doc.price).toBe(29.99);
    // The regression this route was written around: applying the create schema's
    // Joi defaults here would have blanked/overwritten all four.
    expect(doc.description).toBe(SAVED.description);
    expect(doc.category).toBe('food');
    expect(doc.quantity).toBe(12);
    expect(doc.status).toBe('active');
    expect(doc.image).toBe('☕');
    expect(doc.title).toBe(SAVED.title);
  });

  it('rejects a price edit finer than six decimals without saving it', async () => {
    const doc = savedDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(buildApp())
      .patch(`/api/marketplace/catalog/${SAVED._id}`)
      .send({ price: 1.2345678 });

    expect(res.status).toBe(400);
    expect(doc.price).toBe(SAVED.price);
    expect(doc.save).not.toHaveBeenCalled();
  });

  it('pauses a listing without touching anything else', async () => {
    const doc = savedDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);

    await request(buildApp())
      .patch(`/api/marketplace/catalog/${SAVED._id}`)
      .send({ status: 'paused' });

    expect(doc.status).toBe('paused');
    expect(doc.price).toBe(32.5);
  });

  it('lets the owner edit and refuses anyone else', async () => {
    const doc = savedDoc({ sellerUserId: 'someone-else' });
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(buildApp())
      .patch(`/api/marketplace/catalog/${SAVED._id}`)
      .send({ price: 1 });

    expect(res.status).toBe(403);
    expect(doc.save).not.toHaveBeenCalled();
  });

  it('lets a superadmin moderate someone else\'s listing', async () => {
    const doc = savedDoc({ sellerUserId: 'someone-else' });
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(
      buildApp({ user: { _id: 'root', name: 'Ops', walletAddress: OTHER, role: 'superadmin' } })
    )
      .patch(`/api/marketplace/catalog/${SAVED._id}`)
      .send({ status: 'paused' });

    expect(res.status).toBe(200);
    expect(doc.save).toHaveBeenCalled();
  });

  it('lets a marketplace category admin pause someone else\'s listing', async () => {
    const doc = savedDoc({ sellerUserId: 'someone-else' });
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(
      buildApp({ user: { _id: 'mod-1', name: 'Marketplace Ops', role: 'admin', adminCategory: 'marketplace' } })
    )
      .patch(`/api/marketplace/catalog/${SAVED._id}`)
      .send({ status: 'paused' });

    expect(res.status).toBe(200);
    expect(doc.status).toBe('paused');
  });

  it('refuses an admin whose category is not marketplace', async () => {
    const doc = savedDoc({ sellerUserId: 'someone-else' });
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(
      buildApp({ user: { _id: 'mod-2', name: 'Mines Ops', role: 'admin', adminCategory: 'mining' } })
    )
      .patch(`/api/marketplace/catalog/${SAVED._id}`)
      .send({ status: 'paused' });

    expect(res.status).toBe(403);
    expect(doc.save).not.toHaveBeenCalled();
  });

  it('rejects an empty patch and an invalid value instead of writing them', async () => {
    const doc = savedDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);
    const app = buildApp();

    expect((await request(app).patch(`/api/marketplace/catalog/${SAVED._id}`).send({})).status).toBe(400);
    expect((await request(app).patch(`/api/marketplace/catalog/${SAVED._id}`).send({ price: -1 })).status).toBe(400);
    expect((await request(app).patch(`/api/marketplace/catalog/${SAVED._id}`).send({ sellerAddress: OTHER })).status).toBe(400);
    expect(doc.save).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/marketplace/catalog/:id', () => {
  beforeEach(() => jest.resetAllMocks());

  it('soft-removes the seller\'s own listing', async () => {
    const doc = savedForDelete();
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(buildApp()).delete(`/api/marketplace/catalog/${SAVED._id}`);

    expect(res.status).toBe(200);
    expect(doc.status).toBe('removed');
    expect(doc.save).toHaveBeenCalled();
    expect(res.body.id).toBe(SAVED._id);
  });

  it('lets a marketplace category admin remove anyone\'s listing', async () => {
    const doc = savedForDelete({ sellerUserId: 'someone-else' });
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(
      buildApp({ user: { _id: 'mod-1', name: 'Marketplace Ops', role: 'admin', adminCategory: 'marketplace' } })
    ).delete(`/api/marketplace/catalog/${SAVED._id}`);

    expect(res.status).toBe(200);
    expect(doc.status).toBe('removed');
  });

  it('refuses to remove another seller\'s listing', async () => {
    const doc = savedForDelete({ sellerUserId: 'someone-else' });
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(buildApp()).delete(`/api/marketplace/catalog/${SAVED._id}`);

    expect(res.status).toBe(403);
    expect(doc.save).not.toHaveBeenCalled();
  });
});

function savedForDelete(overrides = {}) {
  const doc = listingWith(overrides);
  doc.save = jest.fn().mockResolvedValue(doc);
  doc.toObject = () => doc;
  return doc;
}

// ============================================================================
// The product record: photographs, spec sheet, and the two documents the
// storefront's "who is selling this" line is built from.
// ============================================================================

const SELLER_HEX = '6acee6c8bea872b4c209d4e6';
const FOREIGN_HEX = 'ffffffffffffffffffffffff';
// upload.js names every file `${userId}-${Date.now()}-${original}`, so this is
// the shape a real path has — and the id half is what ownership is read from.
const ownMedia = (name) => `/uploads/products/${SELLER_HEX}-1730000000000-${name}`;
const foreignMedia = (name) => `/uploads/products/${FOREIGN_HEX}-1730000000000-${name}`;

function richListing(overrides = {}) {
  return listingWith({
    sellerUserId: SELLER_HEX,
    sellerName: '',
    media: [ownMedia('front.jpg'), ownMedia('back.jpg')],
    sku: 'KB-500-01',
    brand: 'Kilimanjaro Roasters',
    condition: 'new',
    tags: ['coffee', 'single-origin'],
    attributes: [{ name: 'Weight', value: '500 g' }, { name: 'Roast', value: 'Medium' }],
    ...overrides,
  });
}

describe('GET /api/marketplace/catalog — the full product record', () => {
  beforeEach(() => jest.resetAllMocks());

  it('surfaces every stored field, and leaves the ones the seller did not fill in empty', async () => {
    const rich = richListing();
    MarketplaceListing.find.mockReturnValue(chain([rich, SAVED]));
    MarketplaceListing.countDocuments.mockResolvedValue(2);

    const res = await request(buildApp()).get('/api/marketplace/catalog');

    expect(res.status).toBe(200);
    const [photographed, legacy] = res.body.listings;
    expect(photographed).toMatchObject({
      media: rich.media,
      primaryImage: rich.media[0],
      sku: 'KB-500-01',
      brand: 'Kilimanjaro Roasters',
      condition: 'new',
      tags: ['coffee', 'single-origin'],
      attributes: rich.attributes,
    });
    // The row that predates photographs and the spec sheet reads as absent,
    // not as a guessed condition or an invented maker: the detail view has to
    // be able to promise "this is what the seller stored".
    expect(legacy).toMatchObject({
      media: [], primaryImage: null, sku: '', brand: '', condition: '', tags: [], attributes: [],
    });
    // …and the glyph is still there, because that is what the row does hold.
    expect(legacy.img).toBe('☕');
  });

  it('never echoes a stored asset path back as a URL the client must trust', async () => {
    MarketplaceListing.find.mockReturnValue(chain([richListing()]));
    MarketplaceListing.countDocuments.mockResolvedValue(1);

    const res = await request(buildApp()).get('/api/marketplace/catalog');

    // Raw /uploads/… paths, exactly as stored: resolving them onto the API
    // origin is the client's job (services/assets.ts), and doing it twice
    // would break the dev proxy path.
    expect(res.body.listings[0].media[0]).toMatch(/^\/uploads\/products\//);
  });

  it('joins the shop and prefers its live name over the name snapshotted on the listing', async () => {
    MarketplaceListing.find.mockReturnValue(chain([SAVED]));
    MarketplaceListing.countDocuments.mockResolvedValue(1);
    mockJoin.stores.push({
      sellerUserId: 'user-1',
      sellerAddress: ADDRESS,
      shopName: 'Safari Beans, revived',
      tagline: 'Roasted every Thursday',
      description: 'A long shop description that browse rows must not carry.',
      logoUrl: '/uploads/store/user-1-1730000000000-logo.png',
      location: 'Nairobi',
    });

    const res = await request(buildApp()).get('/api/marketplace/catalog');
    const row = res.body.listings[0];

    expect(row.seller).toBe('Safari Beans, revived');
    expect(row.shop).toEqual({
      shopName: 'Safari Beans, revived',
      tagline: 'Roasted every Thursday',
      location: 'Nairobi',
      logoUrl: '/uploads/store/user-1-1730000000000-logo.png',
    });
    // The 2000-character shop prose belongs to the shop page, not to each of
    // 24 browse rows.
    expect(row.shop).not.toHaveProperty('description');
  });

  it('attaches the seller account identity, with username winning over name', async () => {
    MarketplaceListing.find.mockReturnValue(chain([richListing({ sellerName: '' })]));
    MarketplaceListing.countDocuments.mockResolvedValue(1);
    mockJoin.accounts.push({
      _id: SELLER_HEX, username: 'safaribeans', name: 'Ada Okoth',
      avatarUrl: '/uploads/avatars/6acee6c8bea872b4c209d4e6-1-pic.jpg',
    });

    const res = await request(buildApp()).get('/api/marketplace/catalog');
    const row = res.body.listings[0];

    expect(row.sellerProfile).toEqual({
      displayName: 'safaribeans',
      avatarUrl: '/uploads/avatars/6acee6c8bea872b4c209d4e6-1-pic.jpg',
    });
    // No shop document and no snapshot name, so the account is the only name
    // there is — and it is the same name routes/identity.js would reveal.
    expect(row.seller).toBe('safaribeans');
  });

  it('suppresses the account identity for a seller who hid their profile, without hiding the shop', async () => {
    MarketplaceListing.find.mockReturnValue(chain([richListing({ sellerName: 'Roastery' })]));
    MarketplaceListing.countDocuments.mockResolvedValue(1);
    mockJoin.accounts.push({ _id: SELLER_HEX, username: 'hidden', name: 'Ada Okoth', avatarUrl: null });
    mockJoin.settings.push({ userId: SELLER_HEX, privacy: { profileVisibility: 'private' } });

    const res = await request(buildApp()).get('/api/marketplace/catalog');
    const row = res.body.listings[0];

    expect(row.sellerProfile).toBeNull();
    // The listing's own fields are unaffected: a private profile is a choice
    // about address lookup, not a way to unpublish your products.
    expect(row.seller).toBe('Roastery');
    expect(row.sellerAddress).toBe(ADDRESS);
  });

  it('still serves the listings when the shop and account reads fail', async () => {
    MarketplaceListing.find.mockReturnValue(chain([SAVED]));
    MarketplaceListing.countDocuments.mockResolvedValue(1);
    mockJoin.stores.push({ sellerUserId: 'user-1', sellerAddress: ADDRESS, shopName: 'Would Have Been Shown' });
    mockJoin.accounts.push({ _id: 'user-1', username: 'ada', name: 'Ada', avatarUrl: null });
    // Both join reads throw, the way a dropped connection does.
    mockJoin.fail = ['shop', 'account'];

    const res = await request(buildApp()).get('/api/marketplace/catalog');

    expect(res.status).toBe(200);
    expect(res.body.listings[0].seller).toBe('Safari Beans Co.');
    expect(res.body.listings[0].shop).toBeNull();
    expect(res.body.listings[0].sellerProfile).toBeNull();
  });

  it('fails the account identity closed when the privacy settings cannot be read', async () => {
    MarketplaceListing.find.mockReturnValue(chain([richListing({ sellerName: 'Roastery' })]));
    MarketplaceListing.countDocuments.mockResolvedValue(1);
    mockJoin.accounts.push({ _id: SELLER_HEX, username: 'secretname', name: 'Ada Okoth', avatarUrl: null });
    // An unreadable settings collection is not "everybody is public": hiding
    // nobody would name sellers who chose not to be named, and all that
    // listing has to lose is the account half of the line.
    mockJoin.fail = ['visibility'];

    const res = await request(buildApp()).get('/api/marketplace/catalog');

    expect(res.status).toBe(200);
    expect(res.body.listings[0].sellerProfile).toBeNull();
    expect(res.body.listings[0].seller).toBe('Roastery');
  });
});

describe('POST /api/marketplace/catalog — photographs and spec sheet', () => {
  beforeEach(() => jest.resetAllMocks());

  function stubCreate() {
    MarketplaceListing.create.mockImplementation(async (doc) => ({
      ...SAVED, ...doc, toObject: () => ({ ...SAVED, ...doc }),
    }));
  }

  it('stores and returns the media order the seller chose', async () => {
    stubCreate();
    const media = [ownMedia('front.jpg'), ownMedia('side.jpg')];

    const res = await request(buildApp({ user: { _id: SELLER_HEX, name: 'Ada', walletAddress: ADDRESS } }))
      .post('/api/marketplace/catalog')
      .send({ title: 'Single origin lot 12', price: 32.5, media });

    expect(res.status).toBe(201);
    expect(MarketplaceListing.create.mock.calls.at(-1)[0].media).toEqual(media);
    expect(res.body.listing.primaryImage).toBe(media[0]);
    expect(res.body.listing.media).toEqual(media);
  });

  it('refuses to publish a photograph another account uploaded', async () => {
    const res = await request(buildApp({ user: { _id: SELLER_HEX, name: 'Ada', walletAddress: ADDRESS } }))
      .post('/api/marketplace/catalog')
      .send({ title: 'Borrowed shelf', price: 5, media: [foreignMedia('their.jpg')] });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/uploaded/i);
    expect(MarketplaceListing.create).not.toHaveBeenCalled();
  });

  it('refuses a remote image URL and a traversal path, because only our own tree is served', async () => {
    const app = buildApp({ user: { _id: SELLER_HEX, name: 'Ada', walletAddress: ADDRESS } });
    for (const media of [['https://cdn.test.me/a.jpg'], ['/uploads/products/../../documents/id.png'], ['/uploads/avatars/x.jpg']]) {
      const res = await request(app).post('/api/marketplace/catalog').send({ title: 'Off our tree', price: 5, media });
      expect(res.status).toBe(400);
    }
    expect(MarketplaceListing.create).not.toHaveBeenCalled();
  });

  it('refuses a gallery larger than one upload request can produce', async () => {
    const media = Array.from({ length: 11 }, (_unused, i) => ownMedia(`p${i}.jpg`));
    const res = await request(buildApp({ user: { _id: SELLER_HEX, name: 'Ada', walletAddress: ADDRESS } }))
      .post('/api/marketplace/catalog')
      .send({ title: 'Eleven pictures', price: 5, media });

    expect(res.status).toBe(400);
    expect(MarketplaceListing.create).not.toHaveBeenCalled();
  });

  it('rejects an unknown condition, an attribute with no value, and a non-string tag', async () => {
    const app = buildApp({ user: { _id: SELLER_HEX, name: 'Ada', walletAddress: ADDRESS } });
    expect((await request(app).post('/api/marketplace/catalog').send({ title: 'A listing here', price: 5, condition: 'lightly-loved' })).status).toBe(400);
    expect((await request(app).post('/api/marketplace/catalog').send({ title: 'A listing here', price: 5, attributes: [{ name: 'Weight' }] })).status).toBe(400);
    expect((await request(app).post('/api/marketplace/catalog').send({ title: 'A listing here', price: 5, tags: [42] })).status).toBe(400);
    expect(MarketplaceListing.create).not.toHaveBeenCalled();
  });

  it('defaults the whole optional half of a product record to empty, not to plausible', async () => {
    stubCreate();

    const res = await request(buildApp())
      .post('/api/marketplace/catalog')
      .send({ title: 'Plain listing', price: 2.5 });

    expect(res.status).toBe(201);
    expect(MarketplaceListing.create.mock.calls.at(-1)[0]).toMatchObject({
      media: [], sku: '', brand: '', condition: '', tags: [], attributes: [],
    });
    expect(res.body.listing.condition).toBe('');
    expect(res.body.listing.shop).toBeNull();
  });

  it('shows the seller a shop they have already saved on their own new listing', async () => {
    stubCreate();
    mockJoin.stores.push({
      sellerUserId: 'user-1', sellerAddress: ADDRESS, shopName: 'Safari Beans, revived',
      tagline: '', location: '', logoUrl: '',
    });

    const res = await request(buildApp())
      .post('/api/marketplace/catalog')
      .send({ title: 'New harvest lot', price: 40 });

    expect(res.body.listing.seller).toBe('Safari Beans, revived');
  });
});

describe('PATCH /api/marketplace/catalog/:id — editing images and copy', () => {
  beforeEach(() => jest.resetAllMocks());

  function savedDoc(overrides = {}) {
    const doc = richListing(overrides);
    doc.save = jest.fn().mockResolvedValue(doc);
    doc.toObject = () => doc;
    return doc;
  }

  it('replaces the gallery when one is sent, and leaves it alone when it is not', async () => {
    const doc = savedDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);
    const app = buildApp({ user: { _id: SELLER_HEX, name: 'Ada', walletAddress: ADDRESS } });

    await request(app).patch(`/api/marketplace/catalog/${SAVED._id}`).send({ price: 30 });
    expect(doc.media).toEqual(richListing().media);

    await request(app).patch(`/api/marketplace/catalog/${SAVED._id}`).send({ media: [ownMedia('only.jpg')] });
    expect(doc.media).toEqual([ownMedia('only.jpg')]);
  });

  it('lets a seller drop a photograph by sending the list that is left', async () => {
    const doc = savedDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(buildApp({ user: { _id: SELLER_HEX, name: 'Ada', walletAddress: ADDRESS } }))
      .patch(`/api/marketplace/catalog/${SAVED._id}`)
      .send({ media: [] });

    expect(res.status).toBe(200);
    expect(doc.media).toEqual([]);
    expect(res.body.listing.primaryImage).toBeNull();
  });

  it('will not let a seller borrow another account’s photograph on an edit either', async () => {
    const doc = savedDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(buildApp({ user: { _id: SELLER_HEX, name: 'Ada', walletAddress: ADDRESS } }))
      .patch(`/api/marketplace/catalog/${SAVED._id}`)
      .send({ media: [foreignMedia('their.jpg')] });

    expect(res.status).toBe(400);
    expect(doc.save).not.toHaveBeenCalled();
  });

  it('judges image ownership by the listing’s seller, so a moderator can keep their files', async () => {
    const doc = savedDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);

    // A marketplace admin whose own id is nothing like the seller's edits the
    // price. The seller's photographs stay legal because ownership is the
    // listing's, not the requester's.
    const res = await request(
      buildApp({ user: { _id: 'mod-1', name: 'Marketplace Ops', role: 'admin', adminCategory: 'marketplace' } })
    ).patch(`/api/marketplace/catalog/${SAVED._id}`).send({ price: 25, media: [ownMedia('front.jpg')] });

    expect(res.status).toBe(200);
    expect(doc.price).toBe(25);
    expect(doc.media).toEqual([ownMedia('front.jpg')]);
  });

  it('edits the spec sheet fields and keeps the untouched ones', async () => {
    const doc = savedDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(buildApp({ user: { _id: SELLER_HEX, name: 'Ada', walletAddress: ADDRESS } }))
      .patch(`/api/marketplace/catalog/${SAVED._id}`)
      .send({ condition: 'refurbished', attributes: [{ name: 'Warranty', value: '12 months' }] });

    expect(res.status).toBe(200);
    expect(doc.condition).toBe('refurbished');
    expect(doc.attributes).toEqual([{ name: 'Warranty', value: '12 months' }]);
    expect(doc.sku).toBe('KB-500-01');
    expect(doc.brand).toBe('Kilimanjaro Roasters');
    expect(doc.tags).toEqual(['coffee', 'single-origin']);
    expect(doc.price).toBe(32.5);
  });

  it('refuses to move a listing straight to removed through PATCH', async () => {
    const doc = savedDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(buildApp({ user: { _id: SELLER_HEX, name: 'Ada', walletAddress: ADDRESS } }))
      .patch(`/api/marketplace/catalog/${SAVED._id}`)
      .send({ status: 'removed' });

    expect(res.status).toBe(400);
    expect(doc.status).toBe('active');
    expect(doc.save).not.toHaveBeenCalled();
  });
});

describe('Shop pages — /store and /store/:address', () => {
  beforeEach(() => jest.resetAllMocks());

  const SHOP = {
    sellerUserId: SELLER_HEX,
    sellerAddress: ADDRESS,
    shopName: 'Kilimanjaro Roasters',
    tagline: 'Roasted every Thursday',
    description: 'Small-batch coffee from a Nairobi roastery.',
    logoUrl: `/uploads/store/${SELLER_HEX}-1730000000000-logo.png`,
    bannerUrl: '',
    location: 'Nairobi, Kenya',
    contactHandle: '@kilimanjaroroasters',
  };

  it('answers "no shop yet" with null rather than a placeholder storefront', async () => {
    const res = await request(buildApp({ user: { _id: SELLER_HEX, name: 'Ada', walletAddress: ADDRESS } }))
      .get('/api/marketplace/catalog/store');

    expect(res.status).toBe(200);
    expect(res.body.shop).toBeNull();
    expect(res.body.sellerAddress).toBe(ADDRESS);
  });

  it('reads a shop back after saving it, with the address taken from the account', async () => {
    const app = buildApp({ user: { _id: SELLER_HEX, name: 'Ada', walletAddress: ADDRESS } });

    const put = await request(app).put('/api/marketplace/catalog/store').send({
      shopName: SHOP.shopName,
      tagline: SHOP.tagline,
      description: SHOP.description,
      logoUrl: SHOP.logoUrl,
      location: SHOP.location,
      contactHandle: SHOP.contactHandle,
    });
    expect(put.status).toBe(200);
    expect(put.body.shop.sellerAddress).toBe(ADDRESS);
    expect(put.body.shop.shopName).toBe('Kilimanjaro Roasters');

    const mine = await request(app).get('/api/marketplace/catalog/store');
    expect(mine.body.shop).toMatchObject({ shopName: 'Kilimanjaro Roasters', logoUrl: SHOP.logoUrl });
    // Timestamps come from the stored document; a brand-new fixture has none,
    // and the API says so with null rather than inventing a date.
    expect(mine.body.shop.createdAt).toBeNull();
  });

  it('refuses a shop without a name, and an empty one', async () => {
    const app = buildApp({ user: { _id: SELLER_HEX, name: 'Ada', walletAddress: ADDRESS } });
    expect((await request(app).put('/api/marketplace/catalog/store').send({ tagline: 'x' })).status).toBe(400);
    expect((await request(app).put('/api/marketplace/catalog/store').send({ shopName: 'a' })).status).toBe(400);
  });

  it('refuses a logo another account uploaded', async () => {
    const res = await request(buildApp({ user: { _id: SELLER_HEX, name: 'Ada', walletAddress: ADDRESS } }))
      .put('/api/marketplace/catalog/store')
      .send({ shopName: 'Borrowed Brand', logoUrl: `/uploads/store/${FOREIGN_HEX}-1730000000000-logo.png` });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/uploaded/i);
  });

  it('will not open a shop for an account with no linked wallet', async () => {
    const res = await request(buildApp({ user: { _id: SELLER_HEX, name: 'Ada' } }))
      .put('/api/marketplace/catalog/store')
      .send({ shopName: 'Nowhere to Pay' });

    expect(res.status).toBe(403);
    expect(res.body.error.message).toMatch(/wallet/i);
  });

  it('serves a seller’s shop page: shop, identity and their active listings', async () => {
    mockJoin.stores.push(SHOP);
    mockJoin.accounts.push({ _id: SELLER_HEX, username: 'kilimanjaro', name: 'Ada Okoth', avatarUrl: null });
    MarketplaceListing.find.mockReturnValue(chain([richListing({ sellerName: 'Ada' })]));
    MarketplaceListing.countDocuments.mockResolvedValue(1);

    const res = await request(buildApp()).get(`/api/marketplace/catalog/store/${ADDRESS}`);

    expect(res.status).toBe(200);
    expect(res.body.shop).toEqual({ ...SHOP, createdAt: null, updatedAt: null, sellerUserId: undefined });
    // The account id stays internal on a public page: a buyer needs the
    // wallet address, which escrow already makes public, not the Mongo
    // identifier of the person behind it.
    expect(res.body.shop).not.toHaveProperty('sellerUserId');
    expect(res.body.seller).toEqual({ displayName: 'kilimanjaro', avatarUrl: null });
    expect(res.body.listings).toHaveLength(1);
    expect(res.body.listings[0].seller).toBe('Kilimanjaro Roasters');
  });

  it('still shows a shop page whose owner has no live products', async () => {
    mockJoin.stores.push(SHOP);
    mockJoin.accounts.push({ _id: SELLER_HEX, username: 'kilimanjaro', name: 'Ada Okoth', avatarUrl: null });
    MarketplaceListing.find.mockReturnValue(chain([]));
    MarketplaceListing.countDocuments.mockResolvedValue(0);

    const res = await request(buildApp()).get(`/api/marketplace/catalog/store/${ADDRESS}`);

    expect(res.body.listings).toEqual([]);
    // The owner is known from the shop document, not from a listing row.
    expect(res.body.seller).toEqual({ displayName: 'kilimanjaro', avatarUrl: null });
  });

  it('answers a malformed shop address with 400, and never as a listing id', async () => {
    const res = await request(buildApp()).get('/api/marketplace/catalog/store/not-an-address');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_RESOURCE_ID');

    MarketplaceListing.find.mockReturnValue(chain([]));
    const shopRoute = await request(buildApp()).get('/api/marketplace/catalog/store');
    expect(shopRoute.status).toBe(200);
    expect(MarketplaceListing.findOne).not.toHaveBeenCalled();
  });
});

/**
 * Services, and the chain codes that identify every listing.
 *
 * These two halves of the same feature are asserted together because they share
 * one rule: the chain is the source of a listing's identity, and the catalog is
 * the source of its copy. So a service listing must be describable in the
 * catalog's own terms (`kind`, `service.type`, the job terms), and a chain code
 * may only be written down after a node has confirmed it and confirmed it
 * describes THIS listing. The unit-level shape of that verification — the
 * canonical hash, the gateway's enum/casing forms — is in listingChainCodes.test.js;
 * what follows is what the routes do with it.
 */
const { chainCategoryOf, listingContentHash } = require('../utils/listingContentHash');

const SERVICE_SAVED = {
  _id: '6520f0000000000000000009',
  sellerUserId: 'user-1',
  sellerName: 'Fix-It Fiona',
  sellerAddress: ADDRESS,
  kind: 'service',
  title: 'Leak repair and pipe replacement',
  description: 'Leak tracing, pipe replacement and fixture refitting.',
  category: 'services',
  price: 45,
  quantity: 20,
  image: '🔧',
  status: 'active',
  media: [],
  sku: '',
  brand: '',
  condition: '',
  tags: [],
  attributes: [],
  service: {
    type: 'plumbing', unit: 'visit', durationMinutes: 90, scheduling: 'by_appointment',
    location: 'onsite', recurrence: 'one_off', leadTimeHours: 0, deliverables: [], area: '',
  },
  chain: { state: 'unregistered' },
  createdAt: new Date('2026-12-02T09:00:00.000Z'),
  updatedAt: new Date('2026-12-02T09:00:00.000Z'),
};

/** A stored document as mongoose hands it back: mutable, with save()/toObject(). */
function serviceDoc(overrides = {}) {
  const doc = { ...SERVICE_SAVED, ...overrides };
  doc.save = jest.fn().mockResolvedValue(doc);
  doc.toObject = () => doc;
  return doc;
}

/**
 * The gateway is asked one code per request, so the fixture answers by code.
 *
 * A blanket `mockResolvedValue` here would let a test pass that had the route
 * read the wrong listing entirely — which is the exact bug this feature has to
 * keep out (a code that resolves to somebody else's record must never be
 * attached to this one).
 */
function nodeRecordFor(url, doc, overrides = {}) {
  const code = decodeURIComponent(String(url).split('/listing/')[1] || '');
  const record = nodeRecord(doc, overrides).listing;
  if (code && code !== record.id && code !== record.sku) {
    return { data: { code: 5, message: `listing not found: ${code}`, details: [] } };
  }
  return { data: { listing: { ...record, id: code === record.sku ? record.id : code, sku: code === record.id ? record.sku : code } } };
}

/** What the node answers for `code` when it really has this listing registered. */
function nodeRecord(doc, overrides = {}) {
  return {
    listing: {
      id: 'MLCL-000007-QR',
      sku: 'MLCS-PLU-000007-2M',
      kind: doc.kind === 'service' ? 'LISTING_KIND_SERVICE' : 'LISTING_KIND_PRODUCT',
      category: chainCategoryOf(doc),
      seller: doc.sellerAddress,
      title: doc.title,
      content_hash: listingContentHash(doc),
      state: 'LISTING_STATE_ACTIVE',
      created_at: '1764720000',
      ...overrides,
    },
  };
}

/** The gateway's "no such listing" answer: HTTP 200 plus a gRPC status body. */
const CHAIN_MISS = { code: 5, message: 'listing not found', details: [] };

describe('POST /api/marketplace/catalog — services', () => {
  beforeEach(() => jest.resetAllMocks());

  function stubCreate() {
    MarketplaceListing.create.mockImplementation(async (doc) => {
      const merged = { _id: SERVICE_SAVED._id, createdAt: new Date(), updatedAt: new Date(), ...doc };
      return { ...merged, toObject: () => merged };
    });
  }
  const created = () => MarketplaceListing.create.mock.calls.at(-1)[0];

  it('creates a service listing and pre-fills the job terms from the catalogue', async () => {
    stubCreate();
    const res = await request(buildApp())
      .post('/api/marketplace/catalog')
      .send({ kind: 'service', title: 'Leak repair and pipe replacement', category: 'services', price: 45, service: { type: 'plumbing' } });

    expect(res.status).toBe(201);
    // A seller who picked "Plumbing" answered one question; the catalogue knows
    // the rest, and the difference between that and a seller's own words is not
    // something the stored document pretends at — the catalogue only fills blanks.
    expect(created().service).toEqual({
      type: 'plumbing', unit: 'visit', durationMinutes: 90, scheduling: 'by_appointment',
      location: 'onsite', recurrence: 'one_off', leadTimeHours: 0, deliverables: [], area: '',
    });
    expect(created().kind).toBe('service');
    expect(res.body.listing.service).toMatchObject({ type: 'plumbing', label: 'Plumbing', unit: 'visit', glyph: '🔧' });
    // A job is not a box. The card glyph comes from the catalogue so a service
    // with no photograph still reads as the kind of job it is.
    expect(created().image).toBe('🔧');
    expect(res.body.listing.img).toBe('🔧');
  });

  it('lets the seller\'s own answer win over the catalogue, field by field', async () => {
    stubCreate();
    await request(buildApp())
      .post('/api/marketplace/catalog')
      .send({ kind: 'service', title: 'Emergency plumbing call-out', price: 80, service: { type: 'plumbing', unit: 'hour', recurrence: 'on_call' } });

    expect(created().service).toMatchObject({ unit: 'hour', recurrence: 'on_call', durationMinutes: 90 });
  });

  it('accepts a job the catalogue has never heard of, with neutral defaults', async () => {
    stubCreate();
    const res = await request(buildApp())
      .post('/api/marketplace/catalog')
      .send({ kind: 'service', title: 'Borehole drilling and capping', price: 48000, service: { type: 'borehole_drilling' } });

    expect(res.status).toBe(201);
    // Not rejected for being unlisted: the taxonomy is what the form offers, not
    // what the marketplace allows.
    expect(created().service).toMatchObject({ type: 'borehole_drilling', unit: 'fixed', durationMinutes: 0 });
    expect(res.body.listing.service).toMatchObject({ label: 'borehole_drilling', glyph: null });
    expect(res.body.listing.img).toBe('🛠️');
    // The chain category segment is the slug, so this listing's code will read
    // MLCS-BOR-… even though no form entry suggested it.
    expect(res.body.listing.chain.chain_category).toBe('borehole_drilling');
  });

  it('refuses a service listing that does not say what the job is', async () => {
    stubCreate();
    const res = await request(buildApp())
      .post('/api/marketplace/catalog')
      .send({ kind: 'service', title: 'Any job at all', price: 10, service: { unit: 'hour' } });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/service\.type/);
    // Points at the vocabulary instead of leaving the seller to guess one.
    expect(res.body.error.message).toMatch(/service-taxonomy/);
    expect(MarketplaceListing.create).not.toHaveBeenCalled();
  });

  it('refuses a product carrying service terms rather than quietly dropping them', async () => {
    stubCreate();
    const res = await request(buildApp())
      .post('/api/marketplace/catalog')
      .send({ kind: 'product', title: 'Plumbing wrench set', price: 10, service: { type: 'plumbing' } });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/product has no duration/);
    expect(MarketplaceListing.create).not.toHaveBeenCalled();
  });

  it('refuses a service with a brand or a condition, because a job has neither', async () => {
    stubCreate();
    const withBrand = await request(buildApp())
      .post('/api/marketplace/catalog')
      .send({ kind: 'service', title: 'Plumbing work', price: 10, service: { type: 'plumbing' }, brand: 'Kip' });
    expect(withBrand.status).toBe(400);
    expect(withBrand.body.error.message).toMatch(/^brand belongs/);

    const withCondition = await request(buildApp())
      .post('/api/marketplace/catalog')
      .send({ kind: 'service', title: 'Plumbing work', price: 10, service: { type: 'plumbing' }, condition: 'used' });
    expect(withCondition.status).toBe(400);
    expect(withCondition.body.error.message).toMatch(/^condition belongs/);
    expect(MarketplaceListing.create).not.toHaveBeenCalled();
  });

  it('rejects an unknown kind, a job term outside the vocabulary, and an empty service block', async () => {
    stubCreate();
    const app = buildApp();

    const kind = await request(app).post('/api/marketplace/catalog')
      .send({ kind: 'digital', title: 'A downloadable preset pack', price: 4 });
    expect(kind.status).toBe(400);

    const unit = await request(app).post('/api/marketplace/catalog')
      .send({ kind: 'service', title: 'Plumbing work', price: 10, service: { type: 'plumbing', unit: 'month' } });
    expect(unit.status).toBe(400);
    expect(unit.body.error.message).toMatch(/unit/);

    const empty = await request(app).post('/api/marketplace/catalog')
      .send({ kind: 'service', title: 'Plumbing work', price: 10, service: {} });
    expect(empty.status).toBe(400);

    expect(MarketplaceListing.create).not.toHaveBeenCalled();
  });

  it('cannot be told it is anchored on chain — the chain block is not a request field', async () => {
    stubCreate();
    const res = await request(buildApp())
      .post('/api/marketplace/catalog')
      .send({
        title: 'Nairobi Roast Coffee — 500g', price: 32.5,
        chain: { listingId: 'MLCL-000001-AA', sku: 'MLCP-FOO-000001-MT', state: 'active' },
      });

    expect(res.status).toBe(400);
    expect(MarketplaceListing.create).not.toHaveBeenCalled();
  });

  it('reports a brand-new listing as unregistered, with the hash its copy currently makes', async () => {
    stubCreate();
    const res = await request(buildApp())
      .post('/api/marketplace/catalog')
      .send({ kind: 'service', title: 'Leak repair and pipe replacement', price: 45, service: { type: 'plumbing' } });

    const chain = res.body.listing.chain;
    expect(chain.state).toBe('unregistered');
    expect(chain.listing_id).toBe('');
    expect(chain.hash_matches).toBe(false);
    expect(chain.verified_at).toBe(0);
    // The seller's client signs THIS value rather than re-deriving it, so there
    // is one canonical hash in the platform instead of two that agree by luck.
    expect(chain.current_hash).toBe(listingContentHash(created()));
    expect(chain.current_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('GET /api/marketplace/catalog — products and services on one shelf', () => {
  beforeEach(() => jest.resetAllMocks());

  function browseMocks() {
    MarketplaceListing.find.mockReturnValue(chain([SAVED, SERVICE_SAVED]));
    MarketplaceListing.countDocuments.mockImplementation(async (f) => {
      if (f['chain.state'] === 'retired') return 1;
      if (f['chain.state'] === 'active') return 12;
      // Products are asked for as `not a service`, not as `kind: 'product'`,
      // because listings posted before the field exists carry no `kind` at all
      // and an equality match would leave them out of their own tab.
      if (f.kind && f.kind.$ne === 'service') return 31;
      if (f.kind === 'service') return 7;
      return 38;
    });
  }

  it('answers a browse with both kinds and how many of each are on the shelf', async () => {
    browseMocks();
    const res = await request(buildApp()).get('/api/marketplace/catalog');

    expect(res.body.kinds).toEqual(['product', 'service']);
    expect(res.body.kind_counts).toEqual({ product: 31, service: 7 });
    // The counts are catalog-wide, not page-wide, so switching tabs does not
    // change what the other tab claims to hold.
    expect(MarketplaceListing.countDocuments.mock.calls.map((c) => c[0]))
      .toEqual([
        { status: 'active' },
        { status: 'active', kind: { $ne: 'service' } },
        { status: 'active', kind: 'service' },
      ]);
  });

  it('filters by kind and by job slug, and ignores anything neither', async () => {
    browseMocks();
    const app = buildApp();

    await request(app).get('/api/marketplace/catalog?kind=service');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0]).toEqual({ status: 'active', kind: 'service' });

    // A seller who posted before `kind` existed is selling a product, so the
    // products tab has to include them rather than show an empty shelf.
    await request(app).get('/api/marketplace/catalog?kind=product');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0]).toEqual({ status: 'active', kind: { $ne: 'service' } });

    await request(app).get('/api/marketplace/catalog?kind=digital');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0]).toEqual({ status: 'active' });

    await request(app).get('/api/marketplace/catalog?service=plumbing');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0]).toEqual({ status: 'active', 'service.type': 'plumbing' });

    // Slug-shaped by construction, so this cannot become a regex.
    await request(app).get('/api/marketplace/catalog?service=plu.*');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0]).toEqual({ status: 'active' });
  });

  it('offers an anchored-only browse for buyers who want a chain-issued code', async () => {
    browseMocks();
    await request(buildApp()).get('/api/marketplace/catalog?anchored=true');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0]).toEqual({ status: 'active', 'chain.state': 'active' });
  });

  it('reads a pasted chain code as an exact lookup and other text as a search', async () => {
    browseMocks();
    const app = buildApp();

    await request(app).get('/api/marketplace/catalog?q=MLCP-FOO-000008-2M');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0].$or).toEqual([
      { 'chain.listingId': 'MLCP-FOO-000008-2M' },
      { 'chain.sku': 'MLCP-FOO-000008-2M' },
    ]);

    await request(app).get('/api/marketplace/catalog?q=mlcl-000008-3f');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0].$or[0]).toEqual({ 'chain.listingId': 'MLCL-000008-3F' });

    await request(app).get('/api/marketplace/catalog?q=coffee');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0].$or[0].title.$regex).toBe('coffee');
  });

  it('renders a service row with its job terms and a product row without any', async () => {
    browseMocks();
    const res = await request(buildApp()).get('/api/marketplace/catalog');

    expect(res.body.listings[0]).toMatchObject({ kind: 'product', service: null });
    expect(res.body.listings[0].chain).toMatchObject({ state: 'unregistered', chain_category: 'food' });
    expect(res.body.listings[1]).toMatchObject({ kind: 'service', service: { type: 'plumbing', label: 'Plumbing' } });
    expect(res.body.listings[1].chain.chain_category).toBe('plumbing');
  });
});

describe('PATCH /api/marketplace/catalog/:id — kinds', () => {
  beforeEach(() => jest.resetAllMocks());

  it('will not turn a product into a service without saying what the job is', async () => {
    const doc = serviceDoc({ ...SAVED, kind: 'product', service: undefined });
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(buildApp()).patch(`/api/marketplace/catalog/${SAVED._id}`).send({ kind: 'service' });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/must say what the job is/);
    expect(doc.save).not.toHaveBeenCalled();
    expect(doc.kind).toBe('product');
  });

  it('will not convert a listing that still carries goods fields, and says which one', async () => {
    const doc = serviceDoc({ ...SAVED, kind: 'product', image: '📦', brand: 'Kilimanjaro Roasters', condition: 'new', service: undefined });
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(buildApp()).patch(`/api/marketplace/catalog/${SAVED._id}`)
      .send({ kind: 'service', service: { type: 'plumbing' } });

    // Refused rather than silently emptied: a brand that vanishes from a
    // listing on a kind change is a field the seller cannot learn was dropped.
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/^brand belongs/);
    expect(doc.brand).toBe('Kilimanjaro Roasters');
    expect(doc.save).not.toHaveBeenCalled();
  });

  it('fills a converted listing from the catalogue once the goods fields are cleared', async () => {
    const doc = serviceDoc({ ...SAVED, kind: 'product', image: '📦', brand: 'Kilimanjaro Roasters', condition: 'new', service: undefined });
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(buildApp()).patch(`/api/marketplace/catalog/${SAVED._id}`)
      .send({ kind: 'service', service: { type: 'plumbing' }, brand: '', condition: '' });

    expect(res.status).toBe(200);
    expect(doc.service).toMatchObject({ type: 'plumbing', unit: 'visit', scheduling: 'by_appointment' });
    expect(doc.brand).toBe('');
    expect(doc.condition).toBe('');
    // The box glyph it was created with is the platform's default, not a choice,
    // so the listing now shows the job instead.
    expect(doc.image).toBe('🔧');
  });

  it('keeps a glyph the seller chose through a kind change', async () => {
    const doc = serviceDoc({ ...SAVED, kind: 'product', image: '☕', service: undefined });
    MarketplaceListing.findOne.mockResolvedValue(doc);

    await request(buildApp()).patch(`/api/marketplace/catalog/${SAVED._id}`)
      .send({ kind: 'service', service: { type: 'plumbing' }, brand: '', condition: '' });

    expect(doc.image).toBe('☕');
  });

  it('refuses to re-label a listing the chain already issued a code for', async () => {
    const doc = serviceDoc({ kind: 'service', chain: { state: 'active', listingId: 'MLCL-000007-QR', sku: 'MLCS-PLU-000007-2M', kind: 'service' } });
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(buildApp()).patch(`/api/marketplace/catalog/${SERVICE_SAVED._id}`)
      .send({ kind: 'product', service: undefined });

    expect(res.status).toBe(400);
    // Names the chain's own code, because that is the reason: the code records
    // the kind, so re-labelling the listing would make it describe two things.
    expect(res.body.error.message).toMatch('MLCL-000007-QR');
    expect(doc.kind).toBe('service');
    expect(doc.save).not.toHaveBeenCalled();
  });

  it('still allows a no-op kind value and every other edit on a registered listing', async () => {
    const doc = serviceDoc({ chain: { state: 'active', listingId: 'MLCL-000007-QR', kind: 'service' } });
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(buildApp()).patch(`/api/marketplace/catalog/${SERVICE_SAVED._id}`)
      .send({ kind: 'service', price: 55 });

    expect(res.status).toBe(200);
    expect(doc.price).toBe(55);
    // The chain block is the route's own to write; an edit leaves it alone.
    expect(doc.chain.listingId).toBe('MLCL-000007-QR');
  });

  it('judges the kind rules against the stored listing, not only the request', async () => {
    const doc = serviceDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);

    // A PATCH that never mentions `kind` still cannot put a brand on a service.
    const res = await request(buildApp()).patch(`/api/marketplace/catalog/${SERVICE_SAVED._id}`).send({ brand: 'Ridgid' });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/^brand belongs/);
    expect(doc.brand).toBe('');
  });
});

describe('GET /api/marketplace/catalog/service-taxonomy', () => {
  beforeEach(() => jest.resetAllMocks());

  it('serves the vocabularies, the catalogue and what is actually being sold', async () => {
    MarketplaceListing.aggregate.mockResolvedValue([{ _id: 'plumbing', listings: 4 }, { _id: 'borehole_drilling', listings: 1 }]);

    const res = await request(buildApp()).get('/api/marketplace/catalog/service-taxonomy');

    expect(res.status).toBe(200);
    expect(res.body.units).toContain('visit');
    expect(res.body.scheduling).toEqual(['on_demand', 'by_appointment', 'booked_date']);
    const plumbing = res.body.types.find((t) => t.slug === 'plumbing');
    expect(plumbing).toMatchObject({ label: 'Plumbing', category: 'home', unit: 'visit', listings: 4 });
    // A job sellers list that the catalogue never named — real demand for an
    // entry, and the reason `service.type` is not an enum.
    expect(res.body.unlisted).toEqual(['borehole_drilling']);
    expect(res.body.counts).toEqual({ plumbing: 4, borehole_drilling: 1 });
  });

  it('serves the catalogue unchanged when the census cannot run', async () => {
    MarketplaceListing.aggregate.mockRejectedValue(new Error('aggregation not supported on this deployment'));

    const res = await request(buildApp()).get('/api/marketplace/catalog/service-taxonomy');

    expect(res.status).toBe(200);
    expect(res.body.types.length).toBeGreaterThan(30);
    expect(res.body.types.every((t) => t.listings === 0)).toBe(true);
    expect(res.body.counts).toEqual({});
    expect(res.body.unlisted).toEqual([]);
  });
});

describe('GET /api/marketplace/catalog/chain-status', () => {
  beforeEach(() => jest.resetAllMocks());

  it('reports the minted-code counter from the node beside the catalog census', async () => {
    chainClient.get.mockResolvedValue({ data: { seq: '9' } });
    MarketplaceListing.countDocuments.mockImplementation(async (f) => (f['chain.state'] === 'active' ? 12 : 4));

    const res = await request(buildApp()).get('/api/marketplace/catalog/chain-status');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, reachable: true, codes_minted: 9 });
    expect(res.body.listings_in_catalog).toEqual({ chain_anchored: 12, not_anchored: 4 });
    // uint64 arrives as a string over JSON; the storefront compares it as a number.
    expect(typeof res.body.codes_minted).toBe('number');
  });

  it('says the registry is unreachable instead of claiming nothing is minted', async () => {
    chainClient.get.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:1317'));

    const res = await request(buildApp()).get('/api/marketplace/catalog/chain-status');

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ ok: false, reachable: false });
    expect(res.body.codes_minted).toBeUndefined();
    expect(res.body.hint).toMatch('listing_seq');
    expect(MarketplaceListing.countDocuments).not.toHaveBeenCalled();
  });
});

describe('GET /api/marketplace/catalog/code/:code', () => {
  beforeEach(() => jest.resetAllMocks());

  it('resolves a code the chain knows, and finds the shelf row by either half', async () => {
    chainClient.get.mockImplementation((url) => Promise.resolve(nodeRecordFor(url, SERVICE_SAVED)));
    MarketplaceListing.findOne.mockReturnValue(chain(SERVICE_SAVED));

    const res = await request(buildApp()).get('/api/marketplace/catalog/code/mlcs-plu-000007-2m');

    expect(res.status).toBe(200);
    expect(res.body.code).toBe('MLCS-PLU-000007-2M');
    // The node's own record, normalised — not what the catalog stored about it.
    expect(res.body.chain).toMatchObject({ id: 'MLCL-000007-QR', sku: 'MLCS-PLU-000007-2M', kind: 'service', state: 'active' });
    expect(res.body.listing).toMatchObject({ id: SERVICE_SAVED._id, kind: 'service' });
    // Either code of the pair finds the same row, under either stored field.
    expect(MarketplaceListing.findOne.mock.calls.at(-1)[0].$or).toEqual([
      { 'chain.listingId': 'MLCL-000007-QR' }, { 'chain.sku': 'MLCL-000007-QR' },
      { 'chain.listingId': 'MLCS-PLU-000007-2M' }, { 'chain.sku': 'MLCS-PLU-000007-2M' },
    ]);
    expect(chainClient.get.mock.calls.at(-1)[0]).toMatch('/listing/MLCS-PLU-000007-2M');
  });

  it('answers for a chain code the catalog has no row for instead of 404ing', async () => {
    // The seller registered on chain from another device, or the row was
    // removed. "The chain knows this, our shelf does not" is the honest answer.
    chainClient.get.mockImplementation((url) => Promise.resolve(nodeRecordFor(url, SERVICE_SAVED)));
    MarketplaceListing.findOne.mockReturnValue(chain(null));

    const res = await request(buildApp()).get('/api/marketplace/catalog/code/MLCL-000007-QR');

    expect(res.status).toBe(200);
    expect(res.body.listing).toBeNull();
    expect(res.body.chain.id).toBe('MLCL-000007-QR');
  });

  it('404s only when the node says it has never minted the code', async () => {
    chainClient.get.mockResolvedValue({ data: CHAIN_MISS });
    const res = await request(buildApp()).get('/api/marketplace/catalog/code/MLCL-999999-ZZ');

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(res.body.error.message).toMatch('MLCL-999999-ZZ');
    expect(MarketplaceListing.findOne).not.toHaveBeenCalled();
  });

  it('503s when the node is down, which is not the same as the code not existing', async () => {
    chainClient.get.mockRejectedValue(new Error('socket hang up'));
    const res = await request(buildApp()).get('/api/marketplace/catalog/code/MLCL-000007-QR');

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('rejects anything code-shaped-but-not before querying the node', async () => {
    const res = await request(buildApp()).get('/api/marketplace/catalog/code/hello%21world');
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/MLCL-.*MLCP-.*MLCS-/);
    expect(chainClient.get).not.toHaveBeenCalled();
  });
});

describe('POST /api/marketplace/catalog/:id/chain-code', () => {
  beforeEach(() => jest.resetAllMocks());

  it('stores the codes only after reading them back from a node', async () => {
    const doc = serviceDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);
    chainClient.get.mockImplementation((url) => Promise.resolve(nodeRecordFor(url, doc)));

    const res = await request(buildApp())
      .post(`/api/marketplace/catalog/${SERVICE_SAVED._id}/chain-code`)
      .send({ listing_id: 'MLCL-000007-QR', sku: 'MLCS-PLU-000007-2M', register_tx: 'AB12CD34' });

    expect(res.status).toBe(200);
    expect(doc.chain).toMatchObject({
      listingId: 'MLCL-000007-QR',
      sku: 'MLCS-PLU-000007-2M',
      kind: 'service',
      state: 'active',
      contentHash: listingContentHash(doc),
      registerTxHash: 'AB12CD34',
    });
    expect(doc.chain.verifiedAt).toBeGreaterThan(1700000000);
    expect(doc.save).toHaveBeenCalled();
    expect(res.body.verified).toEqual({ on: 'node', state: 'active', hash_matches: true, stale_anchor: false });
    expect(res.body.listing.chain).toMatchObject({ state: 'active', hash_matches: true, verified_at: doc.chain.verifiedAt });
  });

  it('refuses a listing that is not the caller\'s, and never asks the node why', async () => {
    const doc = serviceDoc({ sellerUserId: 'someone-else' });
    MarketplaceListing.findOne.mockResolvedValue(doc);

    const res = await request(buildApp())
      .post(`/api/marketplace/catalog/${SERVICE_SAVED._id}/chain-code`)
      .send({ listing_id: 'MLCL-000007-QR' });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('INSUFFICIENT_PERMISSIONS');
    expect(chainClient.get).not.toHaveBeenCalled();
    expect(doc.save).not.toHaveBeenCalled();
  });

  it('requires at least one code, and asks for the pair the chain returned', async () => {
    MarketplaceListing.findOne.mockResolvedValue(serviceDoc());
    const res = await request(buildApp()).post(`/api/marketplace/catalog/${SERVICE_SAVED._id}/chain-code`).send({});

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/listing_id/);
    expect(chainClient.get).not.toHaveBeenCalled();
  });

  it('will not paint a code that the chain says belongs to another seller', async () => {
    // The whole point of the read-back: without it this route is a text box for
    // attaching a real, verified on-chain identifier to somebody else's product.
    const doc = serviceDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);
    chainClient.get.mockImplementation((url) => Promise.resolve(nodeRecordFor(url, doc, { seller: OTHER })));

    const res = await request(buildApp())
      .post(`/api/marketplace/catalog/${SERVICE_SAVED._id}/chain-code`)
      .send({ listing_id: 'MLCL-000007-QR' });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/does not match this listing/);
    expect(res.body.error.message).toMatch(OTHER);
    expect(doc.chain).toEqual(SERVICE_SAVED.chain);
    expect(doc.save).not.toHaveBeenCalled();
  });

  it('refuses two codes that resolve to different chain listings', async () => {
    const doc = serviceDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);
    chainClient.get.mockImplementation(async (url) => ({
      data: (url.includes('MLCL-000007-QR')
        ? nodeRecord(doc)
        : nodeRecord(doc, { id: 'MLCL-000099-QQ', sku: 'MLCS-PLU-000099-QQ' })).listing,
    }));

    const res = await request(buildApp())
      .post(`/api/marketplace/catalog/${SERVICE_SAVED._id}/chain-code`)
      .send({ listing_id: 'MLCL-000007-QR', sku: 'MLCS-PLU-000099-QQ' });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/different chain listings/);
    expect(doc.save).not.toHaveBeenCalled();
  });

  it('defers rather than refuses while the node is not answering', async () => {
    const doc = serviceDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);
    chainClient.get.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:1317'));

    const res = await request(buildApp())
      .post(`/api/marketplace/catalog/${SERVICE_SAVED._id}/chain-code`)
      .send({ listing_id: 'MLCL-000007-QR' });

    expect(res.status).toBe(503);
    expect(res.body.error.message).toMatch('MLCL-000007-QR');
    // Nothing half-written: an unreachable node must not drop a verified code,
    // and it must not clear one that is already there.
    expect(doc.chain).toEqual(SERVICE_SAVED.chain);
    expect(doc.save).not.toHaveBeenCalled();
  });

  it('404s a code the chain has never minted', async () => {
    const doc = serviceDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);
    chainClient.get.mockResolvedValue({ data: CHAIN_MISS });

    const res = await request(buildApp())
      .post(`/api/marketplace/catalog/${SERVICE_SAVED._id}/chain-code`)
      .send({ listing_id: 'MLCL-000007-QR' });

    expect(res.status).toBe(404);
    expect(doc.save).not.toHaveBeenCalled();
  });

  it('stores a retired code and says so, because it is still this listing\'s code', async () => {
    const doc = serviceDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);
    chainClient.get.mockImplementation((url) => Promise.resolve(
      nodeRecordFor(url, doc, { state: 'LISTING_STATE_RETIRED', retired_at: '1765000000' })
    ));

    const res = await request(buildApp())
      .post(`/api/marketplace/catalog/${SERVICE_SAVED._id}/chain-code`)
      .send({ listing_id: 'MLCL-000007-QR', retire_tx: 'FF00AA11' });

    expect(res.status).toBe(200);
    expect(doc.chain.state).toBe('retired');
    expect(doc.chain.retireTxHash).toBe('FF00AA11');
    expect(res.body.verified.state).toBe('retired');
    // The storefront reads `state` and stops offering a gated escrow; x/marketplace
    // refuses new escrows against a retired listing anyway.
    expect(res.body.listing.chain.state).toBe('retired');
  });

  it('stores a code whose anchor is older than the copy, and reports it as stale', async () => {
    const doc = serviceDoc();
    MarketplaceListing.findOne.mockResolvedValue(doc);
    chainClient.get.mockImplementation((url) => Promise.resolve(nodeRecordFor(url, doc, { content_hash: '0'.repeat(64) })));

    const res = await request(buildApp())
      .post(`/api/marketplace/catalog/${SERVICE_SAVED._id}/chain-code`)
      .send({ listing_id: 'MLCL-000007-QR' });

    expect(res.status).toBe(200);
    expect(res.body.verified).toMatchObject({ hash_matches: false, stale_anchor: true });
    expect(res.body.listing.chain.content_hash).toBe('0'.repeat(64));
    // What the CURRENT copy hashes to, so the seller can re-anchor without
    // guessing what changed.
    expect(res.body.listing.chain.current_hash).toBe(listingContentHash(doc));
  });

  it('keeps a transaction hash it already had when the request does not send one', async () => {
    const doc = serviceDoc({ chain: { state: 'active', listingId: 'MLCL-000007-QR', registerTxHash: 'OLDTX' } });
    MarketplaceListing.findOne.mockResolvedValue(doc);
    chainClient.get.mockImplementation((url) => Promise.resolve(nodeRecordFor(url, doc)));

    await request(buildApp()).post(`/api/marketplace/catalog/${SERVICE_SAVED._id}/chain-code`)
      .send({ listing_id: 'MLCL-000007-QR' });

    expect(doc.chain.registerTxHash).toBe('OLDTX');
  });
});

describe('GET /api/marketplace/catalog/manage — the moderation queue by kind and chain state', () => {
  beforeEach(() => jest.resetAllMocks());

  const MARKET_ADMIN = { _id: 'mod-1', name: 'Marketplace Ops', walletAddress: OTHER, role: 'admin', adminCategory: 'marketplace' };

  it('triages by kind and by whether the chain issued a code', async () => {
    MarketplaceListing.find.mockReturnValue(chain([]));
    MarketplaceListing.countDocuments.mockResolvedValue(0);
    const app = buildApp({ user: MARKET_ADMIN });

    await request(app).get('/api/marketplace/catalog/manage?kind=service');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0]).toMatchObject({ kind: 'service' });

    // Same rule as the storefront: a listing with no `kind` field is a product,
    // and a moderator filtering to products must not get an empty queue.
    await request(app).get('/api/marketplace/catalog/manage?kind=product');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0]).toMatchObject({ kind: { $ne: 'service' } });

    await request(app).get('/api/marketplace/catalog/manage?chain=unanchored');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0]['chain.state']).toEqual({ $in: ['unregistered', 'pending'] });

    await request(app).get('/api/marketplace/catalog/manage?chain=anchored');
    expect(MarketplaceListing.find.mock.calls.at(-1)[0]['chain.state']).toEqual({ $in: ['active', 'retired'] });
  });

  it('counts retired and stale anchors separately from anchored, over the page it showed', async () => {
    const anchored = serviceDoc();
    anchored.chain = { state: 'active', listingId: 'MLCL-000007-QR', contentHash: listingContentHash(anchored) };
    const stale = serviceDoc({ _id: '6520f000000000000000000a' });
    stale.chain = { state: 'active', listingId: 'MLCL-000008-QR', contentHash: '0'.repeat(64) };
    const unregistered = serviceDoc({ _id: '6520f000000000000000000b' });

    MarketplaceListing.find.mockReturnValue(chain([anchored, stale, unregistered]));
    MarketplaceListing.countDocuments.mockImplementation(async (f) => {
      if (f['chain.state'] === 'retired') return 1;
      if (f['chain.state'] === 'active') return 12;
      if (f.kind && f.kind.$ne === 'service') return 31;
      if (f.kind === 'service') return 7;
      if (f.status === 'paused') return 2;
      if (f.status === 'removed') return 1;
      return 38;
    });

    const res = await request(buildApp({ user: MARKET_ADMIN })).get('/api/marketplace/catalog/manage');

    expect(res.status).toBe(200);
    expect(res.body.chain_counts.anchored).toBe(12);
    expect(res.body.chain_counts.retired).toBe(1);
    // Two of the three rows on this page carry an anchor; one of them no longer
    // matches its copy. Page-wide, and labelled as such — never a catalog figure.
    expect(res.body.chain_counts.stale_on_page).toBe(1);
    expect(res.body.chain_counts.stale_scope).toBe('page');
    expect(res.body.listings.map((l) => l.chain.hash_matches)).toEqual([true, false, false]);
  });
});
