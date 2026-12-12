/**
 * Reviewer capacity, end to end: the backlog arithmetic that opens a poll, the
 * ballot, and what a passed poll actually changes.
 *
 * These run against a real in-memory MongoDB rather than mocked models on
 * purpose. The safety properties of this feature are all conditional writes —
 * a second ballot from the same seat must be refused by the document filter, two
 * sweeps must not grant the bonus twice, an applicant who applied after the
 * ballot opened (or who was rejected while it ran) must not be approved by it.
 * A mock of findOneAndUpdate would let every one of those pass while the real
 * query was wrong, which is the exact class of bug this file exists to catch.
 *
 * What is NOT mocked: minesReviewService — its reviewer-count read is the other
 * half of the grant, so a poll that "passed" without changing what
 * autoAssignReviewers uses would be theatre. services/validatorEligibility is
 * stubbed at its single entry point (allowAll) so this file can vary the
 * platform's approval verdict without the User/PII graph; the applications
 * themselves are real rows, because the grant writes them.
 */
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const os = require('os');

jest.mock('../services/notify', () => ({
  notify: jest.fn().mockResolvedValue({}),
  notifyUser: jest.fn().mockResolvedValue({}),
}));
jest.mock('../services/auditChainService', () => ({
  appendAuditEvent: jest.fn().mockResolvedValue({}),
}));
// The approval half keeps its own query (and its own tests); allowAll() decides
// the verdict per test so this file can vary "approved" without a User graph.
jest.mock('../services/validatorEligibility', () => ({
  allowedAccountKeys: jest.fn(),
  allowedValidatorMap: jest.fn(),
  getValidatorEligibility: jest.fn(),
}));
// Reached only through minesReviewService's settlement paths; left real it would
// pull the chain-node config into a test that moves no money.
jest.mock('../services/mallpointsService', () => ({
  syncMallPointAccount: jest.fn().mockResolvedValue({}),
  requireWalletAddress: jest.fn(),
}));

const MinesReviewer = require('../models/MinesReviewer');
const TaskSubmission = require('../models/TaskSubmission');
const ValidatorApplication = require('../models/ValidatorApplication');
const ReviewCapacityPoll = require('../models/ReviewCapacityPoll');
const ReviewCapacityState = require('../models/ReviewCapacityState');
const validatorEligibility = require('../services/validatorEligibility');
const minesReviewService = require('../services/minesReviewService');
const { notifyUser } = require('../services/notify');
const capacity = require('../services/reviewCapacityService');

const NOW = new Date('2026-12-07T12:00:00.000Z');
const BASE = minesReviewService.REVIEWERS_PER_TASK;            // 6
const CEILING = minesReviewService.REVIEWERS_PER_TASK_CEILING; // 12
const HOUR = 3600 * 1000;

let mongod;

/** Accounts are keyed by their Mongo id as a hex string, exactly as the JWT carries it. */
function accountId() {
  return new mongoose.Types.ObjectId().toString();
}

/** One second past the poll's window — when the sweep would first find it due. */
function afterClose(poll) {
  return new Date(new Date(poll.closesAt).getTime() + 1000);
}

function seat(validatorId, stakedAmount, overrides = {}) {
  return MinesReviewer.create({
    validator_id: validatorId,
    stakedAmount,
    minRequiredStake: 50,
    stakeStatus: 'active',
    termStartedAt: NOW,
    termEndsAt: new Date(NOW.getTime() + 19 * 24 * HOUR),
    ...overrides,
  });
}

/** An open review round still owed `owed` votes. */
function owedRound(minerId, owed) {
  return TaskSubmission.create({
    miner_id: minerId,
    task_type: 'image_proof',
    status: 'manual_review',
    assignment_status: 'voting',
    votes_required: owed,
    assigned_validators: Array.from({ length: owed }, (_, i) => `elsewhere-${i}`),
    validator_votes: {},
  });
}

function application(validatorId, status) {
  return ValidatorApplication.create({
    applicantAddress: `mall1${status}${validatorId.slice(-6)}`,
    moniker: `node-${validatorId.slice(-6)}`,
    userId: validatorId,
    status,
  });
}

/** The platform's approval verdict: these accounts are approved validators. */
function allowAll(ids) {
  validatorEligibility.allowedAccountKeys.mockResolvedValue(new Set(ids.map(String)));
}

