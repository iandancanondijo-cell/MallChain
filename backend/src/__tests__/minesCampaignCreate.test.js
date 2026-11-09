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
  // mines.js reads the actor's decrypted email for the campaign-creator
  // authorization check and the audit entry; without this the handler threw
  // "User.decryptUserPii is not a function" before reaching any assertion.
  decryptUserPii: jest.fn((u) => u),
}));
jest.mock('../models/TaskSubmission', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
}));
jest.mock('../models/Campaign', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  findByIdAndUpdate: jest.fn(),
}));
jest.mock('../models/WalletTransaction', () => ({ find: jest.fn(), create: jest.fn() }));
jest.mock('../services/minesReviewService', () => ({ autoAssignReviewers: jest.fn() }));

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

// The valid-task enforcement in /submissions reads the campaign creator as
// `User.findById(campaign.creator_id).select('banned creator_level role').lean()`,
// so the mock has to keep working whether a caller awaits the projection or
// chains `.lean()` onto it. It also has to answer for the *submitter*'s id,
// because requireAuth loads that row first — keying on the id keeps a "banned
// campaign creator" fixture from tripping the login ban check instead.
function creatorLookup(creatorRow, actorRow = { _id: 'user-1', role: 'user', banned: false }) {
  User.findById.mockImplementation((id) => {
    const row = String(id) === String(creatorRow._id) ? creatorRow : actorRow;
    return {
      select: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(row),
        then: (onFulfilled, onRejected) => Promise.resolve(row).then(onFulfilled, onRejected),
        catch: (onRejected) => Promise.resolve(row).catch(onRejected),
      }),
      then: (onFulfilled, onRejected) => Promise.resolve(row).then(onFulfilled, onRejected),
      catch: (onRejected) => Promise.resolve(row).catch(onRejected),
    };
  });
}

// The default creator every anti-abuse test inherits: an ordinary user who is
// still authorized to run campaigns.
const AUTHORIZED_CREATOR = {
  _id: 'creator-1', email: 'creator@example.com', role: 'user', creator_level: 1, banned: false,
};

describe('POST /api/mines/campaigns/create', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/mines', minesRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    User.findById.mockReturnValue({
      select: jest.fn().mockResolvedValue({ _id: 'user-1', email: 'test@example.com', role: 'user' }),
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
    User.findOneAndUpdate.mockResolvedValue({ _id: 'user-1', mlpts_balance: 90 });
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
    expect(User.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'user-1', mlpts_balance: { $gte: 100 } },
      { $inc: { mlpts_balance: -100 } },
      expect.objectContaining({ new: true })
    );
    const createArg = Campaign.create.mock.calls[0][0][0];
    expect(createArg.rate_per_task).toBe(15);
    expect(createArg.multiplier).toBe(5);
    expect(createArg.content_link).toBe('https://instagram.com/x');
    expect(createArg.directive).toBe('Follow and turn on notifications');
  });

  test('rejects with a specific message when the creator has insufficient Mallpoints', async () => {
    User.findOneAndUpdate.mockResolvedValue(null); // atomic balance check failed

    const res = await request(app)
      .post('/api/mines/campaigns/create')
      .set(authHeader())
      .send({ platform: 'instagram', activity_type: 'follow', content_link: 'https://instagram.com/x', budget_mlpts: 100 });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/insufficient Mallpoints balance/);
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
    // /submissions now runs valid-task enforcement before the abuse check: it
    // loads the campaign's creator and refuses campaigns whose owner is banned
    // or has fallen below creator_level 1. The fixtures below carry
    // creator_id: 'creator-1', so this is the row that lookup resolves to — an
    // ordinary (non-admin) user who is still an authorized creator.
    creatorLookup(AUTHORIZED_CREATOR);
  });

  test('rejects once the user hits max_completions_per_user for the campaign', async () => {
    Campaign.findById.mockReturnValue(chainable({
      _id: 'camp-1', status: 'active', budget_remaining: 50, max_completions_per_user: 1,
      cooldown_seconds: 3600, rate_per_task: 5, platform: 'instagram', creator_id: 'creator-1',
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
      _id: 'camp-1', status: 'active', budget_remaining: 50, max_completions_per_user: 5,
      cooldown_seconds: 3600, rate_per_task: 5, platform: 'instagram', creator_id: 'creator-1',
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
      _id: 'camp-1', status: 'active', budget_remaining: 50, max_completions_per_user: 1,
      cooldown_seconds: 3600, rate_per_task: 5, platform: 'instagram', creator_id: 'creator-1',
    }));
    TaskSubmission.find.mockReturnValue(chainable([]));
    TaskSubmission.aggregate = jest.fn().mockReturnValue(chainable([]));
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

  test('refuses a submission that names no campaign', async () => {
    // General Mines tasks predate the campaign model; /submissions now
    // requires a campaign_id so every rewarded submission has a verifiable
    // origin (active campaign + authorized creator) before the abuse check
    // and the create ever run.
    const res = await request(app)
      .post('/api/mines/submissions')
      .set(authHeader())
      .send({ title: 'general mines task', proof_url: 'https://proof' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/campaign_id is required/);
    expect(Campaign.findById).not.toHaveBeenCalled();
    expect(TaskSubmission.create).not.toHaveBeenCalled();
  });

  test('refuses a campaign whose creator is banned', async () => {
    Campaign.findById.mockReturnValue(chainable({
      _id: 'camp-1', status: 'active', budget_remaining: 50, max_completions_per_user: 5,
      cooldown_seconds: 3600, rate_per_task: 5, platform: 'instagram', creator_id: 'creator-1',
    }));
    creatorLookup({ _id: 'creator-1', role: 'user', creator_level: 3, banned: true });

    const res = await request(app)
      .post('/api/mines/submissions')
      .set(authHeader())
      .send({ campaign_id: 'camp-1', proof_url: 'https://proof' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/creator is banned/);
    expect(TaskSubmission.create).not.toHaveBeenCalled();
  });

  test('refuses a campaign whose creator fell below creator_level 1', async () => {
    Campaign.findById.mockReturnValue(chainable({
      _id: 'camp-1', status: 'active', budget_remaining: 50, max_completions_per_user: 5,
      cooldown_seconds: 3600, rate_per_task: 5, platform: 'instagram', creator_id: 'creator-1',
    }));
    creatorLookup({ _id: 'creator-1', role: 'user', creator_level: 0, banned: false });

    const res = await request(app)
      .post('/api/mines/submissions')
      .set(authHeader())
      .send({ campaign_id: 'camp-1', proof_url: 'https://proof' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/no longer authorized/);
    expect(TaskSubmission.create).not.toHaveBeenCalled();
  });

  test('admin-created campaigns skip the creator_level check', async () => {
    Campaign.findById.mockReturnValue(chainable({
      _id: 'camp-1', status: 'active', budget_remaining: 50, max_completions_per_user: 1,
      cooldown_seconds: 3600, rate_per_task: 5, platform: 'instagram', creator_id: 'creator-1',
    }));
    creatorLookup({ _id: 'creator-1', role: 'admin', creator_level: 0, banned: false });
    TaskSubmission.find.mockReturnValue(chainable([]));
    TaskSubmission.aggregate = jest.fn().mockReturnValue(chainable([]));
    TaskSubmission.create.mockResolvedValue([{ _id: 'new-sub', campaign_id: 'camp-1' }]);

    const res = await request(app)
      .post('/api/mines/submissions')
      .set(authHeader())
      .send({ campaign_id: 'camp-1', proof_url: 'https://proof' });

    expect(res.status).toBe(200);
    expect(TaskSubmission.create).toHaveBeenCalled();
  });
});
