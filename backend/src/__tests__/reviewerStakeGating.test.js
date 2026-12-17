/**
 * Who may hold a reviewer seat, and for how long.
 *
 * POST /reviewer/stake is where a seat is bought, so it is where the platform's
 * approval has to be checked: staking locks the caller's own MLPTS, and until
 * this gate an unapproved account could fund a bond it would never be assigned
 * work from and wait weeks to notice. The same route now refuses an account
 * inside its restake cooldown, and stamps the 19-day term the seat expires on.
 *
 * ValidatorApplication is stubbed rather than services/validatorEligibility, so
 * these tests exercise the real two-halves rule (services/validatorEligibility.js)
 * rather than a caricature of it.
 */
const request = require('supertest');
const express = require('express');
const jwt = require('jsonwebtoken');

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

jest.mock('../models/user', () => ({
  findOneAndUpdate: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  // validatorEligibility resolves applications that predate the userId column
  // through the encrypted wallet address's blind index.
  find: jest.fn(),
  decryptUserPii: jest.fn((user) => user ?? {}),
}));

jest.mock('../models/TaskSubmission', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  countDocuments: jest.fn(),
}));

jest.mock('../models/MinesReviewer', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));

jest.mock('../models/WalletTransaction', () => ({ create: jest.fn() }));
jest.mock('../models/Campaign', () => ({ find: jest.fn(), findById: jest.fn() }));
jest.mock('../models/AuditLog', () => ({ create: jest.fn() }));

// The approval half reads this model directly.
jest.mock('../models/ValidatorApplication', () => ({ find: jest.fn() }));

// The stake/unstake paths move MLPTS through gate 61; their own behaviour is
// covered by mallpointsService tests, and left real it would reach for the chain.
jest.mock('../services/mallpointsService', () => ({
  syncMallPointAccount: jest.fn().mockResolvedValue(undefined),
  requireWalletAddress: jest.fn(),
}));

jest.mock('../services/notify', () => ({
  notify: jest.fn(),
  notifyUser: jest.fn().mockResolvedValue(undefined),
}));

// The rotation policy is the service's, and jobs/reviewerTerm.test.js covers its
// arithmetic against the real module. Inlined here so mounting the router does not
// pull the review service's whole model graph into a route test.
jest.mock('../services/minesReviewService', () => ({
  assignPendingTasks: jest.fn().mockResolvedValue(undefined),
  checkAndResolve: jest.fn(),
  MIN_REVIEWER_STAKE: 50,
  REVIEWERS_PER_TASK: 6,
  REVIEWER_TERM_DAYS: 19,
  REVIEWER_RESTAKE_COOLDOWN_HOURS: 12,
  reviewerTermEndsAt: (from = new Date()) => new Date(from.getTime() + 19 * 24 * 60 * 60 * 1000),
  reviewerRestakeEligibleAt: (from = new Date()) => new Date(from.getTime() + 12 * 60 * 60 * 1000),
  // /reviewer/profile also reports how a seat is paid, and reports it from this
  // module's own figures — the per-reviewer pool unit moves with
  // MINES_REVIEWER_VOTE_REWARD_KES and the MLPTS/KSh oracle, so the stub carries
  // the pair the route reads (0.245 MLPTS at the KSh 2 default) rather than
  // letting a profile request fall over on a missing helper.
  voteRewardMlpts: () => 0.245,
  kesValue: (mlpts) => Math.round(mlpts * 2 * 100) / 100,
}));

const User = require('../models/user');
const TaskSubmission = require('../models/TaskSubmission');
const MinesReviewer = require('../models/MinesReviewer');
const WalletTransaction = require('../models/WalletTransaction');
const ValidatorApplication = require('../models/ValidatorApplication');
const { blindIndex } = require('../utils/fieldEncryption');
const { syncMallPointAccount } = require('../services/mallpointsService');