/**
 * `n` seated reviewers carrying a backlog exactly big enough to trip the trigger.
 * By default the last seat is staked-but-unapproved (with a pending application),
 * which is the account a YES can act on.
 */
async function pool(n, { backlog = true, applicant = true, bond = (i) => 50 + i * 10 } = {}) {
  const ids = Array.from({ length: n }, accountId);
  for (let i = 0; i < n; i += 1) await seat(ids[i], bond(i));
  const approvedCount = applicant ? n - 1 : n;
  for (let i = 0; i < approvedCount; i += 1) await application(ids[i], 'approved');
  const pendingApplicant = applicant ? ids[n - 1] : null;
  if (pendingApplicant) await application(pendingApplicant, 'pending');
  allowAll(ids.slice(0, approvedCount));
  if (backlog) await owedRound('miner-1', n * capacity.TRIGGER_VOTES);
  return { ids, applicant: pendingApplicant };
}

/** Opens a poll over `pool(...)` and casts `votes` in seat order. */
async function openedPollWithBallots(n, votes, options = {}) {
  const { ids, applicant } = await pool(n, options);
  const { poll } = await capacity.openPoll({ now: NOW });
  for (let i = 0; i < votes.length; i += 1) {
    await capacity.castVote({ pollId: poll._id, userId: ids[i], option: votes[i], now: NOW });
  }
  return { poll, ids, applicant };
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
  // mongodb driver 7.6.0's client-metadata handshake fails under Jest only — the
  // explicit adapter is the documented workaround (see kyc.model.test.js).
  await mongoose.connect(mongod.getUri(), { runtimeAdapters: { os } });
}, 90000);

afterAll(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
}, 30000);

beforeEach(async () => {
  jest.clearAllMocks();
  await Promise.all([
    MinesReviewer.deleteMany({}),
    TaskSubmission.deleteMany({}),
    ValidatorApplication.deleteMany({}),
    ReviewCapacityPoll.deleteMany({}),
    ReviewCapacityState.deleteMany({}),
  ]);
});

afterEach(() => {
  validatorEligibility.allowedAccountKeys.mockReset();
});

