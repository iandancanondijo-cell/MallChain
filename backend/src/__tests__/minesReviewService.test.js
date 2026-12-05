// Factory mocks (not auto-mock) so tests never touch a real Mongo connection —
// mirrors the pattern in mallpointsAward.test.js.
jest.mock('mongoose', () => ({
  startSession: jest.fn(),
}));
jest.mock('../models/MinesReviewer', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateMany: jest.fn(),
}));
jest.mock('../models/TaskSubmission', () => ({
  findOneAndUpdate: jest.fn(),
  findById: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../models/user', () => ({
  findByIdAndUpdate: jest.fn(),
  // settle() reads the miner and each rewarded reviewer by id
  // (User.findById(...).session(session)) and resolves their wallet through
  // the model's decryptUserPii() static before syncing MallPointAccounts.
  findById: jest.fn(),
  decryptUserPii: jest.fn((user) => user ?? {}),
}));
jest.mock('../models/WalletTransaction', () => ({
  create: jest.fn(),
}));
jest.mock('../models/Campaign', () => ({
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  // campaignLifecycle.completeIfExhausted claims the one-time owner notice here.
  findOneAndUpdate: jest.fn(),
}));
jest.mock('../services/notify', () => ({
  notify: jest.fn(),
  notifyUser: jest.fn().mockResolvedValue(undefined),
}));
// autoAssignReviewers() gates the pool on the admin-approved validator
// allow-list (services/validatorEligibility.js). Left real, requiring it
// pulls models/ValidatorApplication.js into the suite, which blows up at load
// time against this file's deliberately thin mongoose mock (no Schema). Mock
// the service directly: the eligibility rule itself is covered in
// validatorEligibility.test.js.
jest.mock('../services/validatorEligibility', () => ({
  allowedAccountKeys: jest.fn(),
  allowedValidatorMap: jest.fn(),
  getValidatorEligibility: jest.fn(),
}));
// settle() moves MLPTS through mallpointsService; mocked so the suite never
// loads that module's model graph either.
jest.mock('../services/mallpointsService', () => ({
  syncMallPointAccount: jest.fn(),
  requireWalletAddress: jest.fn(),
}));

const mongoose = require('mongoose');
const MinesReviewer = require('../models/MinesReviewer');
const TaskSubmission = require('../models/TaskSubmission');
const User = require('../models/user');
const WalletTransaction = require('../models/WalletTransaction');
const Campaign = require('../models/Campaign');
const validatorEligibility = require('../services/validatorEligibility');
const { syncMallPointAccount } = require('../services/mallpointsService');
const { notifyUser } = require('../services/notify');
const {
  computeWeight,
  autoAssignReviewers,
  assignPendingTasks,
  checkAndResolve,
  voteRewardMlpts,
  MISSED_VOTE_PENALTY,
  SUSPEND_AFTER_MISSES,
} = require('../services/minesReviewService');

// Mimics Mongoose Query chaining: .session()/.lean() can be called in
// either order (or not at all) and the whole thing is awaitable at any
// point. refreshReviewerStats() specifically does
// `.findOne(...).session(session || null).lean()`, which the previous
// version of this helper didn't support (.session() was a terminal,
// already-resolved call with no further chaining).
function chainable(resolvedValue) {
  const node = {
    session: jest.fn(() => node),
    lean: jest.fn().mockResolvedValue(resolvedValue),
    then: (onFulfilled, onRejected) => Promise.resolve(resolvedValue).then(onFulfilled, onRejected),
    catch: (onRejected) => Promise.resolve(resolvedValue).catch(onRejected),
  };
  return node;
}

