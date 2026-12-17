// Regression coverage for the self-serve campaign creation flow (Base Reward
// x Campaign Multiplier, server-computed rate, and MLPTS escrow) and the
// campaign submission anti-abuse limits (max completions/cooldown/daily cap).
const request = require('supertest');
const express = require('express');
const jwt = require('jsonwebtoken');

jest.mock('../models/user', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  findOneAndUpdate: jest.fn(),
  // routes/mines.js resolves the wallet to sync through the model's
  // decryptUserPii() static (GATE 61 on campaign funding and on the
  // submission reward). Identity here is faithful: the fixtures carry plain
  // walletAddress values, which is exactly what the real static yields.
  decryptUserPii: jest.fn((user) => user ?? {}),
}));
jest.mock('../models/TaskSubmission', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  // The rolling-24h platform cap in checkCampaignAbuseLimits() is computed by
  // aggregation, so the abuse check needs this to exist even when a test does
  // not care about the cap.
  aggregate: jest.fn(),
}));
jest.mock('../models/Campaign', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  findByIdAndUpdate: jest.fn(),
}));
jest.mock('../models/WalletTransaction', () => ({ find: jest.fn(), create: jest.fn() }));
// requireVerifiedKyc falls through to the KYC document whenever kycLevel < 2.
// Doubled so 'no submission on record' reads as unverified (403) rather than as
// an unreachable database (503, kyc_check_unavailable).
jest.mock('../models/kyc', () => ({
  findOne: jest.fn(() => ({
    select: jest.fn(() => ({
      sort: jest.fn(() => ({ lean: jest.fn().mockResolvedValue(null) })),
    })),
  })),
}));
jest.mock('../services/minesReviewService', () => ({ autoAssignReviewers: jest.fn() }));
// Both flows debit/credit Mallpoints and then sync the on-chain
// MallPointAccount. Left real, that service reaches for the chain and the
// wallet models; its own behavior is covered by mallpointsService tests.
jest.mock('../services/mallpointsService', () => ({
  syncMallPointAccount: jest.fn().mockResolvedValue(undefined),
  requireWalletAddress: jest.fn(),
}));

jest.mock('../middleware/authCache', () => ({
  getCachedUser: jest.fn().mockResolvedValue(null),
  setCachedUser: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../middleware/tokenDenylist', () => ({
  isRevoked: jest.fn().mockResolvedValue(false),
}));

jest.mock('../utils/activityTracker', () => ({
  markActiveToday: jest.fn(),
}));

// mongoose.startSession()/withTransaction is real transaction machinery that
// needs a live replica set — stub it to just run the callback directly, same
// as this codebase's other session-using route tests do implicitly via mocks.
jest.mock('mongoose', () => {
  const actual = jest.requireActual('mongoose');
  return {
    ...actual,
    startSession: jest.fn().mockResolvedValue({
      withTransaction: async (fn) => fn(),
      endSession: jest.fn(),
    }),
  };
});

const User = require('../models/user');
const TaskSubmission = require('../models/TaskSubmission');
const Campaign = require('../models/Campaign');
const minesRouter = require('../routes/mines');

function authHeader(userId = 'user-1') {
  const token = jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { Authorization: `Bearer ${token}` };
}

// Mimics Mongoose Query chaining: .session()/.sort()/.lean() can be called
// in any order and the whole thing is awaitable at any point. The
// submission route now wraps the abuse check + create in a transaction, so
// every query it issues gets a `.session(session)` call in the chain.
function chainable(resolvedValue) {
  const node = {
    session: jest.fn(() => node),
    sort: jest.fn(() => node),
    lean: jest.fn().mockResolvedValue(resolvedValue),
    then: (onFulfilled, onRejected) => Promise.resolve(resolvedValue).then(onFulfilled, onRejected),
    catch: (onRejected) => Promise.resolve(resolvedValue).catch(onRejected),
  };
  return node;
}

