/**
 * Chama / ROSCA route tests.
 *
 * A circle never custodies funds: members pay the cycle recipient directly and
 * submit the tx hash. These tests pin the create/join/start lifecycle and the
 * chain-verification rules (sender, recipient, amount, reuse, ordering) plus
 * the automatic rotation once every payer for a cycle has settled.
 */
const request = require('supertest');
const express = require('express');

const USER_A = 'a'.repeat(24);
const USER_B = 'b'.repeat(24);
const USER_C = 'c'.repeat(24);
const ADDR_A = 'mall1' + 'a'.repeat(40);
const ADDR_B = 'mall1' + 'b'.repeat(40);
const ADDR_C = 'mall1' + 'c'.repeat(40);
const TX_1 = '1'.repeat(64);
const TX_2 = '2'.repeat(64);
const OTHER_TX = '3'.repeat(64);

const mockUsers = new Map([
  [USER_A, { _id: USER_A, username: 'alice', name: 'Alice', erasedAt: null }],
  [USER_B, { _id: USER_B, username: 'bob', name: 'Bob', erasedAt: null }],
  [USER_C, { _id: USER_C, username: 'carol', name: 'Carol', erasedAt: null }],
]);

function mockClone(doc) {
  return JSON.parse(JSON.stringify(doc));
}

function getPath(doc, path) {
  return path.split('.').reduce((acc, key) => (acc == null ? acc : acc[key]), doc);
}

function setPath(doc, path, value) {
  const keys = path.split('.');
  let cur = doc;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const key = keys[i];
    if (cur[key] == null || typeof cur[key] !== 'object') cur[key] = {};
    cur = cur[key];
  }
  cur[keys[keys.length - 1]] = value;
}

function mockMatchesFilter(doc, filter = {}) {
  return Object.entries(filter).every(([key, value]) => {
    if (key === '$expr') {
      const lhs = value.$lt?.[0];
      const rhs = value.$lt?.[1];
      if (!lhs || !rhs) return false;
      const left = lhs.$size ? getPath(doc, lhs.$size.slice(1)).length : lhs;
      const right = typeof rhs === 'string' && rhs.startsWith('$') ? getPath(doc, rhs.slice(1)) : rhs;
      return left < right;
    }
    const actual = getPath(doc, key);
    if (value && typeof value === 'object' && '$ne' in value) {
      if (Array.isArray(actual)) return !actual.some((item) => item === value.$ne || String(item) === String(value.$ne));
      return actual !== value.$ne && String(actual) !== String(value.$ne);
    }
    return String(actual) === String(value);
  });
}

function mockApplyUpdate(doc, update = {}) {
  for (const [key, value] of Object.entries(update.$set || {})) {
    setPath(doc, key, mockClone(value));
  }
  for (const [key, value] of Object.entries(update.$push || {})) {
    const current = getPath(doc, key);
    if (Array.isArray(current)) current.push(mockClone(value));
    else setPath(doc, key, [mockClone(value)]);
  }
  if (update.$pull?.members) {
    const cond = update.$pull.members;
    doc.members = (doc.members || []).filter((m) => !Object.entries(cond).every(
      ([k, v]) => String(m[k]) === String(v),
    ));
  }
  return doc;
}

let mockDocs = [];
let mockSeq = 1;

function mockChain(rows) {
  const wrapper = {
    _rows: rows,
    sort() { return wrapper; },
    limit(max) { wrapper._rows = wrapper._rows.slice(0, max); return wrapper; },
    lean: async () => wrapper._rows.map(mockClone),
  };
  return wrapper;
}

function mockSingleQuery(doc) {
  const q = {
    select: () => q,
    lean: async () => (doc ? mockClone(doc) : null),
    then: (resolve, reject) => Promise.resolve(doc ? mockClone(doc) : null).then(resolve, reject),
  };
  return q;
}

jest.mock('axios', () => ({ get: jest.fn() }));

jest.mock('../config', () => ({
  config: { chain: { rest: 'http://localhost:1317' } },
}));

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