describe('measure() — the trigger', () => {
  test('reads the backlog as votes owed per reviewer and the minutes they cost', async () => {
    const { ids, applicant } = await pool(3);

    const view = await capacity.measure({ now: NOW });

    expect(view).toMatchObject({
      reviewers_per_task: BASE,
      ceiling: CEILING,
      staked_reviewers: 3,
      eligible_reviewers: 2,
      open_vote_slots: 15,
      votes_per_reviewer: 8,
      minutes_per_vote: capacity.MINUTES_PER_VOTE,
      trigger_votes: capacity.TRIGGER_VOTES,
      band_minutes: capacity.BAND_MINUTES,
      overloaded: true,
      allow_list_readable: true,
    });
    expect(view.minutes_to_clear).toBe(Math.round(8 * capacity.MINUTES_PER_VOTE * 10) / 10);
    expect(view.approvable_accounts).toEqual([applicant]);
    expect(view.pending_applicants).toBe(1);
    expect(ids).toHaveLength(3);
  });

  test('does not flag a pool that owes fewer than the trigger per reviewer', async () => {
    const { ids } = await pool(2, { backlog: false, applicant: false });
    await owedRound('miner-1', 2); // 1 vote each

    const view = await capacity.measure({ now: NOW });
    expect(view.eligible_reviewers).toBe(2);
    expect(view.votes_per_reviewer).toBe(1);
    expect(view.overloaded).toBe(false);
    expect(capacity.pollOpenBlockers(view)).toBe('not_overloaded');
    expect(ids).toHaveLength(2);
  });

  // The trigger is the binding half at the shipped rates (5 votes × 2.5 min is
  // already past the 3-minute band), so the boundary is pinned exactly: one vote
  // short of it is not a mandate, and landing on it is.
  test('trips on the trigger and not one vote before it', async () => {
    const { ids } = await pool(2, { backlog: false, applicant: false });
    await owedRound('miner-1', (capacity.TRIGGER_VOTES - 1) * ids.length);

    expect((await capacity.measure({ now: NOW })).overloaded).toBe(false);

    await TaskSubmission.deleteMany({});
    await owedRound('miner-1', capacity.TRIGGER_VOTES * ids.length);

    expect((await capacity.measure({ now: NOW })).overloaded).toBe(true);
  });

  test('counts the unassigned queue at a full round each', async () => {
    await pool(2);
    await TaskSubmission.create([
      { miner_id: 'miner-2', status: 'manual_review', assignment_status: 'none' },
      { miner_id: 'miner-3', status: 'manual_review', assignment_status: 'pending_assignment' },
    ], { ordered: true });

    const view = await capacity.measure({ now: NOW });
    expect(view.unassigned_submissions).toBe(2);
    expect(view.projected_vote_slots).toBe(10 + 2 * BASE);
  });

  test('names only the staked applicants with an application on file', async () => {
    const { applicant } = await pool(3);
    await seat(accountId(), 90); // bonded, but nobody asked to be a validator

    const view = await capacity.measure({ now: NOW });
    expect(view.approvable_accounts).toEqual([applicant]);
    expect(view.pending_applicants).toBe(1);
  });

  test('refuses to conclude anything while the approval list is unreadable', async () => {
    await pool(2);
    validatorEligibility.allowedAccountKeys.mockRejectedValue(new Error('mongo down'));

    const view = await capacity.measure({ now: NOW });
    expect(view.eligible_reviewers).toBeNull();
    expect(view.allow_list_readable).toBe(false);
    expect(view.overloaded).toBe(false);
    expect(capacity.pollOpenBlockers(view)).toBe('approval_list_unreadable');
  });

  test('a pool with no approved seat has nobody to ballot', async () => {
    const { applicant } = await pool(1);
    allowAll([]); // the one seat is staked but unapproved

    const view = await capacity.measure({ now: NOW });
    expect(view.staked_reviewers).toBe(1);
    expect(view.votes_per_reviewer).toBeNull();
    expect(capacity.pollOpenBlockers(view)).toBe('no_eligible_reviewers');
    expect(view.approvable_accounts).toEqual([applicant]);
  });

  test('an empty pool is reported as such', async () => {
    allowAll([]);
    const view = await capacity.measure({ now: NOW });
    expect(capacity.pollOpenBlockers(view)).toBe('no_staked_reviewers');
  });
});