function chainable(value) {
  const node = {
    select: jest.fn(() => node),
    sort: jest.fn(() => node),
    limit: jest.fn(() => node),
    session: jest.fn(() => node),
    lean: jest.fn().mockResolvedValue(value),
    then: (onF, onR) => Promise.resolve(value).then(onF, onR),
    catch: (onR) => Promise.resolve(value).catch(onR),
  };
  return node;
}

function authHeader(userId = 'reviewer-1') {
  return { Authorization: `Bearer ${jwt.sign({ userId, role: 'user' }, process.env.JWT_SECRET, { expiresIn: '1h' })}` };
}

let app;

beforeAll(() => {
  app = express();
  app.use(express.json());
  app.use('/api/task-assignment', require('../routes/taskAssignment'));
});

beforeEach(() => {
  jest.clearAllMocks();
  // Default: the caller IS an approved validator, because that is the case every
  // other assertion here is isolating.
  ValidatorApplication.find.mockReturnValue(chainable([{ userId: 'reviewer-1', applicantAddress: 'mall1a' }]));
  TaskSubmission.findOne.mockReturnValue(chainable(null));
  MinesReviewer.findOne.mockReturnValue(chainable(null));
  User.findOneAndUpdate.mockResolvedValue({ _id: 'reviewer-1', mlpts_balance: 1000, walletAddress: 'mall1reviewer' });
  User.findById.mockReturnValue(chainable({ _id: 'reviewer-1', walletAddress: 'mall1reviewer' }));
  User.findByIdAndUpdate.mockReturnValue(chainable({}));
  User.find.mockReturnValue(chainable([]));
  WalletTransaction.create.mockResolvedValue([]);
});

/** A seat is only real once the row can be saved: the route works on a document. */
function reviewerDoc(fields = {}) {
  return {
    validator_id: 'reviewer-1',
    stakedAmount: 0,
    minRequiredStake: 50,
    stakeStatus: 'unstaked',
    total_earnings: 0,
    termStartedAt: null,
    termEndsAt: null,
    eligibleAgainAt: null,
    save: jest.fn().mockResolvedValue(true),
    ...fields,
  };
}

