const mongoose = require('mongoose');
const MinesReviewer = require('../models/MinesReviewer');
const TaskSubmission = require('../models/TaskSubmission');
const User = require('../models/user');
const WalletTransaction = require('../models/WalletTransaction');
const Campaign = require('../models/Campaign');
const { notify } = require('./notify');
const campaignLifecycle = require('./campaignLifecycle');
const { syncMallPointAccount, requireWalletAddress } = require('./mallpointsService');
const { getMallpointPriceKes } = require('./economyConstants');
const validatorEligibility = require('./validatorEligibility');
const logger = require('../utils/logger');

/**
 * Mines "Proof Reviewer" content-review game: random assignment to a few reviewers,
 * reputation-weighted voting with a majority threshold, and reward/penalty
 * payout. Builds on top of the pre-existing (previously unwired) task
 * assignment/voting scaffolding in routes/taskAssignment.js and
 * models/TaskSubmission.js.
 *
 * All numeric policy knobs below are placeholders proposed for this first
 * cut — tune via env vars once real usage data exists.
 */
const MIN_REVIEWER_STAKE = Number(process.env.MINES_REVIEWER_MIN_STAKE || 50); // MLPTS
// The reviewer earns a KES-denominated reward: every vote that matches the
// weighted majority pays VOTE_REWARD_KES worth of Mallpoints. Wallets hold
// MLPTS, so the KES promise converts through the fiat peg (services/economyConstants)
// at settlement time, not at module load — a deployment that moves
// MALLPOINT_PRICE_KES changes what a vote pays without a restart.
const VOTE_REWARD_KES = Number(process.env.MINES_REVIEWER_VOTE_REWARD_KES || 0.49);
const APPROVAL_THRESHOLD = Number(process.env.MINES_REVIEWER_THRESHOLD || 0.6); // weighted-yes ratio needed to approve
const MISSED_VOTE_PENALTY = 5; // reputation points deducted for a no-show
const SUSPEND_AFTER_MISSES = 3; // consecutive no-shows before stake is suspended
const REVIEWERS_PER_TASK = 6;
// The highest a passed capacity poll may raise the number above that (see
// jobs/reviewCapacityPoll.js). A ceiling is the only thing stopping a run of
// YES votes from turning every submission into a survey of the whole pool, which
// would slow assignment down instead of relieving the backlog it was voted for.
const REVIEWERS_PER_TASK_CEILING = Number(process.env.MINES_REVIEWERS_PER_TASK_CEILING || 12);
const VOTING_WINDOW_MS = 48 * 60 * 60 * 1000; // matches the existing manual-assign convention
// A reviewer seat is a fixed term, not a permanent licence: the pool is small,
// the work is paid, and everyone approved should get a turn at it. At the end of
// REVIEWER_TERM_DAYS jobs/reviewerTerm.js releases the whole stake and the
// account waits REVIEWER_RESTAKE_COOLDOWN_HOURS before bonding again.
const REVIEWER_TERM_DAYS = Number(process.env.MINES_REVIEWER_TERM_DAYS || 19);
const REVIEWER_RESTAKE_COOLDOWN_HOURS = Number(process.env.MINES_REVIEWER_RESTAKE_COOLDOWN_HOURS || 12);

/** When a term that starts (or started) at `from` stops. */
function reviewerTermEndsAt(from = new Date()) {
  return new Date(from.getTime() + REVIEWER_TERM_DAYS * 24 * 60 * 60 * 1000);
}

/** Earliest date a seat that was given up at `droppedAt` may be filled again. */
function reviewerRestakeEligibleAt(droppedAt = new Date()) {
  return new Date(droppedAt.getTime() + REVIEWER_RESTAKE_COOLDOWN_HOURS * 60 * 60 * 1000);
}

/**
 * How many reviewers a submission goes to right now: the base rule plus whatever
 * a passed capacity poll granted (models/ReviewCapacityState.js).
 *
 * Read per assignment rather than cached, because the grant has to take effect on
 * the next submission and not on the next deploy. An unreadable state document
 * falls back to the constant — losing the bonus is a slowdown, whereas inventing
 * one would pay reviewers who were never voted in.
 */