describe('openPoll()', () => {
  test('writes the measurement into the question it asks', async () => {
    const { applicant } = await pool(3);

    const { opened, poll } = await capacity.openPoll({ now: NOW });

    expect(opened).toBe(true);
    expect(poll.status).toBe('open');
    expect(poll.proposal).toMatchObject({
      extraReviewersPerTask: capacity.STEP,
      reviewersPerTaskBefore: BASE,
      reviewersPerTaskAfter: BASE + capacity.STEP,
      ceiling: CEILING,
      autoApproveStakedApplicants: true,
    });
    expect(poll.question).toContain(`${BASE} to ${BASE + capacity.STEP}`);
    expect(poll.question).toContain('1 account already holding a review stake');
    expect(poll.trigger).toMatchObject({
      votesPerReviewer: 8,
      pendingApplicants: 1,
      approvableAccounts: [applicant],
    });
    // A day to vote; a third of the pool has to show up for it to count.
    expect(new Date(poll.closesAt).getTime()).toBe(NOW.getTime() + capacity.VOTING_HOURS * HOUR);
    expect(poll.electorate).toBe(3);
    expect(poll.quorum).toBe(Math.ceil(3 * capacity.QUORUM_SHARE));
  });

  test('notifies every seat that holds a vote, and no seat that does not', async () => {
    const { ids } = await pool(3);
    await seat(accountId(), 50, { stakeStatus: 'suspended' });

    await capacity.openPoll({ now: NOW });

    expect(notifyUser).toHaveBeenCalledTimes(3);
    expect(notifyUser.mock.calls.map((call) => String(call[0]._id)).sort())
      .toEqual(ids.map(String).sort());
    const [, event] = notifyUser.mock.calls[0];
    expect(event.kind).toBe('governance');
    expect(event.body).toMatch(/waiting per reviewer/);
    expect(event.body).not.toMatch(/undefined|NaN/);
  });

  test('does not open a second poll while one is running', async () => {
    await pool(2);
    const first = await capacity.openPoll({ now: NOW });

    const second = await capacity.openPoll({ now: new Date(NOW.getTime() + 60000) });

    expect(second).toMatchObject({
      opened: false, reason: 'poll_already_open', pollId: String(first.poll._id),
    });
    expect(await ReviewCapacityPoll.countDocuments({})).toBe(1);
  });

  test('waits out the cooldown after a poll has been decided', async () => {
    const cooldownUntil = new Date(NOW.getTime() + HOUR);
    await ReviewCapacityPoll.create({
      status: 'rejected',
      openedAt: new Date(NOW.getTime() - HOUR),
      closesAt: new Date(NOW.getTime() - 60000),
      decidedAt: new Date(NOW.getTime() - 60000),
      cooldownUntil,
      electorate: 2,
      quorum: 1,
    });
    await pool(2);

    const res = await capacity.openPoll({ now: NOW });
    expect(res).toMatchObject({ opened: false, reason: 'cooldown' });
    expect(res.cooldownUntil).toBe(cooldownUntil.toISOString());
  });

  test('will not ask for a raise the ceiling cannot grant', async () => {
    const { ids } = await pool(3, { applicant: false });
    await ReviewCapacityState.create({ _id: 'singleton', bonusReviewers: CEILING - BASE });

    const res = await capacity.openPoll({ now: NOW });
    expect(res).toMatchObject({ opened: false, reason: 'at_ceiling' });

    // ... but approvals on their own are still worth asking about.
    const lateApplicant = accountId();
    await seat(lateApplicant, 70);
    await application(lateApplicant, 'pending');
    const withApplicants = await capacity.openPoll({ now: NOW });
    expect(withApplicants.opened).toBe(true);
    expect(withApplicants.poll.proposal).toMatchObject({
      extraReviewersPerTask: 0,
      reviewersPerTaskBefore: CEILING,
      reviewersPerTaskAfter: CEILING,
    });
    expect(withApplicants.poll.question).toContain('Keep the reviewers');
    expect(withApplicants.poll.trigger.approvableAccounts).toEqual([lateApplicant]);
    expect(ids).toHaveLength(3);
  });
});

describe('castVote()', () => {
  test('weights each ballot by the bond behind it', async () => {
    const big = accountId();
    const small = accountId();
    await seat(big, 100);
    await seat(small, 50);
    await application(big, 'approved');
    await application(small, 'approved');
    allowAll([big, small]);
    await owedRound('miner-1', 10);
    const { poll } = await capacity.openPoll({ now: NOW });

    const yes = await capacity.castVote({ pollId: poll._id, userId: big, option: 'yes', now: NOW });
    const no = await capacity.castVote({ pollId: poll._id, userId: small, option: 'no', now: NOW });

    expect(yes.weight).toBe(100);
    expect(no.weight).toBe(50);
    const after = await ReviewCapacityPoll.findById(poll._id).lean();
    expect(after).toMatchObject({ yesWeight: 100, noWeight: 50, yesCount: 1, noCount: 1 });
  });

  test('an unbonded seat still casts one full ballot', async () => {
    const { poll, ids } = await openedPollWithBallots(2, [], { bond: (i) => (i === 0 ? 0 : 50) });

    const res = await capacity.castVote({ pollId: poll._id, userId: ids[0], option: 'yes', now: NOW });
    // stakeWeight() falls back to the minimum bond, so a seat whose number is
    // unreadable is worth a vote rather than silenced by a data problem.
    expect(res.weight).toBe(50);
  });

  test('refuses an account with no active stake', async () => {
    const { poll } = await openedPollWithBallots(2, []);
    const outsider = await seat(accountId(), 80, { stakeStatus: 'unstaked' });

    const res = await capacity.castVote({
      pollId: poll._id, userId: outsider.validator_id, option: 'yes', now: NOW,
    });
    expect(res).toMatchObject({ ok: false, code: 'not_staked' });
    expect(await ReviewCapacityPoll.findById(poll._id).then((p) => p.votes)).toHaveLength(0);
  });

  test('refuses a second ballot from the same seat without moving the tally', async () => {
    const { poll, ids } = await openedPollWithBallots(2, []);

    const first = await capacity.castVote({ pollId: poll._id, userId: ids[0], option: 'yes', now: NOW });
    const twice = await capacity.castVote({ pollId: poll._id, userId: ids[0], option: 'no', now: NOW });

    expect(first.ok).toBe(true);
    expect(twice).toMatchObject({ ok: false, code: 'already_voted', option: 'yes' });
    const after = await ReviewCapacityPoll.findById(poll._id).lean();
    expect(after.yesWeight).toBe(50);
    expect(after.noWeight).toBe(0);
    expect(after.votes).toHaveLength(1);
  });

  test('refuses a ballot that arrives after the window closed', async () => {
    const { poll, ids } = await openedPollWithBallots(2, []);

    const res = await capacity.castVote({ pollId: poll._id, userId: ids[0], option: 'yes', now: afterClose(poll) });
    expect(res).toMatchObject({ ok: false, code: 'closed' });
    expect(await ReviewCapacityPoll.findById(poll._id).then((p) => p.votes)).toHaveLength(0);
  });

  test('refuses anything that is not yes or no', async () => {
    const { poll } = await openedPollWithBallots(2, []);
    const res = await capacity.castVote({ pollId: poll._id, userId: accountId(), option: 'maybe', now: NOW });
    expect(res).toMatchObject({ ok: false, code: 'bad_option' });
  });
});

