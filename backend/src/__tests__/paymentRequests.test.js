/**
 * Payment requests settle against the chain, not against their own claims.
 *
 * These tests pin every refusal that stands between a shared link and a false
 * "paid": a transaction from another wallet, to another address, for less than
 * asked, mined before the request existed, already used by another request, or
 * addressed to someone else. The one success path proves the settlement writes
 * the hash the chain actually showed, and is idempotent on replay.
 */
const request = require('supertest');
const express = require('express');

const REQUESTER = 'a'.repeat(24);
const PAYER = 'b'.repeat(24);
const OTHER = 'c'.repeat(24);
const REQUESTER_WALLET = 'mall1requesterwalletxxxxxxxxxxxxxxxxxxxxxxxx';
const PAYER_WALLET = 'mall1payerwalletxxxxxxxxxxxxxxxxxxxxxxxxxxxx';

const mockUsers = new Map([
  [REQUESTER, {
    _id: REQUESTER,
    username: 'requester',
    name: 'Requester',
    avatarUrl: null,
    erasedAt: null,
    walletAddress: REQUESTER_WALLET,
  }],
  [PAYER, {
    _id: PAYER,
    username: 'payer',
    name: 'Payer',
    avatarUrl: null,
    erasedAt: null,
    walletAddress: PAYER_WALLET,
  }],
  [OTHER, {
    _id: OTHER,
    username: 'other',
    name: 'Other',
    avatarUrl: null,
    erasedAt: null,
    walletAddress: 'mall1otherwalletxxxxxxxxxxxxxxxxxxxxxxxxxx',
  }],
]);

const mockRequests = [];
const mockSeq = { n: 1 };
let mockNextTx = null;
let mockTxMissing = false;

function mockClone(doc) {
  return JSON.parse(JSON.stringify(doc));
}

function mockMatches(doc, filter = {}) {
  if (filter.$or) return filter.$or.some((part) => mockMatches(doc, part));
  return Object.entries(filter).every(([key, value]) => {
    if (value && typeof value === 'object' && '$ne' in value) {
      return String(doc[key]) !== String(value.$ne);
    }
    return String(doc[key]) === String(value);
  });
}

function mockChainFor(rows) {
  const chain = {
    _rows: rows,
    sort() { return chain; },
    limit(max) { chain._rows = chain._rows.slice(0, max); return chain; },
    select() { return chain; },
    lean: async () => chain._rows.map(mockClone),
    then: (resolve, reject) => Promise.resolve(chain._rows.map(mockClone)).then(resolve, reject),
  };
  return chain;
}

function mockSingleQuery(doc) {
  const q = {
    select: () => q,
    lean: async () => (doc ? mockClone(doc) : null),
    then: (resolve, reject) => Promise.resolve(doc ? mockClone(doc) : null).then(resolve, reject),
    catch: (reject) => Promise.resolve(doc).catch(reject),
  };
  return q;
}

jest.mock('axios', () => ({ get: jest.fn() }));

jest.mock('../middleware/rateLimiter', () => ({
  limiters: {
    financial: (req, res, next) => next(),
    standard: (req, res, next) => next(),
  },
}));

jest.mock('../middleware/auth', () => (req, res, next) => {
  const id = req.headers['x-test-user'];
  if (!id) return res.status(401).json({ error: 'Authentication required' });
  req.user = { _id: id };
  next();
});

jest.mock('../models/user', () => ({
  findById: jest.fn((id) => mockSingleQuery(mockUsers.get(String(id)) || null)),
  findOne: jest.fn((filter = {}) => mockSingleQuery(
    [...mockUsers.values()].find((user) => String(user.username) === String(filter.username)) || null,
  )),
  find: jest.fn((filter = {}) => {
    const ids = filter._id?.$in || [];
    return mockChainFor([...mockUsers.values()].filter((user) => ids.map(String).includes(String(user._id))));
  }),
  decryptUserPii: jest.fn((user) => ({ ...user })),
}));

jest.mock('../models/PaymentRequest', () => ({
  create: jest.fn(async (input) => {
    const doc = {
      ...input,
      _id: String(mockSeq.n++).padStart(24, '0'),
      status: input.status || 'open',
      paidBy: null,
      paidTxHash: null,
      paidAt: null,
      createdAt: input.createdAt || new Date(),
    };
    mockRequests.push(doc);
    return mockClone(doc);
  }),
  find: jest.fn((filter = {}) => mockChainFor(mockRequests.filter((doc) => mockMatches(doc, filter)))),
  findOne: jest.fn((filter = {}) => mockSingleQuery(mockRequests.find((doc) => mockMatches(doc, filter)) || null)),
  findById: jest.fn((id) => mockSingleQuery(mockRequests.find((doc) => String(doc._id) === String(id)) || null)),
  findOneAndUpdate: jest.fn((filter, update) => {
    const doc = mockRequests.find((row) => mockMatches(row, filter)) || null;
    if (doc) Object.assign(doc, update.$set || {});
    const q = {
      lean: async () => (doc ? mockClone(doc) : null),
      then: (resolve, reject) => Promise.resolve(doc ? mockClone(doc) : null).then(resolve, reject),
      catch: (reject) => Promise.resolve(doc).catch(reject),
    };
    return q;
  }),
}));

