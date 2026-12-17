/**
 * On-chain MLCNS tips on Community posts.
 *
 * The payer signs the transfer in their own wallet; this API only proves that
 * transfer on chain and records it. The tests pin the verification rules a
 * payment request already enforces — success code, right sender and recipient,
 * enough MLCNS, this post's memo — plus the two one-use guards: a key can back
 * only one tip and a transaction hash can back only one tip.
 */
const request = require('supertest');
const express = require('express');

const POST = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const AUTHOR = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const TIPPER = 'cccccccccccccccccccccccc';

const AUTHOR_WALLET = 'mall1author0000000000000000000000000000000000000000000000000';
const TIPPER_WALLET = 'mall1tipper0000000000000000000000000000000000000000000000000';
const TX_HASH = 'AB'.repeat(32);

const mockUsers = new Map();
const mockPosts = new Map();
const mockTips = [];
const mockSeq = { n: 1 };

jest.mock('axios', () => ({ get: jest.fn() }));

jest.mock('../middleware/rateLimiter', () => {
  const actual = jest.requireActual('../middleware/rateLimiter');
  return { ...actual, createUserLimiter: () => (req, res, next) => next() };
});

jest.mock('../middleware/auth', () => {
  const auth = (req, res, next) => {
    const id = req.headers['x-test-user'];
    if (!id) return res.status(401).json({ error: 'Unauthorized' });
    req.user = { _id: id, id, role: req.headers['x-test-role'] || 'user' };
    next();
  };
  return auth;
});

function mockPostView(doc) {
  return {
    select: () => ({ lean: async () => (doc ? { ...doc } : null) }),
    lean: async () => (doc ? { ...doc } : null),
  };
}

jest.mock('../models/CommunityPost', () => ({
  findById: jest.fn((id) => mockPostView(mockPosts.get(String(id)) || null)),
  findOneAndUpdate: jest.fn((filter, update) => {
    const doc = mockPosts.get(String(filter._id));
    if (doc) {
      if (update.$inc?.tipPoints) doc.tipPoints = Number(doc.tipPoints || 0) + update.$inc.tipPoints;
      if (update.$inc?.tipMlcns) doc.tipMlcns = Number(doc.tipMlcns || 0) + update.$inc.tipMlcns;
    }
    return {
      lean: async () => (doc
        ? { _id: doc._id, tipPoints: doc.tipPoints || 0, tipMlcns: doc.tipMlcns || 0 }
        : null),
    };
  }),
  find: jest.fn(() => {
    const chain = { sort: () => chain, limit: () => chain, lean: async () => [] };
    return chain;
  }),
}));

jest.mock('../models/CommunityTip', () => ({
  create: jest.fn(async (input) => {
    const keyClash = mockTips.some((tip) => String(tip.tipperId) === String(input.tipperId) && tip.key === input.key);
    const txClash = input.txHash && mockTips.some((tip) => tip.txHash && String(tip.txHash).toUpperCase() === String(input.txHash).toUpperCase());
    if (keyClash || txClash) {
      const error = new Error('E11000 duplicate key error');
      error.code = 11000;
      throw error;
    }
    const doc = { ...input, _id: String(mockSeq.n++).padStart(24, '0'), createdAt: new Date() };
    mockTips.push(doc);
    return { ...doc };
  }),
  findOne: jest.fn((filter = {}) => ({
    lean: async () => mockTips.find((tip) => {
      if (filter.txHash !== undefined) {
        return tip.txHash && String(tip.txHash).toUpperCase() === String(filter.txHash).toUpperCase();
      }
      return String(tip.tipperId) === String(filter.tipperId) && String(tip.key) === String(filter.key);
    }) || null,
  })),
  deleteOne: jest.fn(async (filter = {}) => {
    const index = mockTips.findIndex((tip) => String(tip._id) === String(filter._id));
    if (index >= 0) mockTips.splice(index, 1);
    return { deletedCount: index >= 0 ? 1 : 0 };
  }),
  aggregate: jest.fn(async (pipeline) => {
    const match = pipeline[0].$match;
    const postIds = match.postId?.$in ? match.postId.$in.map(String) : [String(match.postId)];
    const tipperId = String(match.tipperId);
    const totals = new Map();
    for (const tip of mockTips) {
      if (tip.rail === 'mcns') continue;
      if (String(tip.tipperId) !== tipperId) continue;
      if (!postIds.includes(String(tip.postId))) continue;
      totals.set(String(tip.postId), (totals.get(String(tip.postId)) || 0) + Number(tip.amount));
    }
    return [...totals].map(([id, total]) => ({ _id: id, total }));
  }),
}));

