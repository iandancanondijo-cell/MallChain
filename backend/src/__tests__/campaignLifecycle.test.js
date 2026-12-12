// The Mines lifecycle rules: what "still available" means, what happens when
// a payout finally drains a campaign's budget, and how an abandoned open is
// retired. The three doors that debit a campaign (admin approve, reviewer
// settle, and the participant's own submission gate) have to agree with the
// lists and with POST /open, or a participant spends their single open on a
// task that can never be paid.
const request = require('supertest');
const express = require('express');
const jwt = require('jsonwebtoken');

jest.mock('../models/user', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndUpdate: jest.fn(),
  decryptUserPii: jest.fn((user) => user ?? {}),
}));
jest.mock('../models/TaskSubmission', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndUpdate: jest.fn(),
  create: jest.fn(),
  aggregate: jest.fn(),
  distinct: jest.fn(),
}));
jest.mock('../models/Campaign', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndUpdate: jest.fn(),
  create: jest.fn(),
}));
jest.mock('../models/CampaignOpen', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn(),
  countDocuments: jest.fn(),
  distinct: jest.fn(),
  create: jest.fn(),
}));
jest.mock('../models/CampaignImpression', () => ({ bulkWrite: jest.fn().mockResolvedValue({}) }));
jest.mock('../models/WalletTransaction', () => ({ find: jest.fn(), create: jest.fn() }));
jest.mock('../models/IdempotencyKey', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  create: jest.fn(),
}));
jest.mock('../services/minesReviewService', () => ({
  autoAssignReviewers: jest.fn(),
  checkAndResolve: jest.fn(),
}));
jest.mock('../services/mallpointsService', () => ({
  syncMallPointAccount: jest.fn().mockResolvedValue(undefined),
  requireWalletAddress: jest.fn(),
}));
jest.mock('../services/activityEvents', () => ({
  emitProofSubmitted: jest.fn().mockResolvedValue(undefined),
  emitProofApproved: jest.fn().mockResolvedValue(undefined),
  emitProofRejected: jest.fn().mockResolvedValue(undefined),
  emitMlptsEarned: jest.fn().mockResolvedValue(undefined),
  emitNewLogin: jest.fn().mockResolvedValue(undefined),
  emitAccountCreated: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/auditChainService', () => ({
  appendAuditEvent: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/notify', () => ({
  notify: jest.fn(),
  notifyUser: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/sessionRegistry', () => ({
  touch: jest.fn(),
  recordIssuedSession: jest.fn(),
  recordFailedLoginAttempt: jest.fn(),
  endSessionByJti: jest.fn(),
  endOtherSessions: jest.fn(),
  endAllSessions: jest.fn(),
}));
jest.mock('../middleware/authCache', () => ({
  getCachedUser: jest.fn().mockResolvedValue(null),
  setCachedUser: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../middleware/tokenDenylist', () => ({
  isRevoked: jest.fn().mockResolvedValue(false),
}));
jest.mock('../utils/activityTracker', () => ({ markActiveToday: jest.fn() }));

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
const CampaignOpen = require('../models/CampaignOpen');
const IdempotencyKey = require('../models/IdempotencyKey');
const WalletTransaction = require('../models/WalletTransaction');
const { notifyUser } = require('../services/notify');
const lifecycle = require('../services/campaignLifecycle');
const minesRouter = require('../routes/mines');

function chain(value) {
  const node = {
    select: jest.fn(() => node),
    session: jest.fn(() => node),
    sort: jest.fn(() => node),
    limit: jest.fn(() => node),
    lean: jest.fn().mockResolvedValue(value),
    then: (onFulfilled, onRejected) => Promise.resolve(value).then(onFulfilled, onRejected),
    catch: (onRejected) => Promise.resolve(value).catch(onRejected),
  };
  return node;
}

function authHeader(userId = 'user-1') {
  return { Authorization: `Bearer ${jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '1h' })}` };
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/mines', minesRouter);
  return app;
}

const OPEN_ID = '64b7f0c2a1b2c3d4e5f60718';

// requireAuth reads the caller from the User model; every route test below
// needs a live-looking account behind the bearer token.
beforeEach(() => {
  User.findById.mockImplementation(() => chain({
    _id: 'user-1', role: 'user', banned: false, creator_level: 2, walletAddress: 'mall1user',
  }));
});