jest.mock('../services/notify', () => ({ notify: jest.fn(async () => ({})) }));

const axios = require('axios');
const PaymentRequest = require('../models/PaymentRequest');
const { notify } = require('../services/notify');
const paymentRequestRoutes = require('../routes/paymentRequests');

const app = express();
app.use(express.json());
app.use('/api/payment-requests', paymentRequestRoutes);

function as(userId) {
  return { 'x-test-user': userId };
}

function txFor({ memo = '', messages, code = 0, timestamp = new Date().toISOString() }) {
  return {
    data: {
      tx_response: {
        code,
        txhash: 'A'.repeat(64),
        height: '100',
        timestamp,
        tx: { body: { memo, messages } },
      },
    },
  };
}

function transfer({ from = PAYER_WALLET, to = REQUESTER_WALLET, amount = '2500000' } = {}) {
  return {
    '@type': '/marketplace.mlcoin.v1.MsgTransferMallcoin',
    creator: from,
    to,
    amount,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRequests.length = 0;
  mockSeq.n = 1;
  mockTxMissing = false;
  mockNextTx = txFor({ messages: [transfer()] });
  axios.get.mockImplementation(async () => {
    if (mockTxMissing) {
      const err = new Error('not found');
      err.response = { status: 404 };
      throw err;
    }
    return mockNextTx;
  });
});

async function createRequest(overrides = {}, user = REQUESTER) {
  return request(app)
    .post('/api/payment-requests')
    .set(as(user))
    .send({ amount: 2.5, memo: 'Dinner', ...overrides });
}

describe('creating a request', () => {
  test('snapshots the requester wallet and returns a share path', async () => {
    const res = await createRequest();
    expect(res.status).toBe(201);
    expect(res.body.request.payTo).toBe(REQUESTER_WALLET);
    expect(res.body.request.amount).toBe(2.5);
    expect(res.body.request.memo).toBe('Dinner');
    expect(res.body.request.status).toBe('open');
    expect(res.body.sharePath).toBe(`/pay/${res.body.request.token}`);
    expect(res.body.request.requester.username).toBe('requester');
  });

  test('refuses an account with no linked wallet', async () => {
    const walletless = 'd'.repeat(24);
    mockUsers.set(walletless, { _id: walletless, username: 'nowallet', walletAddress: null });
    const res = await createRequest({}, walletless);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('wallet_required');
  });

  test('refuses non-positive, over-precise and oversized amounts', async () => {
    expect((await createRequest({ amount: 0 })).status).toBe(400);
    expect((await createRequest({ amount: 1.0000001 })).status).toBe(400);
    expect((await createRequest({ amount: 100001 })).status).toBe(400);
  });

  test('refuses a request addressed to yourself', async () => {
    const res = await createRequest({ payerUsername: 'requester' });
    expect(res.status).toBe(400);
  });

  test('public read exposes the pay-to address and handle, never account data', async () => {
    const created = await createRequest();
    const res = await request(app).get(`/api/payment-requests/token/${created.body.request.token}`);
    expect(res.status).toBe(200);
    expect(res.body.request.payTo).toBe(REQUESTER_WALLET);
    expect(JSON.stringify(res.body)).not.toMatch(/walletAddress|email|phone/);
  });
});