function fakeTask(overrides = {}) {
  return {
    _id: 'task-1',
    miner_id: 'submitter1',
    campaign_id: null,
    reward_amount: 0,
    reward_currency: 'MLPTS',
    assignment_status: 'voting',
    assigned_validators: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'],
    validator_votes: {},
    votes_yes_weight: 0,
    votes_no_weight: 0,
    voting_deadline: new Date(Date.now() + 60_000),
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mongoose.startSession.mockResolvedValue({
    withTransaction: async (fn) => fn(),
    endSession: jest.fn(),
  });
  Campaign.findById.mockReturnValue(chainable(null));
  Campaign.findByIdAndUpdate.mockReturnValue(chainable({}));
  Campaign.findOneAndUpdate.mockReturnValue(chainable(null));
  WalletTransaction.create.mockResolvedValue([{}]);
  User.findByIdAndUpdate.mockReturnValue(chainable({}));
  MinesReviewer.findOneAndUpdate.mockImplementation(async (query) => ({ validator_id: query.validator_id }));
  MinesReviewer.findOne.mockReturnValue(chainable(null));
  MinesReviewer.updateMany.mockResolvedValue({});
  // autoAssignReviewers() intersects the staked pool with the admin-approved
  // validator allow-list. Default it to "everything in these fixtures is
  // approved" so the pool-size assertions still describe the pre-approval
  // behaviour; the test that wants nobody eligible overrides this.
  validatorEligibility.allowedAccountKeys.mockResolvedValue(
    new Set(Array.from({ length: 10 }, (_, i) => `r${i}`))
  );
  // settle() reads the miner (task.miner_id) and every rewarded reviewer by
  // id, then resolves their wallet via User.decryptUserPii for the MallPoint
  // account sync. One fake account covers all of them.
  User.findById.mockReturnValue(chainable({ _id: 'submitter1', walletAddress: 'mall1submitter' }));
  // settle() claims the task with a conditional update before any money moves.
  // Default the claim to a winner (and echo its $set back) so the payout tests
  // exercise the paid path; the claim-loss test overrides it.
  TaskSubmission.findOneAndUpdate.mockImplementation((_filter, update) => chainable({ ...update.$set }));
  TaskSubmission.findById.mockReturnValue(chainable(null));
});

describe('computeWeight', () => {
  test('scales reputation 0-100 to a 0.2-1.0 weight', () => {
    expect(computeWeight({ mining_reputation: 100 })).toBe(1);
    expect(computeWeight({ mining_reputation: 50 })).toBe(0.5);
  });

  test('floors low/zero reputation at 0.2 so no reviewer is fully zeroed out', () => {
    expect(computeWeight({ mining_reputation: 0 })).toBe(0.2);
    expect(computeWeight({ mining_reputation: 5 })).toBe(0.2);
  });

  test('defaults to the 50-reputation weight when reviewer data is missing', () => {
    expect(computeWeight(undefined)).toBe(0.5);
  });
});

describe('autoAssignReviewers', () => {
  test('picks up to 6 active reviewers and excludes the submitter from the query', async () => {
    const pool = Array.from({ length: 10 }, (_, i) => ({ validator_id: `r${i}` }));
    MinesReviewer.find.mockReturnValue({ lean: jest.fn().mockResolvedValue(pool) });

    const task = fakeTask({ assignment_status: 'none', assigned_validators: [], save: jest.fn().mockResolvedValue() });
    await autoAssignReviewers(task);

    expect(MinesReviewer.find).toHaveBeenCalledWith({
      stakeStatus: 'active',
      validator_id: { $ne: task.miner_id },
    });
    expect(task.assigned_validators).toHaveLength(6);
    expect(task.votes_required).toBe(6);
    expect(task.assignment_status).toBe('assigned');
    expect(task.save).toHaveBeenCalled();
    expect(MinesReviewer.updateMany).toHaveBeenCalled();
  });

  test('assigns fewer than 6 when the eligible pool is smaller', async () => {
    const pool = [{ validator_id: 'r1' }, { validator_id: 'r2' }];
    MinesReviewer.find.mockReturnValue({ lean: jest.fn().mockResolvedValue(pool) });

    const task = fakeTask({ assignment_status: 'none', save: jest.fn().mockResolvedValue() });
    await autoAssignReviewers(task);

    expect(task.assigned_validators).toHaveLength(2);
    expect(task.votes_required).toBe(2);
  });

  test('leaves the task untouched (falls back to admin manual review) when no reviewers are eligible', async () => {
    MinesReviewer.find.mockReturnValue({ lean: jest.fn().mockResolvedValue([]) });

    const task = fakeTask({ assignment_status: 'none', save: jest.fn() });
    await autoAssignReviewers(task);

    expect(task.save).not.toHaveBeenCalled();
    expect(task.assignment_status).toBe('none');
  });
});

