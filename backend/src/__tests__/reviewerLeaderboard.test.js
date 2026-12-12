/**
 * GET /api/task-assignment/reviewer/leaderboard — the public Proof Reviewer
 * board.
 *
 * The route existed and was wired into services/minesApi.ts, but nothing in the
 * app ever called it, so it was simultaneously invisible and untested. Its old
 * body answered with raw MinesReviewer documents: `email` and
 * `validator_address` included, on an unauthenticated endpoint, which is the
 * same class of leak the participant leaderboard was fixed for.
 *
 * What this pins:
 *  - no contact detail or address leaves the route, ever;
 *  - a reviewer whose account is banned or deleted is dropped BEFORE the 50-row
 *    cut, so the board fills up instead of showing 47 rows and renumbering
 *    everyone below the gap;
 *  - the ordering is reputation, then earnings, then a stable key, so two
 *    identical reviewers cannot swap places between loads;
 *  - both halves of "is this person actually doing reviews" travel with the
 *    row, and an unreadable approval list is reported as unknown rather than as
 *    "not approved" — false would claim an admin withdrew something nobody
 *    checked;
 *  - a failed read is an error, not an empty board.
 */
const request = require('supertest');
const express = require('express');
const mongoose = require('mongoose');

jest.mock('../models/user', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  decryptUserPii: jest.fn((user) => user ?? {}),
}));
jest.mock('../models/TaskSubmission', () => ({ find: jest.fn(), findById: jest.fn() }));
jest.mock('../models/MinesReviewer', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));
jest.mock('../models/ValidatorApplication', () => ({ find: jest.fn() }));
jest.mock('../models/Campaign', () => ({ find: jest.fn(), findById: jest.fn() }));
jest.mock('../models/AuditLog', () => ({ create: jest.fn() }));
// profileVisibility, which decides whether an account may be named from its
// own username here. Mocked at the model so utils/profileVisibility.js stays
// under test; the default in every test is "no settings document", i.e. the
// schema default of public.
jest.mock('../models/UserSettings', () => ({ find: jest.fn() }));
jest.mock('../services/minesReviewService', () => ({
  checkAndResolve: jest.fn(),
  computeWeight: jest.fn().mockReturnValue(1),
  refreshReviewerStats: jest.fn(),
  MIN_REVIEWER_STAKE: 50,
}));
jest.mock('../services/notify', () => ({ notify: jest.fn() }));
// The approval half of the reviewer rule, which this route reads once for the
// whole board. Stubbed so the test controls allowed/unknown without pulling the
// application model and the address blind index in behind it.
jest.mock('../services/validatorEligibility', () => ({ allowedAccountKeys: jest.fn() }));

const User = require('../models/user');
const UserSettings = require('../models/UserSettings');
const MinesReviewer = require('../models/MinesReviewer');
const validatorEligibility = require('../services/validatorEligibility');
const taskAssignmentRouter = require('../routes/taskAssignment');

/** MinesReviewer.find().sort().lean() as the route builds it. */
function mockReviewers(rows) {
  const lean = jest.fn().mockResolvedValue(rows);
  const sort = jest.fn(() => ({ lean }));
  MinesReviewer.find.mockImplementation(() => ({ sort }));
  return { sort, lean };
}

/** User.find().select().lean() as the route builds it. */
function mockAccounts(rows) {
  const lean = jest.fn().mockResolvedValue(rows);
  const select = jest.fn(() => ({ lean }));
  User.find.mockImplementation(() => ({ select }));
  return { select, lean };
}

/** UserSettings.find(query, projection).lean() as the privacy util builds it. */
function mockSettings(rows) {
  const lean = jest.fn().mockResolvedValue(rows);
  UserSettings.find.mockImplementation(() => ({ lean }));
  return lean;
}

/** A settings document for one reviewer account. */
const privacy = (userId, over = {}) => ({
  userId,
  privacy: { profileVisibility: 'public', showActivity: true, ...over },
});

// 20 hex characters + a zero-padded 4: always a valid 24-char ObjectId string,
// which is what the route needs to convert before it can look an account up.
const KEY = (n) => `507f1f77bcf86cd79943${String(n).padStart(4, '0')}`;