describe('POST /reviewer/stake — the approval half', () => {
  test('refuses a seat for an account no admin has approved, and debits nothing', async () => {
    ValidatorApplication.find.mockReturnValue(chainable([]));
    MinesReviewer.findOneAndUpdate.mockResolvedValue(reviewerDoc());

    const res = await request(app)
      .post('/api/task-assignment/reviewer/stake')
      .set(authHeader())
      .send({ amount: 100 });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('validator_approval_required');
    expect(res.body.error).toMatch(/approve/i);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
    expect(syncMallPointAccount).not.toHaveBeenCalled();
  });

  // /reviewer/profile may report an unreadable allow-list as null, because a read
  // that says nothing is harmless. A debit cannot take that liberty: it would lock
  // someone's MLPTS for a role they were never granted.
  test('fails closed when the approval list cannot be read', async () => {
    ValidatorApplication.find.mockImplementation(() => {
      throw new Error('mongo down');
    });

    const res = await request(app)
      .post('/api/task-assignment/reviewer/stake')
      .set(authHeader())
      .send({ amount: 100 });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('approval_list_unavailable');
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('stakes once the application is approved', async () => {
    MinesReviewer.findOneAndUpdate.mockResolvedValue(reviewerDoc());

    const res = await request(app)
      .post('/api/task-assignment/reviewer/stake')
      .set(authHeader())
      .send({ amount: 100 });

    expect(res.status).toBe(200);
    // Stake debits the earned bucket only: the atomic guard is an $expr on
    // mlpts_balance - mlpts_purchased_balance, and purchased points are not
    // touched by the $inc.
    const stakeFilter = User.findOneAndUpdate.mock.calls[0][0];
    expect(stakeFilter).toMatchObject({ _id: 'reviewer-1' });
    expect(stakeFilter.$expr).toBeTruthy();
    expect(User.findOneAndUpdate).toHaveBeenCalledWith(
      stakeFilter,
      { $inc: { mlpts_balance: -100 } },
      expect.any(Object)
    );
  });

  // The approval gate is about becoming a reviewer. An account already holding an
  // active seat that wants a bigger share of the per-task pool is not asking to
  // become anything, and the platform-wide allow-list is allowed to be empty at
  // that moment without stranding a seated reviewer's own bond.
  test('a seated account tops up without being sent back through approval', async () => {
    ValidatorApplication.find.mockReturnValue(chainable([]));
    MinesReviewer.findOne.mockReturnValue(chainable(reviewerDoc({
      stakedAmount: 50,
      stakeStatus: 'active',
      termStartedAt: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000),
      termEndsAt: new Date(Date.now() + 15 * 24 * 60 * 60 * 1000),
    })));
    MinesReviewer.findOneAndUpdate.mockResolvedValue(reviewerDoc({ stakedAmount: 150, stakeStatus: 'active' }));

    const res = await request(app)
      .post('/api/task-assignment/reviewer/stake')
      .set(authHeader())
      .send({ amount: 100 });

    expect(res.status).toBe(200);
    expect(ValidatorApplication.find).not.toHaveBeenCalled();
    expect(User.findOneAndUpdate).toHaveBeenCalled();
  });
});

describe('POST /reviewer/stake — the 12-hour cooldown', () => {
  test('refuses a restake while the previous holder is still cooling down', async () => {
    MinesReviewer.findOne.mockReturnValue(chainable(reviewerDoc({
      eligibleAgainAt: new Date(Date.now() + 5 * 60 * 60 * 1000),
    })));
    MinesReviewer.findOneAndUpdate.mockResolvedValue(reviewerDoc());

    const res = await request(app)
      .post('/api/task-assignment/reviewer/stake')
      .set(authHeader())
      .send({ amount: 100 });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('restake_cooldown');
    expect(res.body.hours_left).toBe(5);
    expect(res.body.eligible_again_at).toBeTruthy();
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('lets the same account bond again once the wait is over', async () => {
    MinesReviewer.findOne.mockReturnValue(chainable(reviewerDoc({
      eligibleAgainAt: new Date(Date.now() - 60_000),
    })));
    MinesReviewer.findOneAndUpdate.mockResolvedValue(reviewerDoc());

    const res = await request(app)
      .post('/api/task-assignment/reviewer/stake')
      .set(authHeader())
      .send({ amount: 100 });

    expect(res.status).toBe(200);
    expect(User.findOneAndUpdate).toHaveBeenCalled();
  });
});

describe('POST /reviewer/stake — the 19-day term', () => {
  test('a seat that becomes active starts its term now and clears the cooldown', async () => {
    // An expired wait still lets the bond through, so clearing it is an assertion
    // rather than a restatement of the default.
    const seat = reviewerDoc({
      stakedAmount: 100,
      eligibleAgainAt: new Date(Date.now() - 60_000),
    });
    MinesReviewer.findOneAndUpdate.mockResolvedValue(seat);

    const res = await request(app)
      .post('/api/task-assignment/reviewer/stake')
      .set(authHeader())
      .send({ amount: 100 });

    expect(res.status).toBe(200);
    expect(seat.stakeStatus).toBe('active');
    expect(seat.termStartedAt).toBeInstanceOf(Date);
    expect(seat.termEndsAt.getTime() - seat.termStartedAt.getTime()).toBe(19 * 24 * 60 * 60 * 1000);
    expect(seat.eligibleAgainAt).toBeNull();
    expect(seat.save).toHaveBeenCalled();
  });

  // The rotation has to be survivable for the platform and useless as a privilege:
  // if topping up extended the clock, the earliest and richest holders would never
  // give a seat up.
  test('topping up an already-seated reviewer does not extend their term', async () => {
    const started = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);
    const ends = new Date(started.getTime() + 19 * 24 * 60 * 60 * 1000);
    const seat = reviewerDoc({
      stakedAmount: 150,
      stakeStatus: 'active',
      termStartedAt: started,
      termEndsAt: ends,
    });
    MinesReviewer.findOneAndUpdate.mockResolvedValue(seat);

    const res = await request(app)
      .post('/api/task-assignment/reviewer/stake')
      .set(authHeader())
      .send({ amount: 50 });

    expect(res.status).toBe(200);
    expect(seat.termStartedAt).toEqual(started);
    expect(seat.termEndsAt).toEqual(ends);
  });

  test('a stake still below the minimum leaves the seat unfilled and un-termed', async () => {
    const seat = reviewerDoc({ stakedAmount: 20 });
    MinesReviewer.findOneAndUpdate.mockResolvedValue(seat);

    const res = await request(app)
      .post('/api/task-assignment/reviewer/stake')
      .set(authHeader())
      .send({ amount: 20 });

    expect(res.status).toBe(200);
    expect(seat.termEndsAt).toBeNull();
    expect(seat.termStartedAt).toBeNull();
    expect(seat.stakeStatus).toBe('unstaked');
  });
});

describe('POST /reviewer/unstake — stepping down early', () => {
  test('releasing the whole stake starts the same wait a term expiry would', async () => {
    const started = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);
    const seat = reviewerDoc({
      stakedAmount: 100,
      stakeStatus: 'active',
      termStartedAt: started,
      termEndsAt: new Date(started.getTime() + 19 * 24 * 60 * 60 * 1000),
      total_earnings: 12.5,
    });
    MinesReviewer.findOne.mockResolvedValue(seat);

    const res = await request(app)
      .post('/api/task-assignment/reviewer/unstake')
      .set(authHeader())
      .send({});

    expect(res.status).toBe(200);
    expect(seat.stakeStatus).toBe('unstaked');
    expect(seat.termStartedAt).toBeNull();
    expect(seat.termEndsAt).toBeNull();
    // 12 hours from now, so the seat circulates instead of being re-bought on the
    // spot — and the earnings they already have stay on the row untouched.
    const wait = new Date(seat.eligibleAgainAt).getTime() - Date.now();
    expect(wait).toBeGreaterThan(11 * 60 * 60 * 1000);
    expect(wait).toBeLessThanOrEqual(12 * 60 * 60 * 1000);
    expect(seat.total_earnings).toBe(12.5);
    expect(WalletTransaction.create).toHaveBeenCalledWith(
      [expect.objectContaining({ type: 'credit', amount: 100, currency: 'MLPTS' })],
      expect.any(Object)
    );
  });

  test('a partial unstake that keeps the seat active leaves the term alone', async () => {
    const started = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);
    const ends = new Date(started.getTime() + 19 * 24 * 60 * 60 * 1000);
    const seat = reviewerDoc({
      stakedAmount: 100,
      stakeStatus: 'active',
      termStartedAt: started,
      termEndsAt: ends,
    });
    MinesReviewer.findOne.mockResolvedValue(seat);

    const res = await request(app)
      .post('/api/task-assignment/reviewer/unstake')
      .set(authHeader())
      .send({ amount: 25 });

    expect(res.status).toBe(200);
    expect(seat.stakeStatus).toBe('active');
    expect(seat.termEndsAt).toEqual(ends);
    expect(seat.eligibleAgainAt).toBeNull();
  });
});