jest.mock('../services/notify', () => ({ notify: jest.fn().mockResolvedValue(true) }));
jest.mock('../utils/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));

jest.mock('../models/user', () => ({
  findById: jest.fn((id) => mockSingleQuery(mockUsers.get(String(id)) || null)),
}));

jest.mock('../models/PaymentRequest', () => ({
  findOne: jest.fn(() => mockSingleQuery(null)),
}));

jest.mock('../models/Chama', () => ({
  create: jest.fn(async (input) => {
    const doc = {
      ...mockClone(input),
      _id: String(mockSeq++).padStart(24, '0'),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    mockDocs.push(doc);
    return mockClone(doc);
  }),
  findOne: jest.fn((filter) => {
    const found = mockDocs.find((d) => mockMatchesFilter(d, filter));
    return mockSingleQuery(found || null);
  }),
  findById: jest.fn((id) => {
    const found = mockDocs.find((d) => String(d._id) === String(id));
    return mockSingleQuery(found || null);
  }),
  find: jest.fn((filter) => {
    const rows = mockDocs.filter((d) => {
      const userId = filter['members.userId'];
      return (d.members || []).some((m) => String(m.userId) === String(userId));
    });
    return mockChain(rows.map(mockClone));
  }),
  findOneAndUpdate: jest.fn(async (filter, update, options) => {
    const doc = mockDocs.find((d) => mockMatchesFilter(d, filter));
    if (!doc) return null;
    mockApplyUpdate(doc, update);
    doc.updatedAt = new Date();
    const result = mockClone(doc);
    return options?.new ? result : mockClone(doc);
  }),
}));

const axios = require('axios');
const Chama = require('../models/Chama');
const { notify } = require('../services/notify');
const chamaRoutes = require('../routes/chamas');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/chamas', chamaRoutes);
  return app;
}

let app;

beforeEach(() => {
  jest.clearAllMocks();
  mockDocs = [];
  mockSeq = 1;
  axios.get.mockResolvedValue({
    data: {
      tx_response: {
        code: 0,
        txhash: TX_1,
        height: '10',
        timestamp: new Date().toISOString(),
        tx: {
          body: {
            messages: [{
              '@type': '/marketplace.mlcoin.v1.MsgTransferMallcoin',
              creator: ADDR_B,
              to: ADDR_A,
              amount: '10000000',
            }],
          },
        },
      },
    },
  });
  app = buildApp();
});

async function createCircle(user = USER_A, overrides = {}) {
  return request(app)
    .post('/api/chamas')
    .set('x-test-user', user)
    .send({
      name: 'Umoja Savings',
      contributionMlcns: 10,
      memberCap: 5,
      cycleIntervalDays: 30,
      walletAddress: ADDR_A,
      ...overrides,
    });
}

async function joinCircle(inviteCode, user, walletAddress, name) {
  return request(app)
    .post('/api/chamas/join')
    .set('x-test-user', user)
    .send({ inviteCode, walletAddress, name });
}

describe('chamas (ROSCA)', () => {
  test('creates an open circle with the creator as the first member and a shareable invite code', async () => {
    const res = await createCircle();
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.chama).toMatchObject({
      name: 'Umoja Savings',
      contributionMlcns: 10,
      memberCap: 5,
      cycleIntervalDays: 30,
      status: 'open',
      memberCount: 1,
      currentCycle: 0,
      totalCycles: 1,
      members: [expect.objectContaining({ address: ADDR_A, isCreator: true, isMe: true })],
    });
    expect(res.body.chama.inviteCode).toMatch(/^[A-Za-z0-9_-]{8,32}$/);
    expect(Chama.create).toHaveBeenCalledTimes(1);
  });

  test('rejects malformed creation inputs', async () => {
    expect((await createCircle(USER_A, { contributionMlcns: 0 })).status).toBe(400);
    expect((await createCircle(USER_A, { memberCap: 1 })).status).toBe(400);
    expect((await createCircle(USER_A, { cycleIntervalDays: 0 })).status).toBe(400);
    expect((await createCircle(USER_A, { walletAddress: 'not-an-address' })).status).toBe(400);
  });

  test('joins by invite code and rejects duplicates and full circles', async () => {
    const created = await createCircle(USER_A, { memberCap: 2 });
    const code = created.body.chama.inviteCode;

    const preview = await request(app).get(`/api/chamas/invite/${code}`);
    expect(preview.status).toBe(200);
    expect(preview.body.circle).toMatchObject({
      name: 'Umoja Savings', contributionMlcns: 10, memberCap: 2, memberCount: 1, status: 'open',
    });
    expect(JSON.stringify(preview.body)).not.toContain(ADDR_A);

    const joined = await joinCircle(code, USER_B, ADDR_B, 'Bob');
    expect(joined.status).toBe(200);
    expect(joined.body.chama.memberCount).toBe(2);
    expect(joined.body.chama.members.map((m) => m.address)).toEqual([ADDR_A, ADDR_B]);

    const duplicate = await joinCircle(code, USER_B, ADDR_C, 'Bob again');
    expect(duplicate.status).toBe(409);

    const full = await joinCircle(code, USER_C, ADDR_C, 'Carol');
    expect(full.status).toBe(409);
  });

  test('only the creator can start, and starting needs at least two members', async () => {
    const created = await createCircle();
    const id = created.body.chama.id;
    expect((await request(app).post(`/api/chamas/${id}/start`).set('x-test-user', USER_A)).status).toBe(409);

    await joinCircle(created.body.chama.inviteCode, USER_B, ADDR_B, 'Bob');
    expect((await request(app).post(`/api/chamas/${id}/start`).set('x-test-user', USER_B)).status).toBe(403);

    const started = await request(app).post(`/api/chamas/${id}/start`).set('x-test-user', USER_A);
    expect(started.status).toBe(200);
    expect(started.body.chama).toMatchObject({
      status: 'active',
      currentCycle: 1,
      currentRecipientAddress: ADDR_A,
      requiredCount: 1,
      paidCount: 0,
    });
    expect(notify).toHaveBeenCalledWith(USER_B, expect.objectContaining({ title: 'Your chama has started' }));
  });

  test('verifies contributions on-chain and rotates once every payer has paid', async () => {
    const created = await createCircle();
    const id = created.body.chama.id;
    const code = created.body.chama.inviteCode;
    await joinCircle(code, USER_B, ADDR_B, 'Bob');
    await joinCircle(code, USER_C, ADDR_C, 'Carol');
    await request(app).post(`/api/chamas/${id}/start`).set('x-test-user', USER_A);

    // Cycle 1 pays ADDR_A; B and C each owe 10 MALL directly to A.
    // A transfer B sent somewhere else is not this cycle's contribution.
    Chama.findOneAndUpdate.mockClear();
    axios.get.mockResolvedValueOnce({
      data: {
        tx_response: {
          code: 0, txhash: TX_1, height: '10', timestamp: new Date().toISOString(),
          tx: { body: { messages: [{
            '@type': '/marketplace.mlcoin.v1.MsgTransferMallcoin',
            creator: ADDR_B, to: ADDR_C, amount: '10000000',
          }] } },
        },
      },
    });
    const wrongRecipient = await request(app).post(`/api/chamas/${id}/contributions`)
      .set('x-test-user', USER_B)
      .send({ fromAddress: ADDR_B, txHash: TX_1 });
    expect(wrongRecipient.status).toBe(400);
    expect(wrongRecipient.body.error).toBe('not_this_chama');
    expect(Chama.findOneAndUpdate).not.toHaveBeenCalled();

    // B's valid transfer to A (10 MALL = 10,000,000 base units).
    axios.get.mockResolvedValueOnce({
      data: {
        tx_response: {
          code: 0, txhash: TX_1, height: '11', timestamp: new Date().toISOString(),
          tx: { body: { messages: [{
            '@type': '/marketplace.mlcoin.v1.MsgTransferMallcoin',
            creator: ADDR_B, to: ADDR_A, amount: '10000000',
          }] } },
        },
      },
    });
    const first = await request(app).post(`/api/chamas/${id}/contributions`)
      .set('x-test-user', USER_B)
      .send({ fromAddress: ADDR_B, txHash: TX_1 });
    expect(first.status).toBe(200);
    expect(first.body.cycleComplete).toBe(false);
    expect(first.body.chama).toMatchObject({ currentCycle: 1, paidCount: 1, requiredCount: 2 });

    // Same tx hash cannot be reused for C.
    const reuse = await request(app).post(`/api/chamas/${id}/contributions`)
      .set('x-test-user', USER_C)
      .send({ fromAddress: ADDR_C, txHash: TX_1 });
    expect(reuse.status).toBe(409);

    // C's valid transfer completes cycle 1 and rotates to B.
    axios.get.mockResolvedValueOnce({
      data: {
        tx_response: {
          code: 0, txhash: TX_2, height: '12', timestamp: new Date().toISOString(),
          tx: { body: { messages: [{
            '@type': '/marketplace.mlcoin.v1.MsgTransferMallcoin',
            creator: ADDR_C, to: ADDR_A, amount: '10000000',
          }] } },
        },
      },
    });
    const second = await request(app).post(`/api/chamas/${id}/contributions`)
      .set('x-test-user', USER_C)
      .send({ fromAddress: ADDR_C, txHash: TX_2 });
    expect(second.status).toBe(200);
    expect(second.body.cycleComplete).toBe(true);
    expect(second.body.chama).toMatchObject({
      currentCycle: 2,
      currentRecipientAddress: ADDR_B,
      paidCount: 0,
      requiredCount: 2,
      status: 'active',
    });
    expect(notify).toHaveBeenCalledWith(USER_A, expect.objectContaining({ title: 'Chama cycle complete' }));
  });

  test('rejects a contribution below the fixed amount and one from a non-member', async () => {
    const created = await createCircle();
    const id = created.body.chama.id;
    await joinCircle(created.body.chama.inviteCode, USER_B, ADDR_B, 'Bob');
    await request(app).post(`/api/chamas/${id}/start`).set('x-test-user', USER_A);

    const nonMember = await request(app).post(`/api/chamas/${id}/contributions`)
      .set('x-test-user', USER_C)
      .send({ fromAddress: ADDR_C, txHash: TX_1 });
    expect(nonMember.status).toBe(403);

    axios.get.mockResolvedValueOnce({
      data: {
        tx_response: {
          code: 0, txhash: OTHER_TX, height: '13', timestamp: new Date().toISOString(),
          tx: { body: { messages: [{
            '@type': '/marketplace.mlcoin.v1.MsgTransferMallcoin',
            creator: ADDR_B, to: ADDR_A, amount: '5000000',
          }] } },
        },
      },
    });
    const low = await request(app).post(`/api/chamas/${id}/contributions`)
      .set('x-test-user', USER_B)
      .send({ fromAddress: ADDR_B, txHash: OTHER_TX });
    expect(low.status).toBe(400);
    expect(low.body.error).toBe('amount_too_low');
  });

  test('a failed chain transaction and the current recipient cannot contribute', async () => {
    const created = await createCircle();
    const id = created.body.chama.id;
    await joinCircle(created.body.chama.inviteCode, USER_B, ADDR_B, 'Bob');
    await request(app).post(`/api/chamas/${id}/start`).set('x-test-user', USER_A);

    const self = await request(app).post(`/api/chamas/${id}/contributions`)
      .set('x-test-user', USER_A)
      .send({ fromAddress: ADDR_A, txHash: TX_1 });
    expect(self.status).toBe(400);

    axios.get.mockResolvedValueOnce({
      data: { tx_response: { code: 5, txhash: TX_1, tx: { body: { messages: [] } } } },
    });
    const failed = await request(app).post(`/api/chamas/${id}/contributions`)
      .set('x-test-user', USER_B)
      .send({ fromAddress: ADDR_B, txHash: TX_1 });
    expect(failed.status).toBe(400);
  });

  test('non-members cannot read circle detail; the creator can cancel an open circle', async () => {
    const created = await createCircle();
    const id = created.body.chama.id;
    const detail = await request(app).get(`/api/chamas/${id}`).set('x-test-user', USER_B);
    expect(detail.status).toBe(403);

    const cancelled = await request(app).post(`/api/chamas/${id}/cancel`).set('x-test-user', USER_A);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.chama.status).toBe('cancelled');
  });
});