jest.mock('../models/user', () => ({
  findById: jest.fn(async (id) => mockUsers.get(String(id)) || null),
  findOneAndUpdate: jest.fn(async () => { throw new Error('MLPTS balance must not move on the on-chain rail'); }),
  findByIdAndUpdate: jest.fn(async () => { throw new Error('MLPTS balance must not move on the on-chain rail'); }),
  find: jest.fn(() => ({ select: () => ({ lean: async () => [] }) })),
  decryptUserPii: jest.fn((user) => user),
}));

jest.mock('../models/UserSettings', () => ({
  findOne: jest.fn(() => ({ select: () => ({ lean: async () => null }) })),
}));

jest.mock('../services/communityBlocks', () => ({
  isBlockedPair: jest.fn(async () => false),
  blockedIdsFor: jest.fn(async () => []),
}));

jest.mock('../services/mallpointsService', () => ({
  syncMallPointAccount: jest.fn(async () => true),
}));

jest.mock('../services/notify', () => ({ notify: jest.fn(async () => {}) }));
jest.mock('../services/auditChainService', () => ({ appendAuditEvent: jest.fn(async () => {}) }));
jest.mock('../services/mallcoinService', () => ({
  getWalletBalance: jest.fn(async (address) => ({ address, balanceDisplay: 0, exists: true })),
}));
jest.mock('../utils/profileVisibility', () => ({
  privacyByAccount: jest.fn(async () => new Set()),
  isDiscoverable: jest.fn(() => true),
}));

const axios = require('axios');
const routes = require('../routes/community');
const { notify } = require('../services/notify');
const { syncMallPointAccount } = require('../services/mallpointsService');
const { isBlockedPair } = require('../services/communityBlocks');
const User = require('../models/user');

function app() {
  const instance = express();
  instance.use(express.json());
  instance.use('/api/community', routes);
  return instance;
}

function captureSocket() {
  const sent = [];
  global.io = {
    to: (room) => ({ emit: (event, payload) => sent.push({ room, event, payload }) }),
  };
  return sent;
}

function chainResponse({
  code = 0,
  from = TIPPER_WALLET,
  to = AUTHOR_WALLET,
  amountUnits = 2_500_000,
  memo = `tip-post:${POST}`,
} = {}) {
  return {
    data: {
      tx_response: {
        code,
        txhash: TX_HASH,
        height: '12',
        timestamp: new Date().toISOString(),
        tx: {
          body: {
            memo,
            messages: [{
              '@type': '/mallchain.mlcoin.v1.MsgTransferMallcoin',
              creator: from,
              to,
              amount: String(amountUnits),
            }],
          },
        },
      },
    },
  };
}

function seed({ tipMlcns = 0 } = {}) {
  mockPosts.clear();
  mockTips.length = 0;
  mockUsers.clear();
  mockSeq.n = 1;
  mockPosts.set(POST, {
    _id: POST,
    authorId: AUTHOR,
    text: 'worth a tip',
    removed: false,
    status: 'published',
    parentId: null,
    tipPoints: 0,
    tipMlcns,
    createdAt: new Date(),
  });
  mockUsers.set(AUTHOR, {
    _id: AUTHOR,
    username: 'grace',
    name: 'Grace Hopper',
    mlpts_balance: 0,
    walletAddress: AUTHOR_WALLET,
    erasedAt: null,
  });
  mockUsers.set(TIPPER, {
    _id: TIPPER,
    username: 'ada',
    name: 'Ada Lovelace',
    mlpts_balance: 5,
    walletAddress: TIPPER_WALLET,
    erasedAt: null,
  });
}

function target(who = TIPPER) {
  return request(app()).get(`/api/community/posts/${POST}/tip-target`).set('x-test-user', who);
}

function tipOnchain(body, who = TIPPER) {
  return request(app()).post(`/api/community/posts/${POST}/tip-onchain`).set('x-test-user', who).send(body);
}

beforeEach(() => {
  seed();
  delete global.io;
  jest.clearAllMocks();
  isBlockedPair.mockImplementation(async () => false);
  axios.get.mockResolvedValue(chainResponse());
});

