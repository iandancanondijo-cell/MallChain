/**
 * GET /api/mines/leaderboard and GET /api/mines/leaderboard/me.
 *
 * The board ranks what Mines actually paid out, not what each account happens
 * to be holding: the previous version summed User.mlpts_balance — so referral
 * bonuses, admin credits and unspent sign-up grants all counted as "mining"
 * results, a top miner who converted their points dropped down the board, and a
 * user with no username had their email local-part published on an
 * unauthenticated endpoint.
 *
 * What the rest of this file pins is the honesty of the *shape*:
 *  - "top 50" means the first 50 rankable participants, not "the first 50
 *    submissions-groups, minus whichever ones turn out to belong to a banned or
 *    deleted account" — which is what a $limit placed before the user lookup
 *    produced, and it renumbered everybody below the gap;
 *  - a read that could not complete is an error, never an empty board. An
 *    outage that answers `ok([])` is rendered by the client as "No participants
 *    yet", which is a false statement about the platform and gives the reader
 *    nothing to retry;
 *  - rank is a property of the whole pool, so an account below the displayed
 *    rows still gets a real number from /leaderboard/me.
 */
const request = require('supertest');
const express = require('express');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

jest.mock('../models/user', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  decryptUserPii: (u) => u,
}));
jest.mock('../models/TaskSubmission', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  aggregate: jest.fn(),
}));
jest.mock('../models/Campaign', () => ({ find: jest.fn(), findById: jest.fn(), create: jest.fn(), findByIdAndUpdate: jest.fn() }));
jest.mock('../models/WalletTransaction', () => ({ find: jest.fn(), create: jest.fn() }));
// The privacy switches each row is filtered through live on this collection
// (utils/profileVisibility.js reads privacy.profileVisibility and
// privacy.showActivity). Mocked at the model, not at the util, so the util's
// own fail-closed-on-identity / fail-open-on-activity rules are exercised.
jest.mock('../models/UserSettings', () => ({ find: jest.fn() }));
jest.mock('../services/minesReviewService', () => ({ autoAssignReviewers: jest.fn(), checkAndResolve: jest.fn() }));
// /leaderboard/me is behind this file's minesAuth (middleware/requireAuth). Left
// real, requireAuth reaches for the Redis-backed user cache and the token
// deny-list, which a route test has no business waiting on.
jest.mock('../middleware/authCache', () => ({
  getCachedUser: jest.fn().mockResolvedValue(null),
  setCachedUser: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../middleware/tokenDenylist', () => ({ isRevoked: jest.fn().mockResolvedValue(false) }));
jest.mock('../utils/activityTracker', () => ({ markActiveToday: jest.fn() }));

const User = require('../models/user');
const UserSettings = require('../models/UserSettings');
const TaskSubmission = require('../models/TaskSubmission');
const minesRouter = require('../routes/mines');

/** User.find().select().lean() as the route builds it. */
function mockAccounts(rows) {
  const lean = jest.fn().mockResolvedValue(rows);
  const select = jest.fn(() => ({ lean }));
  User.find.mockImplementation(() => ({ select }));
  return { select, lean };
}

/**
 * UserSettings.find(query, projection).lean() as utils/profileVisibility.js
 * builds it. The default for every test in this file is "nobody has a settings
 * document", which is the schema default — public and activity shown — so the
 * ranking tests below are not accidentally testing the privacy filters.
 */
function mockSettings(rows) {
  const lean = jest.fn().mockResolvedValue(rows);
  UserSettings.find.mockImplementation(() => ({ lean }));
  return lean;
}

/** A settings document for one account. */
const privacy = (userId, over = {}) => ({
  userId,
  privacy: { profileVisibility: 'public', showActivity: true, ...over },
});

const id = () => new mongoose.Types.ObjectId().toHexString();

/** A grouped row as the aggregation returns it: no user joined in. */
const group = (over = {}) => ({ _id: id(), earnedMlpts: 10, tasks: 1, ...over });
const account = (over = {}) => ({ username: 'miner', banned: false, rank_points: 0, avatarUrl: null, ...over });

describe('GET /api/mines/leaderboard', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/mines', minesRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    // Cleared implementations are not restored by clearAllMocks, so the
    // "nobody changed the defaults" answer has to be re-armed every test.
    mockSettings([]);
  });

  test('ranks by settled submission rewards, not by current balance', async () => {
    const rows = [
      group({ _id: '507f1f77bcf86cd799439001', earnedMlpts: 240, tasks: 12 }),
      // The second account spent/converted most of its points, so a
      // balance-ranked board put it below the third — paid-out history is what
      // belongs here.
      group({ _id: '507f1f77bcf86cd799439002', earnedMlpts: 180, tasks: 9 }),
      group({ _id: '507f1f77bcf86cd799439003', earnedMlpts: 20, tasks: 2 }),
    ];
    TaskSubmission.aggregate.mockResolvedValue(rows);
    mockAccounts([
      { _id: rows[0]._id, ...account({ username: 'kevin', rank_points: 10 }) },
      { _id: rows[1]._id, ...account({ username: 'amina', rank_points: 7 }) },
      { _id: rows[2]._id, ...account({ username: 'davis', rank_points: 1 }) },
    ]);

    const res = await request(app).get('/api/mines/leaderboard');

    expect(res.status).toBe(200);
    expect(res.body.data.entries).toEqual([
      { id: rows[0]._id, name: 'kevin', earned: 240, tasks: 12, rankPoints: 10, avatarUrl: null, position: 1, identified: true, activityVisible: true },
      { id: rows[1]._id, name: 'amina', earned: 180, tasks: 9, rankPoints: 7, avatarUrl: null, position: 2, identified: true, activityVisible: true },
      { id: rows[2]._id, name: 'davis', earned: 20, tasks: 2, rankPoints: 1, avatarUrl: null, position: 3, identified: true, activityVisible: true },
    ]);
    expect(res.body.data.meta).toEqual({ totalParticipants: 3, boardLimit: 50, activityHidden: 0 });
  });

  test('publishes an anonymous handle instead of an email local-part', async () => {
    const rows = [group({ _id: '507f1f77bcf86cd799439011', earnedMlpts: 50, tasks: 4 })];
    TaskSubmission.aggregate.mockResolvedValue(rows);
    mockAccounts([{ _id: rows[0]._id, ...account({ username: '' }) }]);

    const res = await request(app).get('/api/mines/leaderboard');

    expect(res.body.data.entries[0].name).toBe('participant 439011');
    expect(JSON.stringify(res.body.data)).not.toContain('@');
  });

  test('drops banned accounts and submissions whose user row is gone', async () => {
    const rows = [
      group({ _id: '507f1f77bcf86cd799439021', earnedMlpts: 100, tasks: 5 }),
      group({ _id: '507f1f77bcf86cd799439022', earnedMlpts: 90, tasks: 4 }),
      group({ _id: '507f1f77bcf86cd799439023', earnedMlpts: 80, tasks: 3 }),
    ];
    TaskSubmission.aggregate.mockResolvedValue(rows);
    mockAccounts([
      { _id: rows[0]._id, ...account({ username: 'ok' }) },
      { _id: rows[1]._id, ...account({ username: 'banned', banned: true }) },
    ]);

    const res = await request(app).get('/api/mines/leaderboard');

    expect(res.body.data.entries.map((r) => r.id)).toEqual([rows[0]._id]);
    // The deleted/gone accounts are not rankable, so they are out of the
    // denominator too: "1 of 1" rather than "1 of 3".
    expect(res.body.data.meta).toEqual({ totalParticipants: 1, boardLimit: 50, activityHidden: 0 });
  });

  test('fills the board to the limit by filtering first, then cutting to 50', async () => {
    // 60 rankable candidates, the top ten of which belong to banned accounts.
    // A $limit:50 applied before the user lookup would cut them off the front
    // and leave 40 rows on a "top 50" board, renumbering everything below.
    const banned = Array.from({ length: 10 }, (_, i) => group({
      _id: `507f1f77bcf86cd7994391${String(i).padStart(2, '0')}`,
      earnedMlpts: 1000 - i,
      tasks: 50,
    }));
    const good = Array.from({ length: 50 }, (_, i) => group({
      _id: `507f1f77bcf86cd7994392${String(i).padStart(2, '0')}`,
      earnedMlpts: 900 - i,
      tasks: 40,
    }));
    TaskSubmission.aggregate.mockResolvedValue([...banned, ...good]);
    mockAccounts([
      ...banned.map((b) => ({ _id: b._id, ...account({ banned: true }) })),
      ...good.map((g) => ({ _id: g._id, ...account() })),
    ]);

    const res = await request(app).get('/api/mines/leaderboard');

    expect(res.body.data.entries).toHaveLength(50);
    expect(res.body.data.entries.map((r) => r.position)).toEqual(
      Array.from({ length: 50 }, (_, i) => i + 1),
    );
    expect(res.body.data.entries[0].id).toBe(good[0]._id);
    // Nobody was dropped from the ranking silently: the pool the 50 came out of
    // is counted, banned rows included-or-excluded by the same rule as the rows.
    expect(res.body.data.meta.totalParticipants).toBe(50);
  });

  test('resolves accounts with one indexed read instead of an unindexable $lookup', async () => {
    const rows = [group(), group()];
    TaskSubmission.aggregate.mockResolvedValue(rows);
    mockAccounts(rows.map((r) => ({ _id: r._id, ...account() })));

    await request(app).get('/api/mines/leaderboard');

    const pipeline = TaskSubmission.aggregate.mock.calls[0][0];
    expect(pipeline.some((stage) => stage.$lookup)).toBe(false);
    expect(pipeline.some((stage) => stage.$limit)).toBe(false);
    // Every id reaches users through a single _id:$in query, which the
    // primary-key index can actually serve.
    expect(User.find).toHaveBeenCalledTimes(1);
    const query = User.find.mock.calls[0][0];
    expect(query._id.$in).toHaveLength(2);
    expect(query._id.$in.every((v) => v instanceof mongoose.Types.ObjectId)).toBe(true);
  });

  test('breaks ties deterministically so the same account cannot move rank between loads', async () => {
    const rows = [
      group({ _id: '507f1f77bcf86cd799439031', earnedMlpts: 100, tasks: 5 }),
      group({ _id: '507f1f77bcf86cd799439030', earnedMlpts: 100, tasks: 5 }),
    ];
    TaskSubmission.aggregate.mockResolvedValue(rows);
    mockAccounts(rows.map((r) => ({ _id: r._id, ...account() })));

    const res = await request(app).get('/api/mines/leaderboard');

    // The route asks for a final ordering key and keeps whatever the database
    // returns, so equal earned AND equal tasks never fall back to natural order.
    expect(TaskSubmission.aggregate.mock.calls[0][0]).toContainEqual({
      $sort: { earnedMlpts: -1, tasks: -1, _id: 1 },
    });
    expect(res.body.data.entries.map((r) => r.position)).toEqual([1, 2]);
  });

  test('reports a failed read as a failure, not as an empty board', async () => {
    // Deliberately the opposite of the old behaviour, which answered ok([]) and
    // let the client render "No participants yet" during a Mongo outage. A
    // failed read must never look like an empty platform.
    TaskSubmission.aggregate.mockRejectedValue(new Error('connection lost'));

    const res = await request(app).get('/api/mines/leaderboard');

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
    expect(res.body.data).toBeUndefined();
    expect(res.body.error).toMatch(/could not be read/i);
    expect(res.body.code).toBe('leaderboard_unavailable');
  });

  test('a participant who hid their profile is the anonymous handle with no picture', async () => {
    const hidden = '507f1f77bcf86cd799439051';
    const rows = [
      group({ _id: hidden, earnedMlpts: 300, tasks: 15 }),
      group({ _id: '507f1f77bcf86cd799439052', earnedMlpts: 100, tasks: 5 }),
    ];
    TaskSubmission.aggregate.mockResolvedValue(rows);
    mockAccounts([
      // A real username and a real photograph: exactly what the switch is for.
      { _id: hidden, ...account({ username: 'kevin', avatarUrl: `/uploads/avatars/${hidden}-kevin.jpg` }) },
      { _id: rows[1]._id, ...account({ username: 'amina', avatarUrl: `/uploads/avatars/${rows[1]._id}-amina.jpg` }) },
    ]);
    mockSettings([
      privacy(hidden, { profileVisibility: 'private' }),
      privacy(rows[1]._id, { profileVisibility: 'public' }),
    ]);

    const res = await request(app).get('/api/mines/leaderboard');

    const [first, second] = res.body.data.entries;
    // The handle is built from the id, so hiding is not the same as vanishing —
    // and no part of the stored name or picture path survives in the payload.
    expect(first.name).toBe('participant 439051');
    expect(first.avatarUrl).toBeNull();
    expect(first.identified).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain('kevin');
    expect(second.name).toBe('amina');
    expect(second.identified).toBe(true);
    expect(second.avatarUrl).toContain('amina');
  });

  test('a participant who hid their activity is not listed, but keeps their place', async () => {
    const hidden = '507f1f77bcf86cd799439061';
    const rows = [
      group({ _id: '507f1f77bcf86cd799439060', earnedMlpts: 300, tasks: 15 }),
      group({ _id: hidden, earnedMlpts: 200, tasks: 10 }),
      group({ _id: '507f1f77bcf86cd799439062', earnedMlpts: 100, tasks: 5 }),
    ];
    TaskSubmission.aggregate.mockResolvedValue(rows);
    mockAccounts(rows.map((r) => ({ _id: r._id, ...account() })));
    mockSettings([privacy(hidden, { showActivity: false })]);

    const res = await request(app).get('/api/mines/leaderboard');

    // The middle row is gone from the LIST while the numbering stays the
    // pool's: 1 and 3, not 1 and 2. Renumbering around a hidden account would
    // make the visible rows disagree with /leaderboard/me.
    expect(res.body.data.entries.map((r) => r.position)).toEqual([1, 3]);
    expect(res.body.data.entries.map((r) => r.id)).toEqual([rows[0]._id, rows[2]._id]);
    expect(res.body.data.meta).toEqual({
      totalParticipants: 3,
      boardLimit: 50,
      // Counted, not lost: this is what turns the gap into an explanation.
      activityHidden: 1,
    });
  });

  test('a settings read that fails hides names but never empties the board', async () => {
    // The two switches fail in opposite directions on purpose, and both
    // directions have to be pinned:
    //  - identity fails CLOSED, because revealing a name or a face the account
    //    hid is the thing the switch exists to prevent, and an anonymous-
    //    looking row claims nothing false;
    //  - activity fails OPEN, because the default is visible and answering an
    //    outage with an empty board would claim "nobody has earned anything".
    const rows = [group({ _id: '507f1f77bcf86cd799439071', earnedMlpts: 10, tasks: 1 })];
    TaskSubmission.aggregate.mockResolvedValue(rows);
    mockAccounts([{ _id: rows[0]._id, ...account({ username: 'kevin', avatarUrl: '/uploads/avatars/kevin.jpg' }) }]);
    UserSettings.find.mockImplementation(() => {
      throw new Error('connection lost');
    });

    const res = await request(app).get('/api/mines/leaderboard');

    expect(res.status).toBe(200);
    expect(res.body.data.entries).toHaveLength(1);
    expect(res.body.data.entries[0].name).toBe('participant 439071');
    expect(res.body.data.entries[0].avatarUrl).toBeNull();
    expect(res.body.data.entries[0].activityVisible).toBe(true);
    expect(res.body.data.meta).toEqual({ totalParticipants: 1, boardLimit: 50, activityHidden: 0 });
  });
});