describe('POST /api/mines/campaigns/create', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/mines', minesRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    // kycLevel: 2 is what the admin approval path writes, and it is the whole
    // basis of the transaction gate in middleware/requireKyc.js — creating a
    // campaign escrows budget_mlpts out of the creator's balance, so the route
    // now refuses an unverified account before it ever reaches the handler
    // below. The fixtures here are about rate math and the abuse limits, so
    // they carry a verified account; 'blocks an unverified creator' covers the
    // gate itself.
    User.findById.mockReturnValue({
      select: jest.fn().mockResolvedValue({
        _id: 'user-1', email: 'test@example.com', role: 'user', kycLevel: 2,
      }),
    });
  });

  test('rejects an unknown platform', async () => {
    const res = await request(app)
      .post('/api/mines/campaigns/create')
      .set(authHeader())
      .send({ platform: 'myspace', activity_type: 'poke', content_link: 'https://x.com', budget_mlpts: 10 });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/unknown platform/);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('rejects a budget too small to cover one completion', async () => {
    // instagram follow base rate = 3 MLPTS
    const res = await request(app)
      .post('/api/mines/campaigns/create')
      .set(authHeader())
      .send({ platform: 'instagram', activity_type: 'follow', content_link: 'https://instagram.com/x', budget_mlpts: 1 });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/must cover at least one completion/);
  });

  test('computes rate_per_task as Base x clamped Multiplier and escrows the budget', async () => {
    User.findOneAndUpdate.mockResolvedValue({ _id: 'user-1', mlpts_balance: 90, mlpts_purchased_balance: 90, walletAddress: 'mall1creator' });
    Campaign.create.mockResolvedValue([{ _id: 'camp-1', rate_per_task: 15, budget_remaining: 100 }]);

    const res = await request(app)
      .post('/api/mines/campaigns/create')
      .set(authHeader())
      .send({
        platform: 'instagram',
        activity_type: 'follow', // base 3 MLPTS
        content_link: 'https://instagram.com/x',
        description: 'Follow our page',
        directive: 'Follow and turn on notifications',
        multiplier: 999, // clamps to 5x -> 3 * 5 = 15
        budget_mlpts: 100,
      });

    expect(res.status).toBe(200);
    // Campaign creation spends the purchased bucket only, atomically.
    expect(User.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'user-1', mlpts_purchased_balance: { $gte: 100 } },
      { $inc: { mlpts_balance: -100, mlpts_purchased_balance: -100 } },
      expect.objectContaining({ new: true })
    );
    const { syncMallPointAccount } = require('../services/mallpointsService');
    expect(syncMallPointAccount).toHaveBeenCalledWith(
      'mall1creator',
      -100,
      expect.anything(),
      expect.objectContaining({ flow: 'mines_campaign_create', bucket: 'purchased' })
    );
    const createArg = Campaign.create.mock.calls[0][0][0];
    expect(createArg.rate_per_task).toBe(15);
    expect(createArg.multiplier).toBe(5);
    expect(createArg.content_link).toBe('https://instagram.com/x');
    expect(createArg.directive).toBe('Follow and turn on notifications');
  });

  test('rejects with a specific message when the creator has insufficient purchased Mallpoints', async () => {
    User.findOneAndUpdate.mockResolvedValue(null); // atomic balance check failed

    const res = await request(app)
      .post('/api/mines/campaigns/create')
      .set(authHeader())
      .send({ platform: 'instagram', activity_type: 'follow', content_link: 'https://instagram.com/x', budget_mlpts: 100 });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/insufficient purchased Mallpoints/);
    expect(Campaign.create).not.toHaveBeenCalled();
  });

  test('refuses to fund a campaign with earned (unpurchased) Mallpoints', async () => {
    // In-memory balances: lots of earned points, nothing purchased. The route
    // must not touch either balance — earned points are for converting.
    const balances = { mlpts_balance: 500, mlpts_purchased_balance: 0 };
    User.findOneAndUpdate.mockImplementationOnce(async (filter, update) => {
      const required = filter.mlpts_purchased_balance?.$gte;
      if (required !== undefined && (balances.mlpts_purchased_balance || 0) < required) return null;
      balances.mlpts_balance += update.$inc.mlpts_balance;
      balances.mlpts_purchased_balance += update.$inc.mlpts_purchased_balance;
      return { _id: 'user-1', ...balances, walletAddress: 'mall1creator' };
    });

    const res = await request(app)
      .post('/api/mines/campaigns/create')
      .set(authHeader())
      .send({ platform: 'instagram', activity_type: 'follow', content_link: 'https://instagram.com/x', budget_mlpts: 100 });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/purchased Mallpoints/);
    expect(balances).toEqual({ mlpts_balance: 500, mlpts_purchased_balance: 0 });
    expect(Campaign.create).not.toHaveBeenCalled();
  });

  test('blocks an unverified creator before any balance is touched', async () => {
    // The transaction gate: creating a campaign moves MLPTS, so it needs the
    // same verified identity as a send. The refusal must land before the
    // atomic balance debit, or an unverified account would pay for a campaign
    // it was never allowed to create.
    User.findById.mockReturnValue({
      select: jest.fn().mockResolvedValue({
        _id: 'user-1', email: 'test@example.com', role: 'user', kycLevel: 1,
      }),
    });
    User.findOneAndUpdate.mockResolvedValue({ _id: 'user-1', mlpts_balance: 90, walletAddress: 'mall1creator' });

    const res = await request(app)
      .post('/api/mines/campaigns/create')
      .set(authHeader())
      .send({ platform: 'instagram', activity_type: 'follow', content_link: 'https://instagram.com/x', budget_mlpts: 10 });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('kyc_verification_required');
    expect(res.body.verdict).toBe('not_submitted');
    expect(res.body.next).toBe('/kyc');
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
    expect(Campaign.create).not.toHaveBeenCalled();
  });
});