describe('closeDuePolls()', () => {
  test('changes nothing when the pool did not show up', async () => {
    const { poll, applicant } = await openedPollWithBallots(4, ['yes']); // quorum 2 of 4

    const results = await capacity.closeDuePolls({ now: afterClose(poll) });

    expect(results[0]).toMatchObject({ closed: true, status: 'expired', reason: 'no_quorum', ballots: 1 });
    expect(await ReviewCapacityState.findOne({ _id: 'singleton' })).toBeNull();
    expect(await minesReviewService.effectiveReviewersPerTask()).toBe(BASE);
    // An expired poll is not a mandate, so the applicant stays where they were.
    expect(await ValidatorApplication.findOne({ userId: applicant })).toMatchObject({ status: 'pending' });
    const [, lastNotice] = notifyUser.mock.calls[notifyUser.mock.calls.length - 1];
    expect(lastNotice.title).toMatch(/without enough ballots/);
  });

  test('a NO leaves the rule and every application untouched', async () => {
    const { poll, applicant } = await openedPollWithBallots(3, ['no', 'no']);

    const results = await capacity.closeDuePolls({ now: afterClose(poll) });

    expect(results[0]).toMatchObject({ closed: true, status: 'rejected', reason: 'majority_no' });
    expect(await minesReviewService.effectiveReviewersPerTask()).toBe(BASE);
    expect(await ValidatorApplication.findOne({ userId: applicant })).toMatchObject({ status: 'pending' });
  });

  test('a YES raises the assignment rule and approves the waiting seat', async () => {
    const { poll, applicant } = await openedPollWithBallots(3, ['yes', 'yes']);

    const results = await capacity.closeDuePolls({ now: afterClose(poll) });

    expect(results[0]).toMatchObject({
      closed: true, status: 'approved', reason: 'majority_yes', applicantsApproved: 1,
    });
    // The grant is real where it matters: the next submission is assigned to more seats.
    const state = await ReviewCapacityState.findOne({ _id: 'singleton' }).lean();
    expect(state.bonusReviewers).toBe(capacity.STEP);
    expect(state.lastPollId).toEqual(poll._id);
    expect(await minesReviewService.effectiveReviewersPerTask()).toBe(BASE + capacity.STEP);

    const approved = await ValidatorApplication.findOne({ userId: applicant }).lean();
    expect(approved).toMatchObject({ status: 'approved', isActiveValidator: true });
    expect(approved.reviewer).toBe(`capacity-poll:${poll._id}`);
    expect(approved.reviewNotes).toContain('stake weight');

    const decided = await ReviewCapacityPoll.findById(poll._id).lean();
    expect(decided.outcome).toMatchObject({
      approved: true, bonusReviewers: capacity.STEP, reviewersPerTask: BASE + capacity.STEP,
    });
    expect(decided.outcome.approvedAccounts).toEqual([applicant]);
    const [, lastNotice] = notifyUser.mock.calls[notifyUser.mock.calls.length - 1];
    expect(lastNotice.body).toContain(`${BASE + capacity.STEP} reviewers`);
  });

  test('the larger stake wins over the larger headcount', async () => {
    const { poll } = await openedPollWithBallots(4, ['yes', 'no', 'no'], { bond: (i) => (i === 0 ? 500 : 50) });

    const results = await capacity.closeDuePolls({ now: afterClose(poll) });

    // 1 ballot of 500 MLPTS beats 2 of 50 each — weight, not show of hands.
    expect(results[0]).toMatchObject({ status: 'approved', reason: 'majority_yes' });
    expect(await minesReviewService.effectiveReviewersPerTask()).toBe(BASE + capacity.STEP);
  });

  test('an even split by stake is decided against growing the pool', async () => {
    const { poll } = await openedPollWithBallots(4, ['yes', 'no'], { bond: () => 50 });

    const results = await capacity.closeDuePolls({ now: afterClose(poll) });
    const decided = await ReviewCapacityPoll.findById(poll._id).lean();

    expect(results[0]).toMatchObject({ status: 'rejected', reason: 'tie' });
    expect(new Date(decided.cooldownUntil).getTime()).toBe(afterClose(poll).getTime() + capacity.COOLDOWN_HOURS * HOUR);
    expect(await minesReviewService.effectiveReviewersPerTask()).toBe(BASE);
  });

  test('does not approve anyone who applied after the ballot opened', async () => {
    const { poll, applicant } = await openedPollWithBallots(3, ['yes', 'yes']);
    const late = accountId();
    await seat(late, 60);
    await application(late, 'pending');

    await capacity.closeDuePolls({ now: afterClose(poll) });

    expect(await ValidatorApplication.findOne({ userId: applicant })).toMatchObject({ status: 'approved' });
    expect(await ValidatorApplication.findOne({ userId: late })).toMatchObject({ status: 'pending' });
  });

  test('skips an applicant an admin rejected while the poll was running', async () => {
    const { poll, applicant } = await openedPollWithBallots(4, ['yes', 'yes', 'yes']);
    await ValidatorApplication.updateOne({ userId: applicant }, { $set: { status: 'rejected' } });

    const results = await capacity.closeDuePolls({ now: afterClose(poll) });

    // The raise still lands; only that one approval is refused.
    expect(results[0]).toMatchObject({ status: 'approved', applicantsApproved: 0 });
    expect(await minesReviewService.effectiveReviewersPerTask()).toBe(BASE + capacity.STEP);
    expect(await ValidatorApplication.findOne({ userId: applicant })).toMatchObject({ status: 'rejected' });
  });

  test('a second sweep cannot grant the same mandate twice', async () => {
    const { poll } = await openedPollWithBallots(3, ['yes', 'yes']);

    const first = await capacity.closeDuePolls({ now: afterClose(poll) });
    const second = await capacity.closeDuePolls({ now: afterClose(poll) });

    expect(first).toHaveLength(1);
    expect(second).toEqual([]);
    expect(await ReviewCapacityState.findOne({ _id: 'singleton' }).then((s) => s.bonusReviewers)).toBe(capacity.STEP);
  });

  test('clamps the grant at the ceiling written into the poll', async () => {
    const { poll } = await openedPollWithBallots(3, ['yes', 'yes']);
    // An admin had already raised the rule by hand to one short of the ceiling.
    await ReviewCapacityState.create({ _id: 'singleton', bonusReviewers: CEILING - BASE - 1 });

    await capacity.closeDuePolls({ now: afterClose(poll) });

    expect(await ReviewCapacityState.findOne({ _id: 'singleton' }).then((s) => s.bonusReviewers)).toBe(CEILING - BASE);
    expect(await minesReviewService.effectiveReviewersPerTask()).toBe(CEILING);
  });

  test('records an approval whose grant failed instead of pretending nothing happened', async () => {
    const { poll } = await openedPollWithBallots(3, ['yes', 'yes']);
    const real = ReviewCapacityState.findOneAndUpdate;
    ReviewCapacityState.findOneAndUpdate = jest.fn().mockRejectedValue(new Error('write concern'));

    const results = await capacity.closeDuePolls({ now: afterClose(poll) });
    ReviewCapacityState.findOneAndUpdate = real;

    const stored = await ReviewCapacityPoll.findById(poll._id).lean();
    expect(results[0]).toMatchObject({ closed: true });
    expect(stored.status).toBe('approved');
    expect(stored.outcome.reason).toBe('majority_yes_apply_failed');
  });
});