async function effectiveReviewersPerTask() {
  try {
    // Required lazily: this module is loaded by route files whose tests stub the
    // model layer, and a capacity-poll schema must not be a load-time dependency
    // of reviewing a submission.
    const ReviewCapacityState = require('../models/ReviewCapacityState');
    const state = await ReviewCapacityState.findOne({ _id: 'singleton' }).lean();
    const bonus = Math.max(0, Math.floor(Number(state?.bonusReviewers) || 0));
    return Math.min(REVIEWERS_PER_TASK + bonus, REVIEWERS_PER_TASK_CEILING);
  } catch (err) {
    logger.warn('minesReviewService', 'reviewer capacity state unreadable, using the base rule', {
      error: err.message, reviewersPerTask: REVIEWERS_PER_TASK,
    });
    return REVIEWERS_PER_TASK;
  }
}

function voteRewardMlpts() {
  const priceKes = getMallpointPriceKes();
  if (!(priceKes > 0)) return 0;
  return Math.round((VOTE_REWARD_KES / priceKes) * 1000) / 1000;
}

/**
 * What a seat counts for in a task's review pool: the bond it actually holds.
 * A row whose bond is no longer recorded falls back to the minimum its bond had
 * to reach to open the seat, so a reviewer is never paid a zero share for work
 * they did while seated.
 */
function stakeWeight(reviewer) {
  const staked = Number(reviewer?.stakedAmount);
  if (staked > 0) return staked;
  const minimum = Number(reviewer?.minRequiredStake);
  return minimum > 0 ? minimum : 0;
}

/**
 * Split one task's reviewer pool by stake: bond a 100 MLPTS seat and the same
 * vote pays exactly twice what a 50 MLPTS seat pays.
 *
 * Weights are the reviewers whose vote matched the majority, so the pool stays
 * `matcherCount × voteRewardMlpts()` — the same total a task issued under the
 * flat per-vote rule. Only the distribution changes; no task ever pays more
 * because some reviewer bonded more, and dissenters and no-shows still get
 * nothing.
 *
 * MLPTS are handed out in 0.001 units, so the split is computed in milli-MLPTS
 * and the units left over by rounding go to the largest remainders (a tie going
 * to the bigger bond). Σ shares therefore equals the pool exactly — rounding can
 * neither mint a fraction nor strand one.
 *
 * @param {number} poolMlpts total to divide
 * @param {Array<{id: string, weight: number}>} entries one per paid reviewer
 * @returns {Map<string, number>} id -> MLPTS share
 */
function reviewerPayShares(poolMlpts, entries) {
  const shares = new Map(entries.map((entry) => [entry.id, 0]));
  if (!(poolMlpts > 0) || entries.length === 0) return shares;

  const pool = Math.round(poolMlpts * 1000);
  let weights = entries.map((entry) => Math.max(0, Number(entry.weight) || 0));
  // Nothing to weigh anywhere (every seat released before this task settled) —
  // split evenly rather than pay real votes zero.
  if (weights.every((weight) => weight <= 0)) weights = weights.map(() => 1);
  const total = weights.reduce((sum, weight) => sum + weight, 0);

  const exact = weights.map((weight) => (pool * weight) / total);
  const units = exact.map(Math.floor);
  let leftover = pool - units.reduce((sum, unit) => sum + unit, 0);

  const byRemainder = exact
    .map((value, index) => ({ index, remainder: value - units[index], weight: weights[index] }))
    .sort((a, b) => b.remainder - a.remainder || b.weight - a.weight);
  for (let i = 0; leftover > 0 && i < byRemainder.length; i += 1, leftover -= 1) {
    units[byRemainder[i].index] += 1;
  }

  entries.forEach((entry, index) => shares.set(entry.id, units[index] / 1000));
  return shares;
}