describe('assignPendingTasks', () => {
  function claimable(overrides = {}) {
    return fakeTask({ assignment_status: 'none', assigned_validators: [], save: jest.fn().mockResolvedValue(), ...overrides });
  }

  test('claims a fallback task and hands it to the reviewer pool', async () => {
    const pool = Array.from({ length: 6 }, (_, i) => ({ validator_id: `r${i}` }));
    MinesReviewer.find.mockReturnValue({ lean: jest.fn().mockResolvedValue(pool) });
    const claimed = claimable();
    // First claim wins a task; the next claim finds the queue empty, exactly
    // what the conditional update returns once nothing matches the filter.
    TaskSubmission.findOneAndUpdate
      .mockReturnValueOnce(chainable(claimed))
      .mockReturnValue(chainable(null));
    TaskSubmission.updateOne.mockReturnValue(chainable({}));

    const assigned = await assignPendingTasks();

    expect(assigned).toBe(1);
    // The claim keys on the exact fallback state so two concurrent sweeps
    // cannot both win the same task.
    expect(TaskSubmission.findOneAndUpdate).toHaveBeenCalledWith(
      { status: 'manual_review', assignment_status: { $in: ['none', 'pending_assignment'] } },
      { $set: { assignment_status: 'pending_assignment' } },
      expect.any(Object)
    );
    expect(claimed.assigned_validators).toHaveLength(6);
  });

  test('gives the task back to the fallback queue and stops when no reviewer is eligible', async () => {
    MinesReviewer.find.mockReturnValue({ lean: jest.fn().mockResolvedValue([]) });
    const claimed = claimable();
    TaskSubmission.findOneAndUpdate.mockReturnValue(chainable(claimed));
    TaskSubmission.updateOne.mockReturnValue(chainable({}));

    expect(await assignPendingTasks()).toBe(0);
    expect(TaskSubmission.updateOne).toHaveBeenCalledWith(
      { _id: claimed._id },
      { $set: { assignment_status: 'none' } }
    );
  });

  test('stops sweeping after the batch limit instead of looping over a huge queue', async () => {
    const pool = Array.from({ length: 6 }, (_, i) => ({ validator_id: `r${i}` }));
    MinesReviewer.find.mockReturnValue({ lean: jest.fn().mockResolvedValue(pool) });
    TaskSubmission.findOneAndUpdate.mockReturnValue(chainable(claimable()));
    TaskSubmission.updateOne.mockReturnValue(chainable({}));

    const assigned = await assignPendingTasks(3);

    expect(assigned).toBe(3);
    expect(TaskSubmission.findOneAndUpdate).toHaveBeenCalledTimes(3);
  });
});

describe('checkAndResolve — gating', () => {
  test('returns null when the task is not in an assignable/voting state', async () => {
    const task = fakeTask({ assignment_status: 'approved' });
    expect(await checkAndResolve(task)).toBeNull();
    expect(task.save).not.toHaveBeenCalled();
  });

  test('returns null while votes are still incomplete and the deadline has not passed', async () => {
    const task = fakeTask({ validator_votes: { r1: 'yes' } });
    expect(await checkAndResolve(task)).toBeNull();
  });

  test('auto-rejects with an insufficient-quorum reason once the deadline passes without quorum (4 of 6)', async () => {
    const task = fakeTask({
      validator_votes: { r1: 'yes', r2: 'yes', r3: 'yes' }, // 3 of 6 < quorum (4)
      votes_yes_weight: 1.5,
      votes_no_weight: 0,
      voting_deadline: new Date(Date.now() - 1000),
    });

    const resolved = await checkAndResolve(task);

    expect(resolved).toBe(task);
    expect(task.status).toBe('rejected');
    expect(task.assignment_status).toBe('rejected');
    expect(task.rejection_note).toBe('insufficient reviewer quorum');
    expect(task.reward_amount).toBe(0);
  });
});