describe('GET /api/community/posts/:id/tip-target', () => {
  test('names the author wallet and the memo that binds a transfer to the post', async () => {
    const res = await target();
    expect(res.status).toBe(200);
    expect(res.body.target).toMatchObject({
      address: AUTHOR_WALLET,
      memoPrefix: `tip-post:${POST}`,
      decimals: 6,
      min: 0.01,
      max: 100,
    });
  });

  test('refuses self-tip, walletless author and walletless tipper', async () => {
    expect((await target(AUTHOR)).body.error).toBe('self_tip');
    mockUsers.get(AUTHOR).walletAddress = null;
    expect((await target()).body.error).toBe('author_unavailable');
    mockUsers.get(AUTHOR).walletAddress = AUTHOR_WALLET;
    mockUsers.get(TIPPER).walletAddress = null;
    const res = await target();
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('wallet_required');
  });

  test('a removed, pending or blocked post has no target', async () => {
    mockPosts.get(POST).removed = true;
    expect((await target()).status).toBe(404);
    mockPosts.get(POST).removed = false;
    mockPosts.get(POST).status = 'pending';
    expect((await target()).status).toBe(404);
    mockPosts.get(POST).status = 'published';
    isBlockedPair.mockResolvedValueOnce(true);
    expect((await target()).status).toBe(404);
  });
});