const reviewer = (over = {}) => ({
  _id: new mongoose.Types.ObjectId(),
  validator_id: KEY(1),
  validator_address: 'mall1abcdef',
  moniker: 'staked-reviewer',
  email: 'reviewer@example.com',
  stakeStatus: 'active',
  stakedAmount: 120,
  minRequiredStake: 50,
  totalSlashed: 0,
  missedVoteStreak: 0,
  mining_reputation: 60,
  total_earnings: 30,
  tasks_assigned: 5,
  tasks_voted: 4,
  tasks_approved: 3,
  tasks_rejected: 1,
  approval_rate: 75,
  response_rate: 80,
  avg_response_time_ms: 900000,
  ...over,
});

describe('GET /api/task-assignment/reviewer/leaderboard', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/task-assignment', taskAssignmentRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    validatorEligibility.allowedAccountKeys.mockResolvedValue(new Set());
    mockSettings([]);
  });

  test('lists a staked reviewer with the stats that put them there, and no contact detail', async () => {
    const rows = [reviewer()];
    mockReviewers(rows);
    mockAccounts([{ _id: rows[0].validator_id, username: 'amina', banned: false }]);
    validatorEligibility.allowedAccountKeys.mockResolvedValue(new Set([rows[0].validator_id]));

    const res = await request(app).get('/api/task-assignment/reviewer/leaderboard');

    expect(res.status).toBe(200);
    expect(res.body.data.entries).toEqual([
      {
        id: String(rows[0]._id),
        position: 1,
        display_name: 'amina',
        stake_status: 'active',
        staked_amount: 120,
        min_required_stake: 50,
        total_slashed: 0,
        missed_vote_streak: 0,
        mining_reputation: 60,
        total_earnings: 30,
        tasks_assigned: 5,
        tasks_voted: 4,
        tasks_approved: 3,
        tasks_rejected: 1,
        approval_rate: 75,
        response_rate: 80,
        avg_response_time_ms: 900000,
        last_vote_at: null,
        last_assigned_at: null,
        application_approved: true,
      },
    ]);
    expect(res.body.data.meta).toEqual({
      totalReviewers: 1,
      boardLimit: 50,
      approval_list_available: true,
      ranking: 'mining_reputation, then total_earnings',
      requires: 'an active reviewer bond',
    });
  });

  test('publishes no email and no validator address for any reviewer', async () => {
    const rows = [reviewer(), reviewer({ _id: new mongoose.Types.ObjectId(), validator_id: KEY(2), moniker: 'no-username' })];
    mockReviewers(rows);
    mockAccounts([
      { _id: rows[0].validator_id, username: '', banned: false },
      { _id: rows[1].validator_id, username: 'kevin', banned: false },
    ]);

    const res = await request(app).get('/api/task-assignment/reviewer/leaderboard');
    const body = JSON.stringify(res.body);

    expect(body).not.toContain('example.com');
    expect(body).not.toContain('mall1abcdef');
    expect(body).not.toContain('email');
    // An account with no username keeps the reviewer moniker its owner chose,
    // and an account with one is never renamed by it.
    expect(res.body.data.entries[0].display_name).toBe('staked-reviewer');
    expect(res.body.data.entries[1].display_name).toBe('kevin');
  });

  test('ranks by reputation, then earnings, then a stable key', async () => {
    const rows = [
      reviewer({ _id: new mongoose.Types.ObjectId(), validator_id: KEY(3), mining_reputation: 80, total_earnings: 5 }),
      reviewer({ _id: new mongoose.Types.ObjectId(), validator_id: KEY(1), mining_reputation: 60, total_earnings: 900 }),
      reviewer({ _id: new mongoose.Types.ObjectId(), validator_id: KEY(2), mining_reputation: 60, total_earnings: 900 }),
    ];
    const { sort } = mockReviewers(rows);
    mockAccounts(rows.map((r) => ({ _id: r.validator_id, username: 'miner', banned: false })));

    const res = await request(app).get('/api/task-assignment/reviewer/leaderboard');

    // The order the database is asked for is what makes the tie deterministic;
    // validator_id last means two identical reviewers cannot swap places.
    expect(sort).toHaveBeenCalledWith({ mining_reputation: -1, total_earnings: -1, validator_id: 1 });
    expect(res.body.data.entries.map((r) => r.position)).toEqual([1, 2, 3]);
    expect(res.body.data.entries[0].mining_reputation).toBe(80);
  });

  test('drops banned and deleted reviewer accounts before cutting to the board limit', async () => {
    const banned = Array.from({ length: 10 }, (_, i) => reviewer({
      _id: new mongoose.Types.ObjectId(),
      validator_id: KEY(100 + i),
      mining_reputation: 1000 - i,
    }));
    const good = Array.from({ length: 51 }, (_, i) => reviewer({
      _id: new mongoose.Types.ObjectId(),
      validator_id: KEY(200 + i),
      mining_reputation: 500 - i,
    }));
    const gone = reviewer({ _id: new mongoose.Types.ObjectId(), validator_id: KEY(300), mining_reputation: 900 });
    mockReviewers([...banned, gone, ...good]);
    mockAccounts([
      ...banned.map((r) => ({ _id: r.validator_id, username: 'banned', banned: true })),
      ...good.map((r) => ({ _id: r.validator_id, username: 'reviewer', banned: false })),
    ]);

    const res = await request(app).get('/api/task-assignment/reviewer/leaderboard');

    expect(res.body.data.entries).toHaveLength(50);
    expect(res.body.data.entries[0].position).toBe(1);
    expect(res.body.data.entries.map((r) => r.position)).toEqual(
      Array.from({ length: 50 }, (_, i) => i + 1),
    );
    // The denominator is the pool BEFORE the cut, not the number of rows sent:
    // a page that wants to say "top 50 of 51" cannot derive it from length 50.
    expect(res.body.data.meta.totalReviewers).toBe(51);
  });

  test('reports the approval half as unknown when the allow-list cannot be read', async () => {
    // Not "false": an unreadable list has not established anything about this
    // reviewer's application, and the client must be able to tell the two
    // apart instead of being shown a denial nobody issued.
    const rows = [reviewer({ application_approved: undefined })];
    mockReviewers(rows);
    mockAccounts([{ _id: rows[0].validator_id, username: 'amina', banned: false }]);
    validatorEligibility.allowedAccountKeys.mockRejectedValue(new Error('applications unavailable'));

    const res = await request(app).get('/api/task-assignment/reviewer/leaderboard');

    expect(res.status).toBe(200);
    expect(res.body.data.entries[0].application_approved).toBeNull();
    expect(res.body.data.meta.approval_list_available).toBe(false);
  });

  test('a reviewer who hid their profile is not named from their account', async () => {
    // This is an unauthenticated endpoint, and the username is the account's
    // identity — the same switch routes/identity.js and the marketplace
    // catalog already honour. The moniker is not suppressed: it is the name
    // this reviewer registered to review under, stored on the reviewer record
    // itself, not copied out of their account.
    const rows = [
      reviewer({ _id: new mongoose.Types.ObjectId(), validator_id: KEY(1), moniker: 'hidden-reviewer' }),
      reviewer({ _id: new mongoose.Types.ObjectId(), validator_id: KEY(2), moniker: '' }),
    ];
    mockReviewers(rows);
    mockAccounts(rows.map((r) => ({ _id: r.validator_id, username: 'kevin', banned: false })));
    mockSettings([
      privacy(KEY(1), { profileVisibility: 'private' }),
      privacy(KEY(2), { profileVisibility: 'private' }),
    ]);

    const res = await request(app).get('/api/task-assignment/reviewer/leaderboard');

    expect(res.body.data.entries[0].display_name).toBe('hidden-reviewer');
    // With no moniker either, the board falls back to a handle built from the
    // id — which is what keeps the row from being deleted rather than hidden.
    expect(res.body.data.entries[1].display_name).toBe('reviewer 430002');
    expect(JSON.stringify(res.body)).not.toContain('kevin');
  });

  test('a settings read that fails names nobody from their account', async () => {
    // Identity fails CLOSED here: a board that cannot prove consent shows the
    // handles it can prove, which is the reviewer's own moniker.
    const rows = [reviewer({ moniker: '' })];
    mockReviewers(rows);
    mockAccounts([{ _id: rows[0].validator_id, username: 'amina', banned: false }]);
    UserSettings.find.mockImplementation(() => {
      throw new Error('connection lost');
    });

    const res = await request(app).get('/api/task-assignment/reviewer/leaderboard');

    expect(res.status).toBe(200);
    expect(res.body.data.entries[0].display_name).toBe('reviewer 430001');
  });

  test('reports a failed read as a failure, not as an empty board', async () => {
    MinesReviewer.find.mockImplementation(() => ({
      sort: jest.fn(() => ({ lean: jest.fn().mockRejectedValue(new Error('connection lost')) })),
    }));

    const res = await request(app).get('/api/task-assignment/reviewer/leaderboard');

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
    expect(res.body.data).toBeUndefined();
  });
});
