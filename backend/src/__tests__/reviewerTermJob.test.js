/**
 * The reviewer rotation job: seats expire, stakes go back in full.
 *
 * The properties worth testing are the ones that cost someone money if they
 * break — that a bond is returned exactly once, that the amount returned is the
 * whole stake rather than the minimum, that nothing earned is clawed back, and
 * that a seat which cannot be paid out is left alone rather than zeroed.
 */
jest.mock('../models/MinesReviewer', () => ({
  find: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateMany: jest.fn(),
}));
jest.mock('../models/TaskSubmission', () => ({
  countDocuments: jest.fn(),
}));
jest.mock('../models/user', () => ({
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  decryptUserPii: jest.fn((user) => user ?? {}),
}));
jest.mock('../models/WalletTransaction', () => ({ create: jest.fn() }));
jest.mock('../services/mallpointsService', () => ({
  syncMallPointAccount: jest.fn().mockResolvedValue(undefined),
  requireWalletAddress: jest.fn(),
}));
jest.mock('../services/notify', () => ({
  notify: jest.fn(),
  notifyUser: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/auditChainService', () => ({
  appendAuditEvent: jest.fn().mockResolvedValue(null),
}));
jest.mock('../services/minesReviewService', () => ({
  REVIEWER_TERM_DAYS: 19,
  REVIEWER_RESTAKE_COOLDOWN_HOURS: 12,
  reviewerTermEndsAt: jest.fn((from = new Date()) => new Date(from.getTime() + 19 * 24 * 60 * 60 * 1000)),
  reviewerRestakeEligibleAt: (from = new Date()) => new Date(from.getTime() + 12 * 60 * 60 * 1000),
  releaseReviewerFromOpenAssignments: jest.fn().mockResolvedValue(0),
}));
jest.mock('mongoose', () => ({
  startSession: jest.fn(),
}));
jest.mock('node-cron', () => ({ schedule: jest.fn() }));
jest.mock('../utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const mongoose = require('mongoose');
const cron = require('node-cron');
const MinesReviewer = require('../models/MinesReviewer');
const TaskSubmission = require('../models/TaskSubmission');
const User = require('../models/user');
const WalletTransaction = require('../models/WalletTransaction');
const minesReviewService = require('../services/minesReviewService');
const { notifyUser } = require('../services/notify');
const { appendAuditEvent } = require('../services/auditChainService');
const {
  expireReviewerTerms,
  dropExpiredReviewer,
  backfillMissingTerms,
  start,
} = require('../jobs/reviewerTerm');

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

function chainable(value) {
  const node = {
    select: jest.fn(() => node),
    sort: jest.fn(() => node),
    limit: jest.fn(() => node),
    lean: jest.fn().mockResolvedValue(value),
    then: (onF, onR) => Promise.resolve(value).then(onF, onR),
    catch: (onR) => Promise.resolve(value).catch(onR),
  };
  return node;
}

const dueSeat = (fields = {}) => ({
  _id: 'seat-1',
  validator_id: 'reviewer-1',
  stakedAmount: 100,
  total_earnings: 37.5,
  stakeStatus: 'active',
  termStartedAt: new Date(Date.now() - 20 * DAY),
  termEndsAt: new Date(Date.now() - HOUR),
  ...fields,
});

const account = { _id: 'reviewer-1', email: 'rev@example.com', walletAddress: 'mall1reviewer' };

beforeEach(() => {
  jest.clearAllMocks();
  mongoose.startSession.mockResolvedValue({
    withTransaction: async (fn) => fn(),
    endSession: jest.fn(),
  });
  User.findById.mockResolvedValue(account);
  User.findByIdAndUpdate.mockReturnValue({ session: jest.fn().mockResolvedValue({}) });
  WalletTransaction.create.mockResolvedValue([]);
  MinesReviewer.findOneAndUpdate.mockImplementation((filter, update) => Promise.resolve({
    ...dueSeat(),
    ...update.$set,
    stakedAmount: dueSeat().stakedAmount,
  }));
  MinesReviewer.find.mockReturnValue(chainable([]));
  MinesReviewer.updateMany.mockResolvedValue({ modifiedCount: 0 });
  TaskSubmission.countDocuments.mockResolvedValue(0);
});

describe('dropExpiredReviewer', () => {
  test('returns the whole stake, not the minimum', async () => {
    MinesReviewer.findOneAndUpdate.mockResolvedValue(dueSeat({ stakedAmount: 1400 }));

    const outcome = await dropExpiredReviewer(dueSeat({ stakedAmount: 1400 }));

    expect(outcome.dropped).toBe(true);
    expect(outcome.amount).toBe(1400);
    expect(User.findByIdAndUpdate).toHaveBeenCalledWith('reviewer-1', { $inc: { mlpts_balance: 1400 } });
    expect(WalletTransaction.create).toHaveBeenCalledWith(
      [expect.objectContaining({ type: 'credit', amount: 1400, currency: 'MLPTS', user_id: 'reviewer-1' })],
      expect.any(Object)
    );
    expect(minesReviewService.reviewerTermEndsAt).not.toHaveBeenCalled();
  });

  // The sweep claims the seat with the same conditional write that zeroes it, so a
  // second writer — the admin unstaking underneath it, or this cron firing while a
  // previous run is still going — gets nothing back and pays nothing.
  test('pays nothing when another writer already took the seat', async () => {
    MinesReviewer.findOneAndUpdate.mockResolvedValue(null);

    const outcome = await dropExpiredReviewer(dueSeat());

    expect(outcome).toMatchObject({ dropped: false, reason: 'already_dropped' });
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(notifyUser).not.toHaveBeenCalled();
  });

  test('claims on both halves of "still seated and still due"', async () => {
    const now = new Date();
    await dropExpiredReviewer(dueSeat(), now);

    expect(MinesReviewer.findOneAndUpdate.mock.calls[0][0]).toEqual({
      _id: 'seat-1',
      stakeStatus: 'active',
      termEndsAt: { $lte: now },
    });
  });

  // The pre-image is what makes the credited amount the one as of the instant the
  // seat changed hands; asking for the post-image would report a zeroed stake.
  test('reads the amount off the pre-image of the claim', async () => {
    await dropExpiredReviewer(dueSeat());

    expect(MinesReviewer.findOneAndUpdate.mock.calls[0][2]).toEqual(expect.objectContaining({ returnDocument: 'before' }));
  });

  test('gives up the seat for a reviewer whose stake was already released by hand', async () => {
    MinesReviewer.findOneAndUpdate.mockResolvedValue(dueSeat({ stakedAmount: 0 }));

    const outcome = await dropExpiredReviewer(dueSeat({ stakedAmount: 0 }));

    expect(outcome.dropped).toBe(true);
    expect(outcome.amount).toBe(0);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(WalletTransaction.create).not.toHaveBeenCalled();
    // Cooldown still applies: an account that drained its own stake has still
    // given up a seat, and the wait is what makes the seat circulate.
    expect(MinesReviewer.findOneAndUpdate.mock.calls[0][1].$set.eligibleAgainAt.getTime())
      .toBeGreaterThan(Date.now() + 11 * HOUR);
  });

  test('clears the term and starts the 12-hour wait on the seat it drops', async () => {
    const droppedAt = new Date('2026-12-07T12:00:00.000Z');
    MinesReviewer.findOneAndUpdate.mockResolvedValue(dueSeat());

    await dropExpiredReviewer(dueSeat(), droppedAt);

    expect(MinesReviewer.findOneAndUpdate.mock.calls[0][1].$set).toEqual(expect.objectContaining({
      stakeStatus: 'unstaked',
      stakedAmount: 0,
      termStartedAt: null,
      termEndsAt: null,
    }));
    expect(new Date(MinesReviewer.findOneAndUpdate.mock.calls[0][1].$set.eligibleAgainAt).toISOString())
      .toBe(new Date(droppedAt.getTime() + 12 * HOUR).toISOString());
  });

  test('refuses to drop a seat whose account is gone, and leaves the stake locked', async () => {
    User.findById.mockResolvedValue(null);
    MinesReviewer.findOneAndUpdate.mockResolvedValue(dueSeat());

    const outcome = await dropExpiredReviewer(dueSeat());

    expect(outcome).toMatchObject({ dropped: false, reason: 'no_account' });
    expect(MinesReviewer.findOneAndUpdate).not.toHaveBeenCalled();
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('tells the holder what they keep, including rounds still settling', async () => {
    MinesReviewer.findOneAndUpdate.mockResolvedValue(dueSeat());
    TaskSubmission.countDocuments.mockResolvedValue(2);

    await dropExpiredReviewer(dueSeat());

    expect(TaskSubmission.countDocuments).toHaveBeenCalledWith(expect.objectContaining({
      assigned_validators: 'reviewer-1',
      'validator_votes.reviewer-1': { $exists: true },
    }));
    const notice = notifyUser.mock.calls[0][1];
    expect(notice.title).toMatch(/stake returned/i);
    expect(notice.body).toMatch(/100 MLPTS/);
    expect(notice.body).toMatch(/37\.5 MLPTS/);
    expect(notice.body).toMatch(/2 reviews you voted in are still being decided/);
    expect(notice.body).toMatch(/stake for a new term in 12 hours/);
    expect(notice.category).toBe('wallet');
  });

  test('records the drop in the tamper-evident audit chain', async () => {
    MinesReviewer.findOneAndUpdate.mockResolvedValue(dueSeat());

    await dropExpiredReviewer(dueSeat(), new Date('2026-12-07T12:00:00.000Z'), 3);

    expect(appendAuditEvent).toHaveBeenCalledWith(
      null,
      'reviewer_term_ended',
      'reviewer:reviewer-1',
      expect.objectContaining({ stakedAmountReturned: 100, earningsKept: 37.5, roundsReleased: 3 })
    );
  });

  test('a failed notice does not undo a completed payout', async () => {
    MinesReviewer.findOneAndUpdate.mockResolvedValue(dueSeat());
    notifyUser.mockRejectedValue(new Error('brevo down'));

    await expect(dropExpiredReviewer(dueSeat())).resolves.toMatchObject({ dropped: true, amount: 100 });
  });
});

describe('backfillMissingTerms', () => {
  // Seats filled before the rotation existed carry no expiry, so a sweep that only
  // looks for expired terms would never reach them and the longest-standing
  // holders would keep their seats forever. They get a full term from now rather
  // than being dropped on the first run for a rule they bonded under afterwards.
  test('gives every seat with no expiry a term counted from now', async () => {
    MinesReviewer.updateMany.mockResolvedValue({ modifiedCount: 4 });
    const now = new Date('2026-12-07T00:00:00.000Z');

    expect(await backfillMissingTerms(now)).toBe(4);
    expect(MinesReviewer.updateMany.mock.calls[0][0]).toEqual({
      stakeStatus: 'active',
      $or: [{ termEndsAt: null }, { termEndsAt: { $exists: false } }],
    });
    expect(MinesReviewer.updateMany.mock.calls[0][1]).toEqual({
      $set: { termStartedAt: now, termEndsAt: new Date(now.getTime() + 19 * DAY) },
    });
  });

  test('a failed backfill never stops the sweep it belongs to', async () => {
    MinesReviewer.updateMany.mockRejectedValue(new Error('mongo down'));

    await expect(backfillMissingTerms()).resolves.toBe(0);
  });
});

describe('expireReviewerTerms', () => {
  test('drops each due seat, oldest term first, after releasing its open rounds', async () => {
    const seats = [
      { _id: 'seat-old', validator_id: 'old-1', stakedAmount: 60, stakeStatus: 'active', termEndsAt: new Date(Date.now() - 3 * DAY) },
      { _id: 'seat-new', validator_id: 'new-2', stakedAmount: 90, stakeStatus: 'active', termEndsAt: new Date(Date.now() - HOUR) },
    ];
    MinesReviewer.find.mockReturnValue(chainable(seats));
    // The claim asks for the pre-image, so the write resolves with the document as
    // it was before the drop: still active, still holding its stake. That
    // pre-image is the amount the job credits back.
    MinesReviewer.findOneAndUpdate.mockImplementation((filter) => Promise.resolve(
      seats.find((s) => s._id === filter._id) || null
    ));
    minesReviewService.releaseReviewerFromOpenAssignments.mockResolvedValue(1);

    const summary = await expireReviewerTerms({ now: new Date() });

    expect(summary).toMatchObject({ due: 2, dropped: 2, mlptsReturned: 150, backfilled: 0 });
    expect(minesReviewService.releaseReviewerFromOpenAssignments.mock.calls.map(([id]) => id))
      .toEqual(['old-1', 'new-2']);
  });

  test('one seat that cannot be dropped does not stop the others', async () => {
    MinesReviewer.find.mockReturnValue(chainable([
      dueSeat({ _id: 'seat-a', validator_id: 'a' }),
      dueSeat({ _id: 'seat-b', validator_id: 'b' }),
    ]));
    MinesReviewer.findOneAndUpdate
      .mockRejectedValueOnce(new Error('write conflict'))
      .mockResolvedValue(dueSeat({ _id: 'seat-b', validator_id: 'b' }));

    const summary = await expireReviewerTerms({ now: new Date() });

    expect(summary.dropped).toBe(1);
    expect(summary.skipped).toEqual([expect.objectContaining({ validatorId: 'a', reason: 'error' })]);
  });

  test('asks for nothing when no seat is due', async () => {
    const summary = await expireReviewerTerms({ now: new Date() });

    expect(summary).toMatchObject({ due: 0, dropped: 0, mlptsReturned: 0 });
    expect(mongoose.startSession).not.toHaveBeenCalled();
  });

  test('does nothing while the rotation is switched off', async () => {
    process.env.MINES_REVIEWER_TERM_ENFORCEMENT = 'false';
    try {
      await expect(expireReviewerTerms()).resolves.toMatchObject({ skipped: true, reason: 'disabled' });
      expect(MinesReviewer.find).not.toHaveBeenCalled();
    } finally {
      delete process.env.MINES_REVIEWER_TERM_ENFORCEMENT;
    }
  });
});

describe('start', () => {
  const original = { ...process.env };
  afterEach(() => {
    process.env = { ...original };
    jest.clearAllMocks();
  });

  test('schedules the rotation hourly, off the other crons', () => {
    start();

    expect(cron.schedule).toHaveBeenCalledWith('17 * * * *', expect.any(Function));
  });

  test('stays quiet when cron is disabled', () => {
    process.env.DISABLE_CRON = '1';
    start();

    expect(cron.schedule).not.toHaveBeenCalled();
  });

  test('honours the opt-out flag', () => {
    process.env.MINES_REVIEWER_TERM_ENFORCEMENT = '0';
    start();

    expect(cron.schedule).not.toHaveBeenCalled();
  });
});