describe('POST /api/community/posts/:id/tip-onchain', () => {
  test('records a verified chain transfer without touching MLPTS balances', async () => {
    const sent = captureSocket();

    const res = await tipOnchain({ txHash: TX_HASH, amount: 2.5, memo: '  thank   you  ', key: 'click-8a1f2c' });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      success: true,
      duplicate: false,
      amount: 2.5,
      txHash: TX_HASH,
      tips: { total: 0, myTotal: 0, onchainTotal: 2.5 },
    });
    expect(mockPosts.get(POST).tipMlcns).toBe(2.5);
    expect(mockTips).toHaveLength(1);
    expect(mockTips[0]).toMatchObject({
      rail: 'mcns',
      amount: 2.5,
      memo: 'thank you',
      txHash: TX_HASH,
      payerAddress: TIPPER_WALLET,
      payeeAddress: AUTHOR_WALLET,
    });
    // The money moved on chain, not through the platform's MLPTS ledger.
    expect(syncMallPointAccount).not.toHaveBeenCalled();
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
    expect(mockUsers.get(TIPPER).mlpts_balance).toBe(5);
    expect(mockUsers.get(AUTHOR).mlpts_balance).toBe(0);

    expect(sent).toContainEqual(expect.objectContaining({
      room: 'community:feed',
      event: 'community:tip',
      payload: { id: POST, tips: { onchainTotal: 2.5 } },
    }));
    expect(notify).toHaveBeenCalledWith(AUTHOR, expect.objectContaining({
      kind: 'transaction',
      body: expect.stringContaining('@ada tipped 2.5 MLCNS on-chain'),
    }));
  });

  test('a retried confirm with the same key and hash is the same tip', async () => {
    const first = await tipOnchain({ txHash: TX_HASH, amount: 2.5, key: 'click-8a1f2c' });
    const second = await tipOnchain({ txHash: TX_HASH, amount: 2.5, key: 'click-8a1f2c' });

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({
      duplicate: true,
      amount: 2.5,
      txHash: TX_HASH,
      tips: { onchainTotal: 2.5 },
    });
    expect(mockTips).toHaveLength(1);
    expect(mockPosts.get(POST).tipMlcns).toBe(2.5);
    // The retry is answered from the ledger; the chain was read only once.
    expect(axios.get).toHaveBeenCalledTimes(1);
  });

  test('the same key with a different hash is refused', async () => {
    await tipOnchain({ txHash: TX_HASH, amount: 2.5, key: 'click-8a1f2c' });
    const res = await tipOnchain({ txHash: 'CD'.repeat(32), amount: 2.5, key: 'click-8a1f2c' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('key_reused');
    expect(mockTips).toHaveLength(1);
  });

  test('the same transaction hash under another key is refused', async () => {
    await tipOnchain({ txHash: TX_HASH, amount: 2.5, key: 'click-8a1f2c' });
    const res = await tipOnchain({ txHash: TX_HASH, amount: 2.5, key: 'click-other1' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('tx_already_used');
    expect(mockPosts.get(POST).tipMlcns).toBe(2.5);
    expect(mockTips).toHaveLength(1);
  });

  test('rejects a transfer from someone else, to someone else, or for less', async () => {
    axios.get.mockResolvedValueOnce(chainResponse({ from: 'mall1someoneelse' }));
    let res = await tipOnchain({ txHash: TX_HASH, amount: 2.5 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('not_this_tip');

    axios.get.mockResolvedValueOnce(chainResponse({ to: 'mall1someoneelse' }));
    res = await tipOnchain({ txHash: TX_HASH, amount: 2.5 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('not_this_tip');

    axios.get.mockResolvedValueOnce(chainResponse({ amountUnits: 2_000_000 }));
    res = await tipOnchain({ txHash: TX_HASH, amount: 2.5 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('amount_too_low');

    expect(mockTips).toHaveLength(0);
    expect(mockPosts.get(POST).tipMlcns).toBe(0);
  });

  test('rejects a transfer without this post\'s memo or a failed transaction', async () => {
    axios.get.mockResolvedValueOnce(chainResponse({ memo: 'some other payment' }));
    let res = await tipOnchain({ txHash: TX_HASH, amount: 2.5 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('not_this_tip');

    axios.get.mockResolvedValueOnce(chainResponse({ code: 5 }));
    res = await tipOnchain({ txHash: TX_HASH, amount: 2.5 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('tx_failed');

    expect(mockTips).toHaveLength(0);
  });

  test('an unindexed transaction is a 409 and an unreachable node a 503', async () => {
    const missing = new Error('not found');
    missing.response = { status: 404 };
    axios.get.mockRejectedValueOnce(missing);
    let res = await tipOnchain({ txHash: TX_HASH, amount: 2.5 });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('tx_not_found');

    axios.get.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
    res = await tipOnchain({ txHash: TX_HASH, amount: 2.5 });
    expect(res.status).toBe(503);
    expect(mockTips).toHaveLength(0);
  });

  test.each([
    [{ txHash: 'not-a-hash', amount: 1 }, 'invalid_tx_hash'],
    [{ txHash: TX_HASH, amount: 0 }, 'invalid_amount'],
    [{ txHash: TX_HASH, amount: 100.01 }, 'invalid_amount'],
    [{ txHash: TX_HASH, amount: 1.1234567 }, 'invalid_amount'],
    [{ txHash: TX_HASH, amount: 1, key: 'short' }, 'invalid_key'],
  ])('rejects a malformed body: %j', async (body, error) => {
    const res = await tipOnchain(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(error);
    expect(axios.get).not.toHaveBeenCalled();
    expect(mockTips).toHaveLength(0);
  });

  test('accepts up to six decimal places and normalizes a lower-case hash', async () => {
    axios.get.mockResolvedValueOnce(chainResponse({ amountUnits: 1_000_001 }));
    const res = await tipOnchain({ txHash: TX_HASH.toLowerCase(), amount: 1.000001 });
    expect(res.status).toBe(201);
    expect(res.body.amount).toBe(1.000001);
    expect(mockPosts.get(POST).tipMlcns).toBe(1.000001);
  });

  test('you cannot tip your own post', async () => {
    const res = await tipOnchain({ txHash: TX_HASH, amount: 1 }, AUTHOR);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('self_tip');
    expect(axios.get).not.toHaveBeenCalled();
  });

  test('a hidden post is a 404 and nothing is read from the chain', async () => {
    mockPosts.get(POST).removed = true;
    expect((await tipOnchain({ txHash: TX_HASH, amount: 1 })).status).toBe(404);

    mockPosts.get(POST).removed = false;
    mockPosts.get(POST).status = 'pending';
    expect((await tipOnchain({ txHash: TX_HASH, amount: 1 })).status).toBe(404);

    mockPosts.get(POST).status = 'published';
    isBlockedPair.mockResolvedValueOnce(true);
    expect((await tipOnchain({ txHash: TX_HASH, amount: 1 })).status).toBe(404);
    expect(axios.get).not.toHaveBeenCalled();
    expect(mockTips).toHaveLength(0);
  });

  test('a walletless author or tipper is refused before the chain is read', async () => {
    mockUsers.get(TIPPER).walletAddress = null;
    let res = await tipOnchain({ txHash: TX_HASH, amount: 1 });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('wallet_required');

    mockUsers.get(TIPPER).walletAddress = TIPPER_WALLET;
    mockUsers.get(AUTHOR).walletAddress = null;
    res = await tipOnchain({ txHash: TX_HASH, amount: 1 });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('author_unavailable');
    expect(axios.get).not.toHaveBeenCalled();
  });
});