/**
 * What an MLPTS amount is worth in KES at the current peg — for copy that quotes
 * a fiat figure, which has to track the price rather than repeat the promise made
 * when the reward policy was written.
 */
function kesValue(mlpts) {
  const priceKes = getMallpointPriceKes();
  return priceKes > 0 ? Math.round(mlpts * priceKes * 100) / 100 : 0;
}

/** Reputation (0-100) -> vote weight, floored so a brand-new reviewer (default 50) still counts meaningfully. */
function computeWeight(reviewer) {
  const reputation = Number(reviewer?.mining_reputation ?? 50);
  return Math.max(0.2, reputation / 100);
}

/**
 * Derives approval_rate/response_rate/mining_reputation from a reviewer's
 * raw counters. Pure function (no DB access) so every call site that
 * mutates tasks_voted/tasks_approved/tasks_assigned via an atomic
 * findOneAndUpdate/updateMany can recompute and persist these explicitly —
 * document middleware (pre('save')) never fires for those atomic update
 * ops, so the recompute can't live there. Returns null (nothing to do) for
 * a reviewer who hasn't voted yet, so a brand-new reviewer (tasks_voted=0)
 * keeps their default 50 reputation instead of being immediately dropped
 * to a near-zero empty-history score (0 response + 40 consistency + 0 volume = 12).
 */
function computeReputationStats(reviewer) {
  if (!reviewer || !(reviewer.tasks_voted > 0)) return null;
  const approval_rate = Math.round((reviewer.tasks_approved / reviewer.tasks_voted) * 100);
  const response_rate = Math.round((reviewer.tasks_voted / (reviewer.tasks_assigned || reviewer.tasks_voted)) * 100);
  const responseScore = response_rate;
  const consistencyScore = 100 - Math.abs(approval_rate - 60); // best around 60% approval (not too lenient, not too strict)
  const volumeScore = Math.min(reviewer.tasks_voted * 5, 100);
  const mining_reputation = Math.round((responseScore * 0.4) + (consistencyScore * 0.3) + (volumeScore * 0.3));
  return { approval_rate, response_rate, mining_reputation };
}

/** Recomputes and persists derived stats for one reviewer after a counter change. */
async function refreshReviewerStats(validatorId, session) {
  const reviewer = await MinesReviewer.findOne({ validator_id: validatorId }).session(session || null).lean();
  const stats = computeReputationStats(reviewer);
  if (!stats) return reviewer;
  await MinesReviewer.updateOne({ validator_id: validatorId }, { $set: stats }, { session });
  return { ...reviewer, ...stats };
}