describe('checkAndResolve — weighted threshold decision', () => {
  test('approves at exactly the 0.60 weighted-yes ratio', async () => {
    const votes = { r1: 'yes', r2: 'yes', r3: 'yes', r4: 'no', r5: 'no', r6: 'no' };
    const task = fakeTask({ validator_votes: votes, votes_yes_weight: 0.6, votes_no_weight: 0.4 });

    const resolved = await checkAndResolve(task);

    expect(resolved.status).toBe('auto_approved');
    expect(resolved.assignment_status).toBe('approved');
  });

  test('rejects just below the 0.60 threshold', async () => {
    const votes = { r1: 'yes', r2: 'yes', r3: 'yes', r4: 'no', r5: 'no', r6: 'no' };
    const task = fakeTask({ validator_votes: votes, votes_yes_weight: 0.59, votes_no_weight: 0.41 });

    const resolved = await checkAndResolve(task);

    expect(resolved.status).toBe('rejected');
    expect(resolved.assignment_status).toBe('rejected');
  });
});

describe('checkAndResolve — reward/penalty payout', () => {
  const APPROVED_VOTES = { r1: 'yes', r2: 'yes', r3: 'yes', r4: 'yes', r5: 'no', r6: 'no' };
  // r1-r4 majority (yes), r5-r6 minority (no) — r6 never actually votes, simulating a no-show instead.

  function approvedTask(overrides = {}) {
    return fakeTask({
      campaign_id: 'camp1',
      validator_votes: { r1: 'yes', r2: 'yes', r3: 'yes', r4: 'yes', r5: 'no' }, // r6 missing = no-show
      votes_yes_weight: 2.0,
      votes_no_weight: 0.5,
      // 5 of 6 voted (>= quorum of 4) — resolution of a no-show only fires
      // once the deadline has passed, per checkAndResolve's gating.
      voting_deadline: new Date(Date.now() - 1000),
      ...overrides,
    });
  }

  test('credits the submitter from the campaign rate_per_task on approval', async () => {
    Campaign.findById.mockReturnValue(chainable({
      _id: 'camp1', status: 'active', rate_per_task: 5, budget_remaining: 100,
    }));
    const task = approvedTask();

    await checkAndResolve(task);

    expect(WalletTransaction.create).toHaveBeenCalledWith(
      [expect.objectContaining({ user_id: 'submitter1', amount: 5, type: 'credit' })],
      expect.any(Object)
    );
    expect(User.findByIdAndUpdate).toHaveBeenCalledWith('submitter1', { $inc: { mlpts_balance: 5 } });
    // GATE 61: the MLPTS credit is only real if the on-chain MallPointAccount
    // was synced from the miner's linked wallet.
    expect(syncMallPointAccount).toHaveBeenCalledWith(
      'mall1submitter',
      5,
      expect.anything(),
      expect.objectContaining({ userId: 'submitter1', flow: 'mines_reviewer_miner_reward' })
    );
  });

  test('tells the campaign owner once when a payout takes the budget under one reward', async () => {
    // The last funded reward has just been paid: the post-debit read sees a
    // remaining budget (0) that no longer covers the 5 MLPTS rate, so this
    // settlement is what exhausted the campaign.
    const drained = {
      _id: 'camp1', creator_id: 'creator1', title: 'Instagram likes',
      status: 'active', rate_per_task: 5, budget_remaining: 0, budget_total: 10,
      completions_count: 1,
    };
    Campaign.findById.mockReturnValue(chainable(drained));
    // completeIfExhausted claims the one-time notice latch; the claimed doc is
    // what announceExhaustion reads afterwards.
    Campaign.findOneAndUpdate.mockReturnValue(chainable({ ...drained, completions_count: 2 }));
    User.findById.mockImplementation(() => chainable({ _id: 'creator1', walletAddress: 'mall1creator' }));

    await checkAndResolve(approvedTask());

    expect(Campaign.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'camp1', exhausted_notified_at: null },
      expect.objectContaining({ $set: expect.objectContaining({ exhausted_notified_at: expect.any(Date) }) }),
      expect.any(Object)
    );
    // announceExhaustion is fire-and-forget after the commit; let its
    // microtasks drain before asserting on the notice.
    await new Promise((resolve) => setImmediate(resolve));
    expect(notifyUser).toHaveBeenCalledTimes(1);
    expect(notifyUser.mock.calls[0][1]).toMatchObject({
      kind: 'campaign',
      category: 'campaigns',
      title: expect.stringMatching(/run out of budget/i),
    });
  });

  test('rewards majority-matching reviewers and credits their mlpts_balance', async () => {
    const task = approvedTask();
    const reward = voteRewardMlpts();

    await checkAndResolve(task);

    // r1-r4 voted 'yes' and the decision was approved => majority match.
    for (const id of ['r1', 'r2', 'r3', 'r4']) {
      expect(MinesReviewer.findOneAndUpdate).toHaveBeenCalledWith(
        { validator_id: id },
        expect.objectContaining({ $inc: { total_earnings: reward } }),
        expect.any(Object)
      );
      expect(User.findByIdAndUpdate).toHaveBeenCalledWith(id, { $inc: { mlpts_balance: reward } });
    }
  });

  test('a vote pays the KSh 0.49 promise converted through the fiat peg, not a fixed MLPTS figure', () => {
    // Default peg 1 MLPTS = KSh 2 → KSh 0.49 pays 0.245 MLPTS.
    expect(voteRewardMlpts()).toBeCloseTo(0.245, 6);
  });

  test('does not reward the minority voter (voted no, task approved)', async () => {
    const task = approvedTask();

    await checkAndResolve(task);

    expect(MinesReviewer.findOneAndUpdate).toHaveBeenCalledWith(
      { validator_id: 'r5' },
      { $set: { missedVoteStreak: 0 } },
      expect.any(Object)
    );
    expect(User.findByIdAndUpdate).not.toHaveBeenCalledWith('r5', expect.anything());
  });

  test('penalizes a no-show reviewer and suspends after 3 consecutive misses', async () => {
    const noShowReviewer = {
      validator_id: 'r6',
      missedVoteStreak: SUSPEND_AFTER_MISSES - 1,
      mining_reputation: 50,
      stakeStatus: 'active',
      save: jest.fn().mockResolvedValue(undefined),
    };
    MinesReviewer.findOne.mockImplementation((query) => {
      if (query.validator_id === 'r6') return chainable(noShowReviewer);
      return chainable(null);
    });

    const task = approvedTask();
    await checkAndResolve(task);

    expect(noShowReviewer.missedVoteStreak).toBe(SUSPEND_AFTER_MISSES);
    expect(noShowReviewer.mining_reputation).toBe(50 - MISSED_VOTE_PENALTY);
    expect(noShowReviewer.stakeStatus).toBe('suspended');
    expect(noShowReviewer.save).toHaveBeenCalled();
  });
});

