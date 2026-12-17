/**
 * Tipping a Community post: the one social action that moves money.
 *
 * These tests pin the properties a like does not need:
 *  - the debit and the credit are one transaction, and a failure leaves neither
 *    side moved and no ledger row behind to block a retry;
 *  - a retried submit (same idempotency key) is the same tip, not a second one;
 *  - the wallet-first rule holds on both ends, because MLPTS that cannot reach
 *    MallPointAccount is points the conversion path cannot see (GATE 61);
 *  - a tip is as invisible between a blocked pair as the post itself.
 *
 * The stores are an in-memory spine with the same shapes the service issues; the
 * MongoDB session is a double that models the one property under test — an
 * aborted transaction restores the balances it touched.
 */
const request = require('supertest');
const express = require('express');

const POST = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const AUTHOR = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const TIPPER = 'cccccccccccccccccccccccc';
const OUTSIDER = 'dddddddddddddddddddddddd';

const AUTHOR_WALLET = 'mall1author0000000000000000000000000000000000000000000000000';
const TIPPER_WALLET = 'mall1tipper0000000000000000000000000000000000000000000000000';

const mockUsers = new Map();
const mockPosts = new Map();
const mockTips = [];
const mockSeq = { n: 1 };

jest.mock('mongoose', () => {
  const actual = jest.requireActual('mongoose');
  return {
    ...actual,
    startSession: jest.fn(() => {
      // Snapshot so an aborted transaction really restores the balances it
      // touched — otherwise the "one transaction" assertion would be untested.
      const snapshot = new Map([...mockUsers].map(([id, user]) => [id, { ...user }]));
      return {
        withTransaction: jest.fn(async (fn) => {
          try {
            await fn();
          } catch (error) {
            for (const [id, user] of snapshot) mockUsers.set(id, user);
            throw error;
          }
        }),
        endSession: jest.fn(async () => {}),
      };
    }),
  };
});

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
    then: (resolve, reject) => Promise.resolve(doc ? { ...doc } : null).then(resolve, reject),
  };
}

jest.mock('../models/CommunityPost', () => ({
  findById: jest.fn((id) => mockPostView(mockPosts.get(String(id)) || null)),
  findOneAndUpdate: jest.fn((filter, update) => {
    const doc = mockPosts.get(String(filter._id));
    if (doc && update.$inc?.tipPoints) doc.tipPoints = Number(doc.tipPoints || 0) + update.$inc.tipPoints;
    return { lean: async () => (doc ? { _id: doc._id, tipPoints: doc.tipPoints } : null) };
  }),
  find: jest.fn((filter = {}) => {
    const chain = {
      sort: () => chain,
      limit: () => chain,
      lean: async () => [...mockPosts.values()].filter((post) => {
        if (filter.removed !== undefined && post.removed !== filter.removed) return false;
        if (filter.status?.$nin && filter.status.$nin.includes(post.status || 'published')) return false;
        if (filter.parentId === null && post.parentId) return false;
        if (filter._id?.$in && !filter._id.$in.map(String).includes(String(post._id))) return false;
        return true;
      }).map((post) => ({ ...post })),
    };
    return chain;
  }),
}));

jest.mock('../models/CommunityTip', () => ({
  create: jest.fn(async (input) => {
    const clash = mockTips.some((tip) => String(tip.tipperId) === String(input.tipperId) && tip.key === input.key);
    if (clash) {
      const error = new Error('E11000 duplicate key error');
      error.code = 11000;
      throw error;
    }
    const doc = { ...input, _id: String(mockSeq.n++).padStart(24, '0'), createdAt: new Date() };
    // Unlike the real model, the schema's key field must always be there.
    doc.key = String(input.key);
    mockTips.push(doc);
    return { ...doc };
  }),
  findOne: jest.fn((filter = {}) => ({
    lean: async () => mockTips.find((tip) => (
      String(tip.tipperId) === String(filter.tipperId) && String(tip.key) === String(filter.key)
    )) || null,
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
      if (String(tip.tipperId) !== tipperId) continue;
      if (!postIds.includes(String(tip.postId))) continue;
      totals.set(String(tip.postId), (totals.get(String(tip.postId)) || 0) + Number(tip.amount));
    }
    return [...totals].map(([id, total]) => ({ _id: id, total }));
  }),
}));