describe('cancelPoll()', () => {
  test('an admin stop costs the same cooldown a lost vote would', async () => {
    await pool(2);
    const { poll } = await capacity.openPoll({ now: NOW });

    const res = await capacity.cancelPoll({
      pollId: poll._id, actor: { _id: accountId(), role: 'admin' }, reason: 'backlog cleared', now: NOW,
    });
    const again = await capacity.cancelPoll({ pollId: poll._id, actor: { _id: accountId(), role: 'admin' }, now: NOW });

    expect(res.ok).toBe(true);
    expect(res.poll).toMatchObject({ status: 'cancelled', cancelReason: 'backlog cleared' });
    expect(again).toMatchObject({ ok: false, code: 'not_open' });
    expect(new Date(res.poll.cooldownUntil).getTime()).toBe(NOW.getTime() + capacity.COOLDOWN_HOURS * HOUR);
    expect(await minesReviewService.effectiveReviewersPerTask()).toBe(BASE);
  });
});

describe('currentView()', () => {
  test('shows the numbers a ballot needs, plus the caller\'s own vote', async () => {
    const { ids } = await pool(3);
    const { poll } = await capacity.openPoll({ now: NOW });
    await capacity.castVote({ pollId: poll._id, userId: ids[0], option: 'no', now: NOW });

    const view = await capacity.currentView({ userId: ids[0], now: NOW });

    expect(view.snapshot.votes_per_reviewer).toBe(8);
    expect(view.blocker).toBe('poll_already_open');
    expect(view.bonus_reviewers).toBe(0);
    expect(view.open_poll).toMatchObject({ _id: poll._id, status: 'open', my_ballot: 'no' });
    expect(view.can_vote).toBe(true);
    expect(view.recent).toEqual([]);
    expect(view.next_poll_at).toBeNull();
  });

  test('a signed-out visitor sees the argument but holds no ballot', async () => {
    await pool(2);
    await capacity.openPoll({ now: NOW });

    const view = await capacity.currentView({ userId: null, now: NOW });
    expect(view.open_poll.my_ballot).toBeNull();
    expect(view.can_vote).toBe(false);
  });

  test('explains why nothing is on the table', async () => {
    await pool(2, { backlog: false });
    await owedRound('miner-1', 2);

    const view = await capacity.currentView({ userId: null, now: NOW });
    expect(view.open_poll).toBeNull();
    expect(view.blocker).toBe('not_overloaded');
  });

  test('lists decided polls with their result', async () => {
    const { poll } = await openedPollWithBallots(4, ['yes']);
    await capacity.closeDuePolls({ now: afterClose(poll) });

    const view = await capacity.currentView({ userId: null, now: afterClose(poll) });
    expect(view.recent).toHaveLength(1);
    expect(view.recent[0]).toMatchObject({ status: 'expired', yesCount: 1, noCount: 0, quorum: 2 });
  });
});

describe('sweep()', () => {
  test('closes what is due and asks again only once the cooldown has run', async () => {
    const { ids } = await pool(3);
    const { poll } = await capacity.openPoll({ now: NOW });
    await capacity.castVote({ pollId: poll._id, userId: ids[0], option: 'no', now: NOW });
    await capacity.castVote({ pollId: poll._id, userId: ids[1], option: 'no', now: NOW });

    const first = await capacity.sweep({ now: afterClose(poll) });
    expect(first.closed[0]).toMatchObject({ status: 'rejected' });
    expect(first.opened).toMatchObject({ opened: false, reason: 'cooldown' });

    // Cooldown over, backlog unchanged: the queue may ask again.
    const later = await capacity.sweep({ now: new Date(afterClose(poll).getTime() + capacity.COOLDOWN_HOURS * HOUR + 60000) });
    expect(later.closed).toEqual([]);
    expect(later.opened.opened).toBe(true);
    expect(await ReviewCapacityPoll.countDocuments({ status: 'open' })).toBe(1);
  });
});