describe('campaignLifecycle.isFundable', () => {
  test('requires the remainder to cover one reward, not merely be positive', () => {
    expect(lifecycle.isFundable({ status: 'active', budget_remaining: 10, rate_per_task: 5 })).toBe(true);
    expect(lifecycle.isFundable({ status: 'active', budget_remaining: 5, rate_per_task: 5 })).toBe(true);
    // The old rule (budget_remaining > 0) called this available and then could
    // not pay it.
    expect(lifecycle.isFundable({ status: 'active', budget_remaining: 4.99, rate_per_task: 5 })).toBe(false);
    expect(lifecycle.isFundable({ status: 'active', budget_remaining: 0, rate_per_task: 5 })).toBe(false);
  });

  test('a paused/completed campaign is never offered, whatever its budget', () => {
    expect(lifecycle.isFundable({ status: 'paused', budget_remaining: 100, rate_per_task: 5 })).toBe(false);
    expect(lifecycle.isFundable({ status: 'completed', budget_remaining: 100, rate_per_task: 5 })).toBe(false);
  });

  test('a zero rate conserves nothing; a broken rate or budget is not offered', () => {
    expect(lifecycle.isFundable({ status: 'active', budget_remaining: 0, rate_per_task: 0 })).toBe(true);
    expect(lifecycle.isFundable({ status: 'active', budget_remaining: 10, rate_per_task: 'nonsense' })).toBe(false);
    expect(lifecycle.isFundable({ status: 'active', rate_per_task: 5 })).toBe(false);
    expect(lifecycle.isFundable(null)).toBe(false);
  });

  test('fundableFilter is the same rule expressed as a query', () => {
    const q = lifecycle.fundableFilter({ creator_id: 'creator-1' });
    expect(q.status).toBe('active');
    expect(q.creator_id).toBe('creator-1');
    expect(q.$expr).toEqual({
      $gte: [
        { $ifNull: ['$budget_remaining', 0] },
        { $ifNull: ['$rate_per_task', 0] },
      ],
    });
  });
});

describe('campaignLifecycle.performanceSummary', () => {
  test('counts completions against the funded budget, and spend against the total', () => {
    const s = lifecycle.performanceSummary({
      _id: 'camp-1', title: 'X', status: 'active', rate_per_task: 5, budget_total: 50, budget_remaining: 15, completions_count: 7,
    });
    expect(s.expected_completions).toBe(10);
    expect(s.completions_count).toBe(7);
    expect(s.spent_mlpts).toBe(35);
    expect(s.budget_remaining).toBe(15);
    expect(s.exhausted).toBe(false);
  });

  test('a legacy row with no funded total reports unknown, not a guessed expectation', () => {
    const s = lifecycle.performanceSummary({
      _id: 'camp-1', title: 'X', status: 'active', rate_per_task: 5, budget_remaining: 2, completions_count: 3,
    });
    expect(s.expected_completions).toBeNull();
    expect(s.spent_mlpts).toBeNull();
    expect(s.exhausted).toBe(true);
  });
});