describe('POST /api/mines/submissions — campaign anti-abuse limits', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/mines', minesRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    // User.findById serves two call sites on this route: minesAuth's
    // `.select('-password')` (awaitable) and the creator-eligibility gate's
    // `.select('banned creator_level role').lean()`. chainable() is both
    // awaitable and .lean()-able, and the projection decides which account
    // comes back — 'creator-1' is the campaign's owner from the fixtures.
    User.findById.mockImplementation((id) => ({
      select: jest.fn(() => chainable(String(id) === 'creator-1'
        ? { _id: 'creator-1', role: 'creator', creator_level: 1, banned: false }
        : { _id: 'user-1', email: 'test@example.com', role: 'user' })),
    }));
    // Default the rolling-24h platform-cap aggregate to "nothing earned yet"
    // so each test below is only exercising the limit named in its title.
    TaskSubmission.aggregate.mockReturnValue(chainable([]));
  });

  test('rejects once the user hits max_completions_per_user for the campaign', async () => {
    Campaign.findById.mockReturnValue(chainable({
      _id: 'camp-1', creator_id: 'creator-1', status: 'active', budget_remaining: 50,
      max_completions_per_user: 1, cooldown_seconds: 3600, rate_per_task: 5, platform: 'instagram',
    }));
    TaskSubmission.find.mockReturnValue(chainable([{ _id: 'sub-1', created_at: new Date(), status: 'approved' }]));

    const res = await request(app)
      .post('/api/mines/submissions')
      .set(authHeader())
      .send({ campaign_id: 'camp-1', proof_url: 'https://proof' });

    expect(res.status).toBe(429);
    expect(res.body.error).toMatch(/already reached the limit/);
    expect(TaskSubmission.create).not.toHaveBeenCalled();
  });

  test('rejects a resubmission before the cooldown elapses', async () => {
    Campaign.findById.mockReturnValue(chainable({
      _id: 'camp-1', creator_id: 'creator-1', status: 'active', budget_remaining: 50,
      max_completions_per_user: 5, cooldown_seconds: 3600, rate_per_task: 5, platform: 'instagram',
    }));
    TaskSubmission.find.mockReturnValue(chainable([{ _id: 'sub-1', created_at: new Date(), status: 'approved' }]));

    const res = await request(app)
      .post('/api/mines/submissions')
      .set(authHeader())
      .send({ campaign_id: 'camp-1', proof_url: 'https://proof' });

    expect(res.status).toBe(429);
    expect(res.body.error).toMatch(/wait \d+s/);
  });

  test('allows a fresh submission to a campaign the user has never submitted to', async () => {
    Campaign.findById.mockReturnValue(chainable({
      _id: 'camp-1', creator_id: 'creator-1', status: 'active', budget_remaining: 50,
      max_completions_per_user: 1, cooldown_seconds: 3600, rate_per_task: 5, platform: 'instagram',
    }));
    TaskSubmission.find.mockReturnValue(chainable([]));
    TaskSubmission.create.mockResolvedValue([{ _id: 'new-sub', campaign_id: 'camp-1' }]);

    const res = await request(app)
      .post('/api/mines/submissions')
      .set(authHeader())
      .send({ campaign_id: 'camp-1', proof_url: 'https://proof' });

    expect(res.status).toBe(200);
    expect(TaskSubmission.create).toHaveBeenCalledWith(
      [expect.objectContaining({ campaign_id: 'camp-1' })],
      expect.objectContaining({ session: expect.anything() })
    );
  });

  test('a submission with no campaign_id is rejected — Mines is campaign-bound', async () => {
    // This used to assert that "non-campaign submissions skip abuse checks
    // entirely". POST /submissions now requires campaign_id up front (and
    // validates the campaign, its creator and the task-link open before the
    // abuse check runs), so a campaign-less body never reaches create.
    TaskSubmission.create.mockResolvedValue([{ _id: 'new-sub' }]);

    const res = await request(app)
      .post('/api/mines/submissions')
      .set(authHeader())
      .send({ title: 'general mines task', proof_url: 'https://proof' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/campaign_id is required/);
    expect(Campaign.findById).not.toHaveBeenCalled();
    expect(TaskSubmission.create).not.toHaveBeenCalled();
  });

  test('submitting proof stays open to an unverified account — earning is not spending', async () => {
    // The identity rule gates transactions, not rewards: a submission credits
    // the submitter, so an account with no reviewed documents must still get
    // past the gate and into the handler. Campaign-less id 400s on its own
    // check, which is only reachable if the gate let it through.
    Campaign.findById.mockReturnValue(chainable(null));

    const res = await request(app)
      .post('/api/mines/submissions')
      .set(authHeader())
      .send({ campaign_id: 'camp-missing', proof_url: 'https://proof' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/campaign not found/);
    expect(res.body.error).not.toBe('kyc_verification_required');
  });
});