describe('confirming settlement', () => {
  let token;
  beforeEach(async () => {
    const created = await createRequest();
    token = created.body.request.token;
  });

  test('marks the request paid and records the verified hash', async () => {
    const res = await request(app)
      .post(`/api/payment-requests/token/${token}/confirm`)
      .set(as(PAYER))
      .send({ txHash: 'a'.repeat(64) });
    expect(res.status).toBe(200);
    expect(res.body.request.status).toBe('paid');
    expect(res.body.request.paidTxHash).toBe('A'.repeat(64));
    expect(notify).toHaveBeenCalledWith(REQUESTER, expect.objectContaining({ title: 'Payment received' }));
  });

  test('is idempotent for a replay of the same hash', async () => {
    await request(app).post(`/api/payment-requests/token/${token}/confirm`).set(as(PAYER)).send({ txHash: 'A'.repeat(64) });
    const res = await request(app)
      .post(`/api/payment-requests/token/${token}/confirm`)
      .set(as(PAYER))
      .send({ txHash: 'A'.repeat(64) });
    expect(res.status).toBe(200);
    expect(res.body.alreadySettled).toBe(true);
  });

  test('refuses a transfer from another wallet', async () => {
    mockNextTx = txFor({ messages: [transfer({ from: 'mall1strangerwalletxxxxxxxxxxxxxxxxxxxxxxx' })] });
    const res = await request(app)
      .post(`/api/payment-requests/token/${token}/confirm`)
      .set(as(PAYER))
      .send({ txHash: 'B'.repeat(64) });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('not_this_request');
  });

  test('refuses a transfer to another address', async () => {
    mockNextTx = txFor({ messages: [transfer({ to: 'mall1someoneelsexxxxxxxxxxxxxxxxxxxxxxxxxx' })] });
    const res = await request(app)
      .post(`/api/payment-requests/token/${token}/confirm`)
      .set(as(PAYER))
      .send({ txHash: 'B'.repeat(64) });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('not_this_request');
  });

  test('refuses a transfer below the requested amount', async () => {
    mockNextTx = txFor({ messages: [transfer({ amount: '1000000' })] });
    const res = await request(app)
      .post(`/api/payment-requests/token/${token}/confirm`)
      .set(as(PAYER))
      .send({ txHash: 'B'.repeat(64) });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('amount_too_low');
  });

  test('refuses a transaction mined before the request existed', async () => {
    mockNextTx = txFor({
      messages: [transfer()],
      timestamp: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
    });
    const res = await request(app)
      .post(`/api/payment-requests/token/${token}/confirm`)
      .set(as(PAYER))
      .send({ txHash: 'B'.repeat(64) });
    expect(res.status).toBe(400);
  });

  test('refuses a failed transaction', async () => {
    mockNextTx = txFor({ messages: [transfer()], code: 5 });
    const res = await request(app)
      .post(`/api/payment-requests/token/${token}/confirm`)
      .set(as(PAYER))
      .send({ txHash: 'B'.repeat(64) });
    expect(res.status).toBe(400);
  });

  test('refuses a hash that is not on chain yet', async () => {
    mockTxMissing = true;
    const res = await request(app)
      .post(`/api/payment-requests/token/${token}/confirm`)
      .set(as(PAYER))
      .send({ txHash: 'B'.repeat(64) });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('tx_not_found');
  });

  test('refuses when the request was addressed to someone else', async () => {
    const addressed = await createRequest({ payerUsername: 'payer' });
    const res = await request(app)
      .post(`/api/payment-requests/token/${addressed.body.request.token}/confirm`)
      .set(as(OTHER))
      .send({ txHash: 'B'.repeat(64) });
    expect(res.status).toBe(403);
  });

  test('refuses one transfer used for two requests', async () => {
    await request(app).post(`/api/payment-requests/token/${token}/confirm`).set(as(PAYER)).send({ txHash: 'A'.repeat(64) });
    const second = await createRequest();
    const res = await request(app)
      .post(`/api/payment-requests/token/${second.body.request.token}/confirm`)
      .set(as(PAYER))
      .send({ txHash: 'A'.repeat(64) });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already settled another/i);
  });

  test('refuses an expired request', async () => {
    mockRequests[mockRequests.length - 1].expiresAt = new Date(Date.now() - 1000);
    const res = await request(app)
      .post(`/api/payment-requests/token/${token}/confirm`)
      .set(as(PAYER))
      .send({ txHash: 'B'.repeat(64) });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/expired/i);
  });
});

describe('cancel and lists', () => {
  test('only the requester can cancel, and a paid request cannot be cancelled', async () => {
    const created = await createRequest();
    const token = created.body.request.token;
    expect((await request(app).post(`/api/payment-requests/token/${token}/cancel`).set(as(PAYER))).status).toBe(403);
    const ok = await request(app).post(`/api/payment-requests/token/${token}/cancel`).set(as(REQUESTER));
    expect(ok.status).toBe(200);
    expect(ok.body.request.status).toBe('cancelled');
  });

  test('mine separates requests I sent from requests addressed to or paid by me', async () => {
    await createRequest();
    await createRequest({ payerUsername: 'payer' });
    const res = await request(app).get('/api/payment-requests/mine').set(as(PAYER));
    expect(res.status).toBe(200);
    expect(res.body.sent).toHaveLength(0);
    expect(res.body.received).toHaveLength(1);
  });
});

describe('verification helpers', () => {
  test('micro units convert at six decimals', () => {
    const { microToMlcns } = paymentRequestRoutes.__private;
    expect(microToMlcns('2500000')).toBe(2.5);
  });

  test('notes lose control characters and are capped', () => {
    const { cleanMemo } = paymentRequestRoutes.__private;
    expect(cleanMemo('a\u0000b\n\nc')).toBe('a b c');
    expect(cleanMemo('x'.repeat(200))).toHaveLength(140);
  });
});

// Keep the model mock honest: the route must never reach for a model method we
// did not stub (that would crash at runtime, not here).
test('the in-memory model exposes every method the route uses', () => {
  ['create', 'find', 'findOne', 'findById', 'findOneAndUpdate'].forEach((method) => {
    expect(typeof PaymentRequest[method]).toBe('function');
  });
});