describe('campaignLifecycle.completeIfExhausted', () => {
  beforeEach(() => jest.clearAllMocks());

  test('leaves a still-fundable campaign alone', async () => {
    Campaign.findById.mockImplementation(() => chain({ _id: 'camp-1', status: 'active', budget_remaining: 50, rate_per_task: 5 }));
    expect(await lifecycle.completeIfExhausted('camp-1', null)).toBeNull();
    expect(Campaign.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('claims the one-time exhaustion notice when the budget drops below a reward', async () => {
    Campaign.findById.mockImplementation(() => chain({ _id: 'camp-1', status: 'active', budget_remaining: 2, rate_per_task: 5 }));
    Campaign.findOneAndUpdate.mockImplementation(() => chain({ _id: 'camp-1', status: 'active', budget_remaining: 2, rate_per_task: 5, creator_id: 'creator-1' }));

    const claimed = await lifecycle.completeIfExhausted('camp-1', null);
    expect(claimed).toMatchObject({ _id: 'camp-1', creator_id: 'creator-1' });
    // The claim is the filter: only a row that has not been announced yet.
    expect(Campaign.findOneAndUpdate.mock.calls[0][0]).toEqual({ _id: 'camp-1', exhausted_notified_at: null });
  });

  test('does not announce the same exhaustion twice', async () => {
    Campaign.findById.mockImplementation(() => chain({ _id: 'camp-1', status: 'active', budget_remaining: 0, rate_per_task: 5, exhausted_notified_at: new Date() }));
    expect(await lifecycle.completeIfExhausted('camp-1', null)).toBeNull();
    expect(Campaign.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('losing the claim race returns nothing', async () => {
    Campaign.findById.mockImplementation(() => chain({ _id: 'camp-1', status: 'active', budget_remaining: 0, rate_per_task: 5 }));
    Campaign.findOneAndUpdate.mockImplementation(() => chain(null));
    expect(await lifecycle.completeIfExhausted('camp-1', null)).toBeNull();
  });
});

describe('campaignLifecycle.announceExhaustion', () => {
  beforeEach(() => jest.clearAllMocks());

  test('tells the owner how the campaign performed against what they funded', async () => {
    User.findById.mockImplementation(() => chain({ _id: 'creator-1', email: 'owner@example.test' }));
    await lifecycle.announceExhaustion({
      _id: 'camp-1', creator_id: 'creator-1', title: 'Instagram likes', rate_per_task: 5,
      budget_total: 50, budget_remaining: 2, completions_count: 9,
    });
    expect(notifyUser).toHaveBeenCalledTimes(1);
    const [owner, payload] = notifyUser.mock.calls[0];
    expect(owner._id).toBe('creator-1');
    expect(payload.category).toBe('campaigns');
    expect(payload.title).toMatch(/run out of budget/i);
    expect(payload.body).toContain('9 of the 10');
    expect(payload.body).toContain('48 of 50 MLPTS');
    expect(payload.data).toMatchObject({ campaign_id: 'camp-1', completions: 9, expected_completions: 10 });
  });

  test('a missing owner is not an error', async () => {
    User.findById.mockImplementation(() => chain(null));
    await lifecycle.announceExhaustion({ _id: 'camp-1', creator_id: 'creator-1', title: 'X', rate_per_task: 5 });
    expect(notifyUser).not.toHaveBeenCalled();
  });
});

describe('GET /api/mines/campaigns/available — exhausted campaigns vanish', () => {
  const app = buildApp();

  beforeEach(() => {
    jest.clearAllMocks();
    Campaign.find.mockImplementation(() => chain([{
      _id: 'camp-1', creator_id: 'creator-1', title: 'X', rate_per_task: 5,
      budget_remaining: 20, max_completions_per_user: 1, content_link: 'https://example.test/x',
    }]));
    CampaignOpen.distinct.mockResolvedValue([]);
    TaskSubmission.distinct.mockResolvedValue([]);
  });

  test('asks the database for fundable rows, not merely non-zero budgets', async () => {
    const res = await request(app).get('/api/mines/campaigns/available').set(authHeader());
    expect(res.status).toBe(200);
    const query = Campaign.find.mock.calls[0][0];
    expect(query.status).toBe('active');
    expect(query.$expr).toBeDefined();
    // The campaigns the offer is built on never carry the task address.
    expect(res.body.data.campaigns[0].content_link).toBeUndefined();
  });
});

describe('POST /api/mines/opens/:id/forfeit', () => {
  const app = buildApp();

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('closes a waiting open without paying anything', async () => {
    CampaignOpen.findOne.mockImplementation(() => chain({ _id: OPEN_ID, campaign_id: 'camp-1', slot: 1, status: 'awaiting_proof' }));
    CampaignOpen.findOneAndUpdate.mockImplementation(() => chain({ _id: OPEN_ID, campaign_id: 'camp-1', slot: 1, status: 'forfeited' }));

    const res = await request(app).post(`/api/mines/opens/${OPEN_ID}/forfeit`).set(authHeader()).send({});

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ forfeited: true, slot: 1 });
    const [filter, update] = CampaignOpen.findOneAndUpdate.mock.calls[0];
    // Only an open that is still waiting can be closed; a filed proof is with review.
    expect(filter).toMatchObject({ _id: OPEN_ID, status: 'awaiting_proof' });
    expect(update.$set).toMatchObject({ status: 'forfeited' });
    expect(WalletTransaction.create).not.toHaveBeenCalled();
  });

  test('refuses an open that already has a screenshot filed', async () => {
    CampaignOpen.findOne.mockImplementation(() => chain({ _id: OPEN_ID, slot: 1, status: 'proof_submitted' }));
    const res = await request(app).post(`/api/mines/opens/${OPEN_ID}/forfeit`).set(authHeader()).send({});
    expect(res.status).toBe(409);
    expect(CampaignOpen.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('an open belonging to someone else is a 404, not a close', async () => {
    CampaignOpen.findOne.mockImplementation(() => chain(null));
    const res = await request(app).post(`/api/mines/opens/${OPEN_ID}/forfeit`).set(authHeader()).send({});
    expect(res.status).toBe(404);
  });

  test('a non-ObjectId id is rejected before any lookup', async () => {
    const res = await request(app).post('/api/mines/opens/not-an-id/forfeit').set(authHeader()).send({});
    expect(res.status).toBe(400);
    expect(CampaignOpen.findOne).not.toHaveBeenCalled();
  });
});

describe('POST /api/mines/submissions — an exhausted campaign refuses before the open is consumed', () => {
  const app = buildApp();

  beforeEach(() => {
    jest.clearAllMocks();
    Campaign.findById.mockImplementation(() => chain({
      _id: 'camp-1', creator_id: 'creator-1', status: 'active', budget_remaining: 4, rate_per_task: 5,
      content_link: 'https://example.test/p', max_completions_per_user: 1,
    }));
  });

  test('answers 409 with the remedy and creates nothing', async () => {
    const res = await request(app)
      .post('/api/mines/submissions')
      .set(authHeader())
      .send({ campaign_id: 'camp-1', proof_url: 'user-1-proof.png' });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/can no longer pay/i);
    expect(CampaignOpen.findOneAndUpdate).not.toHaveBeenCalled();
    expect(TaskSubmission.create).not.toHaveBeenCalled();
    expect(WalletTransaction.create).not.toHaveBeenCalled();
  });
});

describe('admin approve — the debit that empties a campaign notifies its owner once', () => {
  const app = buildApp();
  const openCampaign = {
    _id: 'camp-1', creator_id: 'creator-1', title: 'Instagram likes', status: 'active',
    budget_remaining: 5, budget_total: 45, rate_per_task: 5, completions_count: 7,
  };
  // Stands in for the $inc: reads before the debit see 5 left, the re-read that
  // completeIfExhausted makes sees 0.
  let debited;

  beforeEach(() => {
    jest.clearAllMocks();
    debited = false;
    const sub = { _id: 'sub-1', miner_id: 'user-1', status: 'manual_review', campaign_id: 'camp-1', reward_currency: 'MLPTS' };
    TaskSubmission.findById.mockImplementation(() => chain(sub));
    TaskSubmission.findOneAndUpdate.mockImplementation(() => chain({ ...sub, status: 'auto_approved', assignment_status: 'approved' }));
    Campaign.findById.mockImplementation(() => chain(debited ? { ...openCampaign, budget_remaining: 0 } : openCampaign));
    Campaign.findByIdAndUpdate.mockImplementation(() => { debited = true; return chain({}); });
    // After the $inc the budget is 0 — under one reward.
    Campaign.findOneAndUpdate.mockImplementation(() => chain({
      ...openCampaign, budget_remaining: 0, completions_count: 8, exhausted_notified_at: new Date(),
    }));
    User.findById.mockImplementation((id) => chain({
      _id: id, role: 'admin', banned: false, walletAddress: 'mall1miner', email: 'x@example.test',
    }));
    User.findByIdAndUpdate.mockImplementation(() => chain({}));
    WalletTransaction.create.mockResolvedValue([{}]);
    IdempotencyKey.findOne.mockImplementation(() => chain(null));
    IdempotencyKey.findOneAndUpdate.mockResolvedValue({});
    IdempotencyKey.create.mockResolvedValue({});
  });

  test('pays, then announces the exhaustion with performance versus expectation', async () => {
    const res = await request(app)
      .post('/api/mines/submissions/sub-1/approve')
      .set(authHeader('admin-1'))
      .set('Idempotency-Key', 'approve-exhaust-1')
      .send({});

    expect(res.status).toBe(200);
    expect(WalletTransaction.create).toHaveBeenCalled();
    // The claim was attempted with the one-time filter.
    expect(Campaign.findOneAndUpdate.mock.calls[0][0]).toEqual({ _id: 'camp-1', exhausted_notified_at: null });

    // Fire-and-forget: let the announcement settle.
    await new Promise((resolve) => setImmediate(resolve));
    expect(notifyUser).toHaveBeenCalledTimes(1);
    expect(notifyUser.mock.calls[0][1]).toMatchObject({ category: 'campaigns' });
    expect(notifyUser.mock.calls[0][1].body).toContain('8 of the 9');
  });
});
