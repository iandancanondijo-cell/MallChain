const request = require('supertest');
const express = require('express');

jest.mock('../models/user', () => ({
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  find: jest.fn(),
  decryptUserPii: jest.fn((u) => u),
}));
jest.mock('../models/WalletTransaction', () => ({
  create: jest.fn(),
}));
jest.mock('mongoose', () => ({
  startSession: jest.fn(),
}));
jest.mock('../middleware/auth', () =>
  jest.fn((req, res, next) => {
    req.user = { _id: 'user1' };
    next();
  })
);
// routes/referrals.js syncs a claimed commission to the on-chain MallPointAccount
// inside the same transaction. The real service talks to a node and the queue,
// so it is stubbed — what these tests are about is which user fields gate the
// claim, not what the chain does with the credit.
jest.mock('../services/mallpointsService', () => ({
  syncMallPointAccount: jest.fn().mockResolvedValue({}),
  requireWalletAddress: jest.fn(),
}));
// The claim announces itself through the notification layer (an email is the
// point — the money moved). notificationEngine pulls in models/Notification,
// which builds a mongoose Schema at require time and so cannot load against the
// bare mongoose stub above. Same reason the other route suites stub this module.
jest.mock('../services/activityEvents', () => ({
  emitReferralClaimed: jest.fn().mockResolvedValue({ success: true, notificationId: 'notif-1', deduped: false }),
}));

const mongoose = require('mongoose');
const User = require('../models/user');
const WalletTransaction = require('../models/WalletTransaction');
const { emitReferralClaimed } = require('../services/activityEvents');
const referralsRoutes = require('../routes/referrals');

const WALLET = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';

describe('referrals routes', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/referrals', referralsRoutes);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mongoose.startSession.mockResolvedValue({
      withTransaction: async (fn) => fn(),
      endSession: jest.fn(),
    });
    WalletTransaction.create.mockResolvedValue([{}]);
    User.findByIdAndUpdate.mockResolvedValue({});
  });

  test('GET / returns the caller\'s referral stats', async () => {
    User.findById.mockResolvedValue({ _id: 'user1', referralCode: 'MALL-ABC', walletAddress: WALLET, referralEarnings: 30, referralCount: 3, referralClaimed: 10 });

    const res = await request(app).get('/api/referrals');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ code: 'MALL-ABC', walletConnected: true, earned: 30, count: 3, claimed: 10 });
  });

  // The rule this file used to break: `MALL-${username}` computed at read time
  // looked exactly like an issued code but was never in the database, so every
  // invite built on it credited nobody and said nothing. An account without a
  // connected wallet has no code, and the API now says so.
  test('GET / reports no code at all for an account that has not connected a wallet', async () => {
    User.findById.mockResolvedValue({ _id: 'user1', referralCode: undefined, walletAddress: undefined, referralEarnings: 0, referralCount: 0, referralClaimed: 0 });

    const res = await request(app).get('/api/referrals');

    expect(res.status).toBe(200);
    expect(res.body.code).toBeNull();
    expect(res.body.walletConnected).toBe(false);
  });

  test('GET /code returns the stored code, and never a synthesised one', async () => {
    User.findById.mockResolvedValue({ _id: 'user1', username: 'zoë', referralCode: 'MALL-ABC', walletAddress: WALLET });
    expect((await request(app).get('/api/referrals/code')).body).toEqual({ code: 'MALL-ABC', walletConnected: true });

    User.findById.mockResolvedValue({ _id: 'user1', username: 'zoë', referralCode: undefined, walletAddress: undefined });
    expect((await request(app).get('/api/referrals/code')).body).toEqual({ code: null, walletConnected: false });
  });

  test('POST /claim credits mlpts_balance and marks the full amount claimed', async () => {
    User.findById.mockResolvedValue({ _id: 'user1', walletAddress: WALLET, referralEarnings: 30, referralClaimed: 10 });
    WalletTransaction.create.mockResolvedValue([{ _id: 'wt-1' }]);

    const res = await request(app).post('/api/referrals/claim');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, claimed: 20, message: 'Claimed 20 MLPTS' });
    expect(User.findByIdAndUpdate).toHaveBeenCalledWith(
      'user1',
      { $set: { referralClaimed: 30 }, $inc: { mlpts_balance: 20 } },
      expect.any(Object)
    );
    expect(WalletTransaction.create).toHaveBeenCalledWith(
      [expect.objectContaining({ user_id: 'user1', amount: 20, type: 'credit' })],
      expect.any(Object)
    );

    // The credit is silent today unless this fires, and it must carry the wallet
    // row as its dedup key so a retried claim cannot email twice.
    expect(emitReferralClaimed).toHaveBeenCalledWith('user1', expect.objectContaining({
      amount: 20,
      asset: 'MLPTS',
      eventId: 'referral.claim:wt-1',
    }));
  });

  test('POST /claim rejects when there is nothing unclaimed', async () => {
    User.findById.mockResolvedValue({ _id: 'user1', walletAddress: WALLET, referralEarnings: 10, referralClaimed: 10 });

    const res = await request(app).post('/api/referrals/claim');

    expect(res.status).toBe(400);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  // A commission earned before the wallet was attached still cannot be spent
  // without one: the balance it would move is keyed to the address.
  test('POST /claim refuses an account with no wallet, even with rewards waiting', async () => {
    User.findById.mockResolvedValue({ _id: 'user1', walletAddress: undefined, referralEarnings: 30, referralClaimed: 0 });

    const res = await request(app).post('/api/referrals/claim');

    expect(res.status).toBe(403);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  function mockReferredHistory(rows) {
    const lean = jest.fn().mockResolvedValue(rows);
    const limit = jest.fn().mockReturnValue({ lean });
    const sort = jest.fn().mockReturnValue({ limit });
    const find = jest.fn().mockReturnValue({ sort });
    User.find.mockImplementation(find);
    return { find, sort, limit, lean };
  }

  test('GET /history lists accounts referred by the caller with reward status', async () => {
    const { find, sort, limit } = mockReferredHistory([
      { _id: 'ref2', username: 'alice', createdAt: '2026-12-10T00:00:00.000Z', kycLevel: 2, referralRewarded: true },
      { _id: 'ref1', username: null, createdAt: '2026-12-08T00:00:00.000Z', kycLevel: 1, referralRewarded: false },
    ]);

    const res = await request(app).get('/api/referrals/history');

    expect(res.status).toBe(200);
    expect(find).toHaveBeenCalledWith(
      { referredBy: 'user1' },
      { username: 1, createdAt: 1, kycLevel: 1, referralRewarded: 1 }
    );
    expect(sort).toHaveBeenCalledWith({ createdAt: -1 });
    expect(limit).toHaveBeenCalledWith(100);
    expect(res.body).toEqual([
      {
        id: 'ref2',
        username: 'alice',
        joinedAt: '2026-12-10T00:00:00.000Z',
        kycVerified: true,
        status: 'rewarded',
        reward: 10,
        currency: 'MLPTS',
      },
      {
        id: 'ref1',
        username: null,
        joinedAt: '2026-12-08T00:00:00.000Z',
        kycVerified: false,
        status: 'pending_kyc',
        reward: 0,
        currency: 'MLPTS',
      },
    ]);
  });

  test('GET /history returns an empty list when nobody was referred', async () => {
    mockReferredHistory([]);

    const res = await request(app).get('/api/referrals/history');

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });
});