jest.mock('../models/user', () => ({
  findById: jest.fn(async (id) => mockUsers.get(String(id)) || null),
  findOneAndUpdate: jest.fn(async (filter, update) => {
    const user = mockUsers.get(String(filter._id));
    if (!user) return null;
    // Earned-only guard: $expr.$gte[1] is the required earned balance
    // (mlpts_balance minus the purchased bucket).
    if (filter.$expr?.$gte) {
      const earned = Math.max(0, Number(user.mlpts_balance || 0) - Number(user.mlpts_purchased_balance || 0));
      if (earned < Number(filter.$expr.$gte[1])) return null;
    }
    if (filter.mlpts_balance?.$gte !== undefined && user.mlpts_balance < filter.mlpts_balance.$gte) return null;
    user.mlpts_balance += update.$inc.mlpts_balance;
    return { ...user };
  }),
  findByIdAndUpdate: jest.fn(async (id, update) => {
    const user = mockUsers.get(String(id));
    if (!user) return null;
    user.mlpts_balance += update.$inc.mlpts_balance;
    return { ...user };
  }),
  find: jest.fn((filter = {}) => ({
    select: () => ({
      lean: async () => [...mockUsers.values()]
        .filter((user) => filter._id?.$in?.map(String).includes(String(user._id)))
        .map((user) => ({ ...user })),
    }),
  })),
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

const routes = require('../routes/community');
const { syncMallPointAccount } = require('../services/mallpointsService');
const { notify } = require('../services/notify');
const { isBlockedPair } = require('../services/communityBlocks');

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

function tip(body, who = TIPPER) {
  return request(app()).post(`/api/community/posts/${POST}/tip`).set('x-test-user', who).send(body);
}

function seed({ tipperBalance = 5, tips = 0 } = {}) {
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
    tipPoints: tips,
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
    mlpts_balance: tipperBalance,
    walletAddress: TIPPER_WALLET,
    erasedAt: null,
  });
  mockUsers.set(OUTSIDER, {
    _id: OUTSIDER,
    username: 'linger',
    name: 'Linger',
    mlpts_balance: 5,
    walletAddress: TIPPER_WALLET,
    erasedAt: null,
  });
}

beforeEach(() => {
  seed();
  delete global.io;
  jest.clearAllMocks();
  isBlockedPair.mockImplementation(async () => false);
});

describe('POST /api/community/posts/:id/tip', () => {
  test('moves MLPTS from the tipper to the author and records both sides', async () => {
    const sent = captureSocket();

    const res = await tip({ amount: 2.5, memo: '  thank   you  ' });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      success: true,
      duplicate: false,
      amount: 2.5,
      tips: { total: 2.5, myTotal: 2.5 },
    });
    expect(mockUsers.get(TIPPER).mlpts_balance).toBe(2.5);
    expect(mockUsers.get(AUTHOR).mlpts_balance).toBe(2.5);
    expect(mockPosts.get(POST).tipPoints).toBe(2.5);
    expect(mockTips).toHaveLength(1);
    expect(mockTips[0]).toMatchObject({ amount: 2.5, memo: 'thank you' });

    // GATE 61: both balances reach MallPointAccount inside the transaction.
    expect(syncMallPointAccount).toHaveBeenCalledTimes(2);
    expect(syncMallPointAccount).toHaveBeenNthCalledWith(1, TIPPER_WALLET, -2.5, expect.anything(),
      expect.objectContaining({ flow: 'community_tip_sent' }));
    expect(syncMallPointAccount).toHaveBeenNthCalledWith(2, AUTHOR_WALLET, 2.5, expect.anything(),
      expect.objectContaining({ flow: 'community_tip_received' }));

    // The room is told the new total; the author is told it happened.
    expect(sent).toContainEqual(expect.objectContaining({
      room: 'community:feed',
      event: 'community:tip',
      payload: { id: POST, tips: { total: 2.5 } },
    }));
    expect(notify).toHaveBeenCalledWith(AUTHOR, expect.objectContaining({
      kind: 'mlpts',
      body: expect.stringContaining('@ada tipped 2.5 MLPTS'),
    }));
  });

  test('a retried submit with the same key is the same tip, not a second transfer', async () => {
    const first = await tip({ amount: 1, key: 'click-7f3a9c' });
    const second = await tip({ amount: 1, key: 'click-7f3a9c' });

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ duplicate: true, amount: 1, tips: { total: 1, myTotal: 1 } });
    expect(mockUsers.get(TIPPER).mlpts_balance).toBe(4);
    expect(mockTips).toHaveLength(1);
  });

  test('the same key against another post is refused rather than silently taken', async () => {
    await tip({ amount: 1, key: 'click-7f3a9c' });
    mockPosts.set('eeeeeeeeeeeeeeeeeeeeeeee', {
      _id: 'eeeeeeeeeeeeeeeeeeeeeeee', authorId: AUTHOR, removed: false, status: 'published', tipPoints: 0,
    });

    const res = await request(app())
      .post('/api/community/posts/eeeeeeeeeeeeeeeeeeeeeeee/tip')
      .set('x-test-user', TIPPER)
      .send({ amount: 1, key: 'click-7f3a9c' });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('key_reused');
    expect(mockUsers.get(AUTHOR).mlpts_balance).toBe(1);
  });

  test('you cannot tip your own post', async () => {
    const res = await tip({ amount: 1 }, AUTHOR);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('self_tip');
    expect(mockTips).toHaveLength(0);
  });

  test.each([
    [{ amount: 0 }, 'invalid_amount'],
    [{ amount: 100.01 }, 'invalid_amount'],
    [{ amount: 1.234 }, 'invalid_amount'],
    [{ amount: 'abc' }, 'invalid_amount'],
    [{ amount: 1, memo: 'x', key: 'short' }, 'invalid_key'],
    [{ amount: 1, key: 'bad key with spaces' }, 'invalid_key'],
  ])('rejects a malformed body: %j', async (body, error) => {
    const res = await tip(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe(error);
    expect(mockTips).toHaveLength(0);
  });

  test('a walletless tipper is refused before any write (wallet-first)', async () => {
    mockUsers.get(TIPPER).walletAddress = null;
    const res = await tip({ amount: 1 });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('wallet_required');
    expect(mockTips).toHaveLength(0);
    expect(mockUsers.get(TIPPER).mlpts_balance).toBe(5);
  });

  test('a walletless author cannot receive points', async () => {
    mockUsers.get(AUTHOR).walletAddress = null;
    const res = await tip({ amount: 1 });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('author_unavailable');
    expect(mockTips).toHaveLength(0);
  });

  test('insufficient balance rolls the whole tip back, ledger row included', async () => {
    const res = await tip({ amount: 9 });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('insufficient_mlpts');
    expect(mockUsers.get(TIPPER).mlpts_balance).toBe(5);
    expect(mockUsers.get(AUTHOR).mlpts_balance).toBe(0);
    expect(mockPosts.get(POST).tipPoints).toBe(0);
    // The key stays usable: a corrected retry is a new attempt, not a blocked one.
    expect(mockTips).toHaveLength(0);
  });

  test('purchased MLPTS cannot be tipped — only earned points spend here', async () => {
    // The tipper's 5 points are all purchased, so the earned-only guard leaves
    // them untouchable even though the total balance covers the tip.
    mockUsers.get(TIPPER).mlpts_purchased_balance = 5;
    const res = await tip({ amount: 2 });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('insufficient_mlpts');
    expect(mockUsers.get(TIPPER).mlpts_balance).toBe(5);
    expect(mockUsers.get(AUTHOR).mlpts_balance).toBe(0);
    expect(mockTips).toHaveLength(0);
  });

  test('a failure after the debit restores the balances (one transaction)', async () => {
    const User = require('../models/user');
    User.findByIdAndUpdate.mockImplementationOnce(async () => { throw new Error('mongo went away'); });

    const res = await tip({ amount: 2 });
    expect(res.status).toBe(500);
    expect(mockUsers.get(TIPPER).mlpts_balance).toBe(5);
    expect(mockPosts.get(POST).tipPoints).toBe(0);
    expect(mockTips).toHaveLength(0);
  });

  test('a notification failure does not turn a paid tip into a failure', async () => {
    notify.mockRejectedValueOnce(new Error('brevo down'));
    const res = await tip({ amount: 1 });
    expect(res.status).toBe(201);
    expect(mockUsers.get(AUTHOR).mlpts_balance).toBe(1);
  });

  test('a tip lands where the post is unreadable: removed, unpublished or blocked', async () => {
    mockPosts.get(POST).removed = true;
    expect((await tip({ amount: 1 })).status).toBe(404);

    mockPosts.get(POST).removed = false;
    mockPosts.get(POST).status = 'pending';
    expect((await tip({ amount: 1 })).status).toBe(404);

    mockPosts.get(POST).status = 'published';
    isBlockedPair.mockResolvedValueOnce(true);
    expect((await tip({ amount: 1 })).status).toBe(404);

    expect(mockTips).toHaveLength(0);
  });

  test('an unknown post is a 404, not an empty tip', async () => {
    mockPosts.clear();
    const res = await tip({ amount: 1 });
    expect(res.status).toBe(404);
  });
});

describe('the feed carries the tip totals', () => {
  test('the tipper sees what they sent; everyone else sees the post total', async () => {
    await tip({ amount: 1.5 });
    await tip({ amount: 0.5, key: 'second-tip-1' });
    expect(mockUsers.get(TIPPER).mlpts_balance).toBe(3);

    const mine = await request(app()).get('/api/community/posts').set('x-test-user', TIPPER);
    expect(mine.status).toBe(200);
    expect(mine.body.posts[0].tips).toEqual({ total: 2, myTotal: 2, onchainTotal: 0 });

    const theirs = await request(app()).get('/api/community/posts').set('x-test-user', AUTHOR);
    expect(theirs.status).toBe(200);
    expect(theirs.body.posts[0].tips).toEqual({ total: 2, myTotal: 0, onchainTotal: 0 });
  });
});