describe('checkAndResolve — concurrent settle', () => {
  // Two reviewers' deciding votes (or a vote racing the queue's lazy sweep)
  // can reach settle() for the same task at the same time. Only the writer
  // that wins the conditional claim may move money.
  test('a losing claim pays nothing and reports the row the winner settled', async () => {
    TaskSubmission.findOneAndUpdate.mockReturnValue(chainable(null));
    TaskSubmission.findById.mockReturnValue(
      chainable({ _id: 'task-1', status: 'auto_approved', assignment_status: 'approved', reward_amount: 3 })
    );

    const task = fakeTask({
      validator_votes: { r1: 'yes', r2: 'yes', r3: 'yes', r4: 'yes', r5: 'yes', r6: 'yes' },
      votes_yes_weight: 3,
      votes_no_weight: 0,
    });

    const resolved = await checkAndResolve(task);

    expect(WalletTransaction.create).not.toHaveBeenCalled();
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(MinesReviewer.findOneAndUpdate).not.toHaveBeenCalled();
    expect(Campaign.findByIdAndUpdate).not.toHaveBeenCalled();
    // The caller's copy is left as it arrived — stale, but not falsely paid.
    expect(task.assignment_status).toBe('voting');
    expect(resolved.assignment_status).toBe('approved');
  });

  test('a winning claim writes the terminal status with the vote still open', async () => {
    const task = fakeTask({
      validator_votes: { r1: 'yes', r2: 'yes', r3: 'yes', r4: 'yes', r5: 'yes', r6: 'yes' },
      votes_yes_weight: 3,
      votes_no_weight: 0,
    });

    await checkAndResolve(task);

    expect(TaskSubmission.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'task-1', assignment_status: { $in: ['assigned', 'voting'] } },
      expect.objectContaining({
        $set: expect.objectContaining({ status: 'auto_approved', assignment_status: 'approved' }),
      }),
      expect.any(Object)
    );
  });
});