describe('GET /api/mines/leaderboard/me', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/mines', minesRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    // Cleared implementations are not restored by clearAllMocks, so the
    // "nobody changed the defaults" answer has to be re-armed every test.
    mockSettings([]);
  });

  /**
   * A bearer token for `userId`, with requireAuth's own account read answered:
   * the middleware does User.findById(id).select('-password') and rejects the
   * request when that finds nothing, so the fixture has to be a live account.
   */
  function asUser(userId) {
    User.findById.mockReturnValue({
      select: jest.fn().mockResolvedValue({
        _id: userId, role: 'user', banned: false, username: 'me', rank_points: 0, avatarUrl: null,
      }),
    });
    return { Authorization: `Bearer ${jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '1h' })}` };
  }

  test('requires a session', async () => {
    const res = await request(app).get('/api/mines/leaderboard/me');
    expect(res.status).toBe(401);
  });

  test('gives a rank to an account the displayed 50 rows cannot show', async () => {
    const rows = Array.from({ length: 51 }, (_, i) => group({
      _id: `507f1f77bcf86cd7994394${String(i).padStart(2, '0')}`,
      earnedMlpts: 1000 - i,
      tasks: 10,
    }));
    const mine = rows[50];
    TaskSubmission.aggregate.mockResolvedValue(rows);
    mockAccounts(rows.map((r) => ({ _id: r._id, ...account() })));

    const res = await request(app).get('/api/mines/leaderboard/me').set(asUser(mine._id));

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      ranked: true,
      rank: 51,
      earned: mine.earnedMlpts,
      tasks: mine.tasks,
      totalParticipants: 51,
      boardLimit: 50,
    });
  });

  test('a participant who hid their activity still gets their own rank', async () => {
    // Hiding from the board is not leaving the ranking: /leaderboard is the
    // public view, and this route answers the account's own question about
    // itself. The count it is quoted against is the same pool the board
    // ranks, so the two routes cannot disagree about who is rankable.
    const rows = [
      group({ _id: '507f1f77bcf86cd799439080', earnedMlpts: 300, tasks: 15 }),
      group({ _id: '507f1f77bcf86cd799439081', earnedMlpts: 200, tasks: 10 }),
      group({ _id: '507f1f77bcf86cd799439082', earnedMlpts: 100, tasks: 5 }),
    ];
    TaskSubmission.aggregate.mockResolvedValue(rows);
    mockAccounts(rows.map((r) => ({ _id: r._id, ...account() })));
    mockSettings([privacy('507f1f77bcf86cd799439081', { showActivity: false })]);

    const res = await request(app)
      .get('/api/mines/leaderboard/me')
      .set(asUser('507f1f77bcf86cd799439081'));

    expect(res.body.data).toEqual({
      ranked: true,
      rank: 2,
      earned: 200,
      tasks: 10,
      totalParticipants: 3,
      boardLimit: 50,
    });
  });

  test('says an account has nothing approved yet instead of inventing a rank', async () => {
    const rows = [group({ earnedMlpts: 10, tasks: 1 })];
    TaskSubmission.aggregate.mockResolvedValue(rows);
    mockAccounts(rows.map((r) => ({ _id: r._id, ...account() })));

    const res = await request(app)
      .get('/api/mines/leaderboard/me')
      .set(asUser('507f1f77bcf86cd799439999'));

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      ranked: false,
      rank: null,
      earned: 0,
      tasks: 0,
      totalParticipants: 1,
      boardLimit: 50,
    });
  });

  test('reports a failed read as a failure', async () => {
    TaskSubmission.aggregate.mockRejectedValue(new Error('connection lost'));

    const res = await request(app)
      .get('/api/mines/leaderboard/me')
      .set(asUser('507f1f77bcf86cd799439999'));

    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
    expect(res.body.code).toBe('leaderboard_unavailable');
  });
});