describe('GET /reviewer/profile — what the holder is told', () => {
  test('reports the seat as expiring, with days left, not as a permanent state', async () => {
    const started = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    MinesReviewer.findOne.mockReturnValue(chainable(reviewerDoc({
      stakedAmount: 100,
      stakeStatus: 'active',
      termStartedAt: started,
      termEndsAt: new Date(started.getTime() + 19 * 24 * 60 * 60 * 1000),
    })));

    const res = await request(app).get('/api/task-assignment/reviewer/profile').set(authHeader());

    expect(res.status).toBe(200);
    expect(res.body.data.term_days).toBe(19);
    expect(res.body.data.restake_cooldown_hours).toBe(12);
    expect(res.body.data.days_left_in_term).toBe(5);
    expect(res.body.data.restake_cooldown).toBe(false);
    expect(res.body.data.eligible_again_at).toBeNull();
  });

  test('says when a dropped reviewer may bond again', async () => {
    const eligibleAgainAt = new Date(Date.now() + 3 * 60 * 60 * 1000);
    MinesReviewer.findOne.mockReturnValue(chainable(reviewerDoc({ eligibleAgainAt })));

    const res = await request(app).get('/api/task-assignment/reviewer/profile').set(authHeader());

    expect(res.body.data.restake_cooldown).toBe(true);
    expect(res.body.data.eligible_again_at).toBe(eligibleAgainAt.toISOString());
    expect(res.body.data.term_ends_at).toBeNull();
  });

  test('an account that never staked has no term and no cooldown', async () => {
    const res = await request(app).get('/api/task-assignment/reviewer/profile').set(authHeader());

    expect(res.status).toBe(200);
    expect(res.body.data.term_ends_at).toBeNull();
    expect(res.body.data.days_left_in_term).toBeNull();
    expect(res.body.data.restake_cooldown).toBe(false);
  });

  // The stake page asks "what does this seat earn", and the answer is arithmetic
  // the settle path owns: a per-reviewer pool unit, divided by bond. Reported here
  // so the page shows the running rate instead of a number someone typed into JSX.
  test('reports the per-task pay rule alongside the seat it applies to', async () => {
    MinesReviewer.findOne.mockReturnValue(chainable(reviewerDoc({
      stakedAmount: 100,
      stakeStatus: 'active',
    })));

    const res = await request(app).get('/api/task-assignment/reviewer/profile').set(authHeader());

    expect(res.body.data.payout).toEqual({
      per_reviewer_mlpts: 0.245,
      per_reviewer_kes: 0.49,
      reviewers_per_task: 6,
      bond_mlpts: 100,
      min_bond_mlpts: 50,
    });
  });

  // Weight 0, not the minimum: an account with no bond has no share of any pool,
  // and reporting 50 here would promise it the earnings of a seated reviewer.
  test('an unstaked account reports no weight in the split', async () => {
    const res = await request(app).get('/api/task-assignment/reviewer/profile').set(authHeader());

    expect(res.body.data.payout.bond_mlpts).toBe(0);
    expect(res.body.data.payout.min_bond_mlpts).toBe(50);
    expect(res.body.data.payout.per_reviewer_mlpts).toBe(0.245);
  });
});

describe('the allow-list is read once per stake attempt', () => {
  test('an approved application written against a chain address still opens the seat', async () => {
    // Pre-userId application rows are resolved through the encrypted wallet
    // address (services/validatorEligibility.js), so the gate must accept them or
    // reviewers approved before that column existed would be locked out.
    ValidatorApplication.find.mockReturnValue(chainable([
      { applicantAddress: 'mall1reviewer', validatorAddress: 'mall1reviewer', moniker: 'old-school' },
    ]));
    User.find.mockReturnValue(chainable([
      { _id: 'reviewer-1', walletAddress_blind: blindIndex('mall1reviewer') },
    ]));
    MinesReviewer.findOneAndUpdate.mockResolvedValue(reviewerDoc({ stakedAmount: 100, stakeStatus: 'active' }));

    const res = await request(app)
      .post('/api/task-assignment/reviewer/stake')
      .set(authHeader())
      .send({ amount: 100 });

    expect(res.status).toBe(200);
    expect(User.findOneAndUpdate).toHaveBeenCalled();
  });
});