function shuffle(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Randomly assign up to effectiveReviewersPerTask() eligible reviewers to a
 * freshly-submitted task, excluding the submitter. "Eligible" is both halves of
 * the validator rule (see services/validatorEligibility.js): staked AND approved
 * by an admin. The stake-only query this replaces paid MLPTS to anyone who
 * deposited 50 of them, whoever they were — approval was checked by no caller at
 * all. If zero reviewers are eligible, leaves the task untouched — it falls back
 * to the existing admin manual-review queue (status stays 'manual_review'), and
 * that is also what a failed allow-list read does: guessing who is approved is
 * the one thing this pool must not do.
 */
async function autoAssignReviewers(task) {
  const pool = await MinesReviewer.find({
    stakeStatus: 'active',
    validator_id: { $ne: task.miner_id },
  }).lean();

  let allowedKeys = null;
  try {
    allowedKeys = await validatorEligibility.allowedAccountKeys();
  } catch (err) {
    allowedKeys = null;
  }
  const eligible = allowedKeys === null
    ? []
    : pool.filter((r) => allowedKeys.has(String(r.validator_id)));

  if (eligible.length === 0) return task;

  const perTask = await effectiveReviewersPerTask();
  const picked = shuffle(eligible).slice(0, perTask);
  const votingDeadline = new Date(Date.now() + VOTING_WINDOW_MS);

  task.assigned_validators = picked.map((r) => r.validator_id);
  task.assigned_at = new Date();
  task.assignment_status = 'assigned';
  task.votes_required = picked.length;
  task.votes_yes_weight = 0;
  task.votes_no_weight = 0;
  task.voting_deadline = votingDeadline;
  task.validator_votes = {};
  await task.save();

  await MinesReviewer.updateMany(
    { validator_id: { $in: picked.map((r) => r.validator_id) } },
    { $inc: { tasks_assigned: 1 }, $set: { last_assigned_at: new Date() } }
  );
  await Promise.all(picked.map((r) => refreshReviewerStats(r.validator_id)));

  return task;
}

/**
 * The pool only exists after the first task has already fallen back to manual
 * review: autoAssignReviewers() runs once at submission time, so a task
 * submitted before anyone staked stayed unassigned forever even once
 * reviewers appeared. This sweep re-runs assignment over that fallback queue.
 * Each task is claimed atomically before reviewers are picked, so two
 * triggers firing together (a reviewer opening their queue while another
 * stakes) hand out one assignment, not two.
 */
async function assignPendingTasks(limit = 10) {
  let assigned = 0;
  for (let i = 0; i < limit; i += 1) {
    const claimed = await TaskSubmission.findOneAndUpdate(
      {
        status: 'manual_review',
        assignment_status: { $in: ['none', 'pending_assignment'] },
      },
      { $set: { assignment_status: 'pending_assignment' } },
      { sort: { created_at: -1 }, new: true }
    ).catch(() => null);
    if (!claimed) break;

    const result = await autoAssignReviewers(claimed);
    if ((result.assigned_validators || []).length > 0) {
      assigned += 1;
    } else {
      // Pool empty or the allow-list was unreadable: give the task back to
      // the fallback queue and stop — every remaining task would fail the
      // same way this one just did.
      await TaskSubmission.updateOne(
        { _id: claimed._id },
        { $set: { assignment_status: 'none' } }
      ).catch(() => {});
      break;
    }
  }
  return assigned;
}

/**
 * Take a reviewer off the rounds that are still open to them, leaving the ones
 * they already voted in untouched.
 *
 * A seat can be given up while rounds are mid-flight (the term expiring here, an
 * admin withdrawing approval elsewhere). Two things go wrong if the name is left
 * on the row: checkAndResolve only settles early when EVERY assigned reviewer has
 * voted, so a departed reviewer strands the round until its 48h deadline; and the
 * deadline path then books them a no-show — reputation penalty and, at three in a
 * row, a suspension they cannot act on because the seat is already gone.
 *
 * Votes they did cast stay, and so does their claim on settle(): the reward is
 * paid per reviewer id, not per active stake, which is what lets a term-end drop
 * hand back the seat without forfeiting anything already earned.
 *
 * A round emptied this way returns to 'none' rather than sitting assigned to
 * nobody, so assignPendingTasks() re-hands it to whoever is left in the pool.
 */
async function releaseReviewerFromOpenAssignments(validatorId) {
  const open = await TaskSubmission.find({
    assigned_validators: validatorId,
    assignment_status: { $in: ['assigned', 'voting'] },
    [`validator_votes.${validatorId}`]: { $exists: false },
  }).select('_id assigned_validators').lean();

  let released = 0;
  for (const row of open) {
    const remaining = (row.assigned_validators || []).map(String).filter((id) => id !== String(validatorId));
    const fields = remaining.length > 0
      ? { assigned_validators: remaining, votes_required: remaining.length }
      : { assigned_validators: [], votes_required: 0, assignment_status: 'none' };
    try {
      // Re-checked in the filter: a round that settled between the read above and
      // this write must not be pulled back out of its terminal state.
      const updated = await TaskSubmission.findOneAndUpdate(
        { _id: row._id, assignment_status: { $in: ['assigned', 'voting'] } },
        { $set: fields },
        { new: true }
      ).lean();
      if (!updated) continue;
      released += 1;
      // Removing a name may complete the round (it needed only this reviewer's
      // abstained vote, or emptied it). Letting it resolve now is the point —
      // the submitter should not wait out a deadline for a reviewer who is gone.
      await checkAndResolve(updated).catch(() => {});
    } catch (err) {
      // One bad row cannot hold up the seat being given up; the sweep reports it.
      logger.warn('minesReviewService', 'failed to release reviewer from a round', {
        validatorId: String(validatorId), taskId: String(row._id), error: err.message,
      });
    }
  }
  return released;
}

/**
 * Credit the submitter and settle every assigned reviewer's reward/penalty,
 * then mark the task resolved. Assumes the caller has already decided
 * `approved` (see checkAndResolve for the normal weighted-threshold path).
 */
async function settle(task, { approved, reason }) {
  let finalReward = task.reward_amount || 0;
  if (approved && task.campaign_id) {
    const campaign = await Campaign.findById(task.campaign_id).lean();
    if (campaign && campaign.rate_per_task) finalReward = campaign.rate_per_task;
  }
  if (!approved) finalReward = 0;

  const votes = task.validator_votes || {};
  const assignedIds = (task.assigned_validators || []).map(String);
  // Collected during the transaction, fired after it commits — notifications
  // are a side effect of the outcome, not part of the atomic money movement.
  const pendingNotifications = [];

  const session = await mongoose.startSession();
  // settle() is reachable from three places at once — a reviewer casting the
  // deciding vote, another reviewer opening their queue (the lazy sweep), and
  // the miner reading their own list. Writing the terminal status through
  // task.save() matched only _id, so two of them running together each paid
  // the miner and credited every majority-matching reviewer. The claim below
  // keys on the still-open voting state, so only the first writer gets past
  // it; the losers stop before any money moves.
  const terminalFields = {
    status: approved ? 'auto_approved' : 'rejected',
    assignment_status: approved ? 'approved' : 'rejected',
    completed_at: new Date(),
    reward_amount: finalReward,
  };
  if (!approved && reason) terminalFields.rejection_note = reason;
  let claimLost = false;
  // The campaign a payout just drained — told to its owner after the commit.
  let exhaustedCampaign = null;

  try {
    await session.withTransaction(async () => {
      const claimed = await TaskSubmission.findOneAndUpdate(
        { _id: task._id, assignment_status: { $in: ['assigned', 'voting'] } },
        { $set: terminalFields },
        { new: true, session }
      ).lean();
      if (!claimed) {
        claimLost = true;
        return;
      }
      Object.assign(task, terminalFields);

      if (approved && finalReward > 0) {
        await WalletTransaction.create(
          [
            {
              user_id: task.miner_id,
              type: 'credit',
              amount: finalReward,
              currency: task.reward_currency || 'MLPTS',
              description: 'Mines submission reward — weighted reviewer vote approved',
            },
          ],
          { session }
        );
        // GATE 61: Atomic balance credit + MallPointAccount sync
        const miner = await User.findById(task.miner_id).session(session);
        if (miner) {
          // GATE 61.1: Wallet-first enforcement — reject reward if no wallet linked
          requireWalletAddress(miner, { userId: task.miner_id, flow: 'mines_reviewer_miner_reward' });
          await User.findByIdAndUpdate(task.miner_id, { $inc: { mlpts_balance: finalReward } }).session(session);
          await syncMallPointAccount(User.decryptUserPii(miner).walletAddress, finalReward, session, {
            userId: task.miner_id,
            flow: 'mines_reviewer_miner_reward',
          });
        }
      }

      if (task.campaign_id && approved) {
        await Campaign.findByIdAndUpdate(task.campaign_id, {
          $inc: { completions_count: 1, budget_remaining: -finalReward },
        }).session(session);
        exhaustedCampaign = await campaignLifecycle.completeIfExhausted(task.campaign_id, session);
      }

      pendingNotifications.push({
        userId: task.miner_id,
        kind: 'mines',
        title: approved ? 'Submission approved' : 'Submission rejected',
        body: approved
          ? `Your Mines submission was approved by weighted reviewer vote — +${finalReward} ${task.reward_currency || 'MLPTS'}`
          : reason || 'Your Mines submission did not pass reviewer vote',
      });

      // Pay is per task, not per vote: the reviewers who ended up on the winning
      // side share one pool, weighted by how much each bonded. The split is
      // computed here, before anyone is paid, because a share depends on what
      // every other matching reviewer holds. Read inside the transaction so the
      // bonds used are the ones in force when this task settled.
      const reviewerRows = await MinesReviewer.find({ validator_id: { $in: assignedIds } })
        .session(session)
        .lean();
      const seatsById = new Map(reviewerRows.map((row) => [String(row.validator_id), row]));
      const paidMatcherIds = assignedIds.filter((reviewerId) => {
        const cast = votes[reviewerId];
        return cast !== undefined && (cast === 'yes') === approved && seatsById.has(reviewerId);
      });
      const shares = reviewerPayShares(
        paidMatcherIds.length * voteRewardMlpts(),
        paidMatcherIds.map((reviewerId) => ({ id: reviewerId, weight: stakeWeight(seatsById.get(reviewerId)) }))
      );

      for (const reviewerId of assignedIds) {
        const cast = votes[reviewerId];
        if (cast === undefined) {
          // no-show: reputation penalty + missed-vote streak, possible suspension
          const reviewer = await MinesReviewer.findOne({ validator_id: reviewerId }).session(session);
          if (!reviewer) continue;
          reviewer.missedVoteStreak = (reviewer.missedVoteStreak || 0) + 1;
          reviewer.mining_reputation = Math.max(0, (reviewer.mining_reputation || 50) - MISSED_VOTE_PENALTY);
          const suspended = reviewer.missedVoteStreak >= SUSPEND_AFTER_MISSES;
          if (suspended) reviewer.stakeStatus = 'suspended';
          await reviewer.save({ session });
          pendingNotifications.push({
            userId: reviewerId,
            kind: 'mines',
            title: suspended ? 'Reviewer stake suspended' : 'Missed review deadline',
            body: suspended
              ? `${SUSPEND_AFTER_MISSES} missed votes in a row — your reviewer stake is suspended until you re-stake`
              : `-${MISSED_VOTE_PENALTY} reputation for not voting before the deadline`,
          });
          continue;
        }

        const matchedMajority = (cast === 'yes') === approved;
        if (matchedMajority) {
          const rewardMlpts = shares.get(String(reviewerId)) || 0;
          const bond = stakeWeight(seatsById.get(reviewerId));
          const reviewer = await MinesReviewer.findOneAndUpdate(
            { validator_id: reviewerId },
            { $inc: { total_earnings: rewardMlpts }, $set: { missedVoteStreak: 0 } },
            { session, returnDocument: 'after' }
          );
          if (reviewer) {
            // GATE 61: Atomic balance credit + MallPointAccount sync for reviewer
            const reviewerUser = await User.findById(reviewerId).session(session);
            // GATE 61.1: Wallet-first enforcement — reject reward if no wallet linked
            requireWalletAddress(reviewerUser, { userId: reviewerId, flow: 'mines_reviewer_vote_reward' });
            await User.findByIdAndUpdate(reviewerId, { $inc: { mlpts_balance: rewardMlpts } }).session(session);
            await syncMallPointAccount(User.decryptUserPii(reviewerUser).walletAddress, rewardMlpts, session, {
              userId: reviewerId,
              flow: 'mines_reviewer_vote_reward',
            });
            // Without this row the reviewer's payout is invisible to
            // GET /api/mines/transactions and the wallet history: the balance
            // moves, but nothing explains why.
            await WalletTransaction.create(
              [
                {
                  user_id: reviewerId,
                  type: 'credit',
                  amount: rewardMlpts,
                  currency: 'MLPTS',
                  description: `Mines review reward — share of the task pool for a vote that matched the majority (bond ${bond} MLPTS)`,
                },
              ],
              { session }
            );
            pendingNotifications.push({
              userId: reviewerId,
              kind: 'mines',
              title: 'Review reward',
              body: `Your vote matched the majority — +${rewardMlpts} MLPTS (about KSh ${kesValue(rewardMlpts)}) from this task's review pool. The pool is split by stake, so a ${bond} MLPTS bond earns a bigger share than a smaller one on the same task.`,
            });
          }
        } else {
          await MinesReviewer.findOneAndUpdate(
            { validator_id: reviewerId },
            { $set: { missedVoteStreak: 0 } },
            { session }
          );
        }
      }
    });
  } finally {
    session.endSession();
  }

  if (claimLost) {
    // Another writer already settled and paid this task. Return its stored
    // outcome so callers show the real status instead of the stale
    // still-'voting' copy they handed in.
    const settledRow = await TaskSubmission.findById(task._id).lean();
    return settledRow || task;
  }

  for (const n of pendingNotifications) {
    notify(n.userId, n);
  }

  // The debit above may have been the one that took the campaign under a
  // single reward's worth of budget. Its owner hears about it once, after the
  // money has committed; a failed notice never undoes a payout.
  if (exhaustedCampaign) {
    campaignLifecycle.announceExhaustion(exhaustedCampaign).catch(() => {});
  }

  return task;
}

/**
 * Called after a vote is cast (and opportunistically when a reviewer's
 * queue/assignment list is read) to check whether a task is ready to
 * resolve: every assigned reviewer has voted, or the deadline has passed.
 * Returns the (possibly now-resolved) task, or null if there was nothing
 * to check (task isn't in an assignable/voting state).
 */
async function checkAndResolve(task) {
  if (!['assigned', 'voting'].includes(task.assignment_status)) return null;

  const assignedIds = (task.assigned_validators || []).map(String);
  if (assignedIds.length === 0) return null;

  const votes = task.validator_votes || {};
  const votedCount = Object.keys(votes).length;
  const deadlinePassed = task.voting_deadline && new Date(task.voting_deadline) < new Date();
  const quorum = Math.ceil((assignedIds.length * 2) / 3);

  const allVoted = votedCount >= assignedIds.length;
  const quorumMetAfterDeadline = deadlinePassed && votedCount >= quorum;

  if (!allVoted && !quorumMetAfterDeadline) {
    if (deadlinePassed && votedCount < quorum) {
      return settle(task, { approved: false, reason: 'insufficient reviewer quorum' });
    }
    return null; // still waiting on votes
  }

  const weightedYes = task.votes_yes_weight || 0;
  const weightedTotal = (task.votes_yes_weight || 0) + (task.votes_no_weight || 0);
  const ratio = weightedTotal > 0 ? weightedYes / weightedTotal : 0;
  const approved = ratio >= APPROVAL_THRESHOLD;

  return settle(task, { approved, reason: approved ? null : 'weighted reviewer vote did not meet approval threshold' });
}

module.exports = {
  MIN_REVIEWER_STAKE,
  VOTE_REWARD_KES,
  voteRewardMlpts,
  stakeWeight,
  reviewerPayShares,
  kesValue,
  APPROVAL_THRESHOLD,
  MISSED_VOTE_PENALTY,
  SUSPEND_AFTER_MISSES,
  REVIEWERS_PER_TASK,
  REVIEWERS_PER_TASK_CEILING,
  effectiveReviewersPerTask,
  VOTING_WINDOW_MS,
  REVIEWER_TERM_DAYS,
  REVIEWER_RESTAKE_COOLDOWN_HOURS,
  reviewerTermEndsAt,
  reviewerRestakeEligibleAt,
  computeWeight,
  computeReputationStats,
  refreshReviewerStats,
  shuffle,
  autoAssignReviewers,
  assignPendingTasks,
  releaseReviewerFromOpenAssignments,
  checkAndResolve,
  settle,
};
