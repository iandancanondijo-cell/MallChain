/**
 * The reviewer rotation: a Proof Reviewer seat is held for a term, not forever.
 *
 * The pool is small, the work it does is what approves everyone else's
 * submissions, and the seat pays. Left alone, the first accounts to bond the
 * minimum stake keep every seat indefinitely — including after they stop voting,
 * which is how submissions end up queued behind reviewers who are no longer
 * there. So a seat is granted for minesReviewService.REVIEWER_TERM_DAYS days
 * (19) and then given up on its own, and the previous holder waits
 * REVIEWER_RESTAKE_COOLDOWN_HOURS (12) before bonding again.
 *
 * Per due seat, in this order — the order is the safety property:
 *
 *   1. releaseReviewerFromOpenAssignments (services/minesReviewService.js) takes
 *      the name off rounds they have not voted in, so no submission waits out a
 *      48h deadline for a reviewer who is gone.
 *   2. One transaction claims the seat and returns the money. The claim is the
 *      conditional write — a second writer (the admin unstake path, or this sweep
 *      running twice) cannot refund the same bond twice — and the credit is the
 *      full stakedAmount, never a slashed or minimum-only figure.
 *   3. The notice, in-app and by email: the seat and the balance both changed, and
 *      a silent drop reads as a theft.
 *
 * Nothing already earned is touched. `total_earnings` sits in the account's MLPTS
 * balance already, and rounds the reviewer voted in that settle after the drop
 * still pay them — settle() keys the reward on the reviewer id and this sweep
 * clears the stake without deleting the row, which is what keeps that promise.
 *
 * Failure handling: a throw inside the transaction rolls the claim back with it, so
 * the seat stays active and the next run retries. A seat whose account cannot be
 * found is left alone and reported — returning a stranger's stake to nobody is an
 * admin's decision, not a cron's.
 */
const mongoose = require('mongoose');
const cron = require('node-cron');
const MinesReviewer = require('../models/MinesReviewer');
const TaskSubmission = require('../models/TaskSubmission');
const User = require('../models/user');
const WalletTransaction = require('../models/WalletTransaction');
const logger = require('../utils/logger');
const minesReviewService = require('../services/minesReviewService');
const { syncMallPointAccount } = require('../services/mallpointsService');
const { notifyUser } = require('../services/notify');
const { appendAuditEvent } = require('../services/auditChainService');

function termRotationEnabled() {
  // 'false' and '0' both switch it off, matching the other opt-out flags in .env.
  const flag = String(process.env.MINES_REVIEWER_TERM_ENFORCEMENT ?? '').toLowerCase();
  return flag !== 'false' && flag !== '0';
}

/**
 * Give up one seat and hand back what was locked in it.
 *
 * `row` is the pre-sweep read, used only for identity: every amount comes off the
 * claimed document so a stake that moved between the read and the claim is
 * returned at its value at the moment the seat changed hands.
 */
async function dropExpiredReviewer(row, now = new Date(), roundsReleased = 0) {
  const validatorId = row.validator_id;
  const eligibleAgainAt = minesReviewService.reviewerRestakeEligibleAt(now);

  // Read the account first: the credit needs its walletAddress for the
  // MallPointAccount sync, and a seat whose owner is gone must not be zeroed
  // before anyone decides what happens to the MLPTS inside it.
  const account = await User.findById(validatorId).catch(() => null);
  if (!account) {
    logger.error('reviewerTerm', 'reviewer seat is due but its account is missing — stake left locked', {
      validatorId: String(validatorId),
    });
    return { dropped: false, reason: 'no_account', validatorId: String(validatorId) };
  }

  const session = await mongoose.startSession();
  let claim = null;
  let amount = 0;
  try {
    await session.withTransaction(async () => {
      // The pre-image is the document as of the instant the seat was taken, so
      // `stakedAmount` here is exactly what gets credited back.
      // The filter re-checks both halves of "still seated and still due":
      // if the reviewer unstaked themselves, or a concurrent sweep already
      // dropped them, this matches nothing and no money moves twice.
      claim = await MinesReviewer.findOneAndUpdate(
        { _id: row._id, stakeStatus: 'active', termEndsAt: { $lte: now } },
        {
          $set: {
            stakeStatus: 'unstaked',
            stakedAmount: 0,
            termStartedAt: null,
            termEndsAt: null,
            eligibleAgainAt,
          },
        },
        { session, returnDocument: 'before' }
      );
      if (!claim) return;
      amount = Number(claim.stakedAmount) || 0;
      if (amount <= 0) return;

      await User.findByIdAndUpdate(validatorId, { $inc: { mlpts_balance: amount } }).session(session);
      // No requireWalletAddress() here on purpose: this is a return of money the
      // account already had, so an unlinkable wallet must not strand it — the
      // balance moves and gate 61 logs the missed sync, as /reviewer/unstake does.
      const walletAddress = User.decryptUserPii(account).walletAddress;
      await syncMallPointAccount(walletAddress, amount, session, {
        userId: validatorId,
        flow: 'reviewer_term_unstake',
      });
      await WalletTransaction.create([{
        user_id: validatorId,
        type: 'credit',
        amount,
        currency: 'MLPTS',
        description: `Reviewer term complete — ${amount} MLPTS stake returned`,
      }], { session });
    });
  } finally {
    session.endSession();
  }

  if (!claim) return { dropped: false, reason: 'already_dropped', validatorId: String(validatorId) };

  // Rounds this reviewer already voted in but that have not settled yet. They are
  // paid by settle() whenever they resolve, so the notice says so rather than
  // implying the term closed with nothing outstanding.
  const awaitingSettlement = await TaskSubmission.countDocuments({
    assigned_validators: validatorId,
    assignment_status: { $in: ['assigned', 'voting'] },
    [`validator_votes.${validatorId}`]: { $exists: true },
  }).catch(() => 0);

  const earned = Number(claim.total_earnings) || 0;
  const cooldownHours = minesReviewService.REVIEWER_RESTAKE_COOLDOWN_HOURS;
  const plural = awaitingSettlement === 1 ? '' : 's';
  try {
    await notifyUser(account, {
      kind: 'mines',
      title: amount > 0 ? 'Reviewer term ended — stake returned' : 'Reviewer term ended',
      body: (amount > 0
        ? `Your ${minesReviewService.REVIEWER_TERM_DAYS}-day reviewer term is over and the seat is open for someone else. `
          + `Your full ${amount} MLPTS stake is back in your balance, and the ${earned} MLPTS you earned while seated stays there. `
        : `Your ${minesReviewService.REVIEWER_TERM_DAYS}-day reviewer term is over and the seat is open for someone else. `)
        + (awaitingSettlement > 0
          ? `${awaitingSettlement} review${plural} you voted in ${plural ? 'are' : 'is'} still being decided and will pay you when ${plural ? 'they' : 'it'} settle${plural ? '' : 's'}. `
          : '')
        + `You can stake for a new term in ${cooldownHours} hours.`,
      category: 'wallet',
      data: { amount, earned, eligibleAgainAt: eligibleAgainAt.toISOString(), awaitingSettlement },
    });
  } catch (err) {
    logger.warn('reviewerTerm', 'reviewer notification failed (money already moved)', {
      validatorId: String(validatorId), error: err.message,
    });
  }

  appendAuditEvent(
    null,
    'reviewer_term_ended',
    `reviewer:${String(validatorId)}`,
    {
      stakedAmountReturned: amount,
      earningsKept: earned,
      termStartedAt: claim.termStartedAt || null,
      droppedAt: now.toISOString(),
      eligibleAgainAt: eligibleAgainAt.toISOString(),
      roundsReleased,
    }
  ).catch(() => {});

  logger.info('reviewerTerm', 'reviewer term ended and the stake was returned', {
    validatorId: String(validatorId), amount, earned, eligibleAgainAt: eligibleAgainAt.toISOString(),
  });
  return { dropped: true, validatorId: String(validatorId), amount, earned, eligibleAgainAt };
}

/**
 * Seats that were filled before terms existed carry no termEndsAt, and a sweep
 * that only looks for expired terms would never reach them — the oldest holders
 * would keep their seats indefinitely, which is the exact state this job exists to
 * end. They get a full term counted from now rather than from their original bond,
 * so nobody is dropped on the first run for a rule they bonded under afterwards.
 */
async function backfillMissingTerms(now = new Date()) {
  const res = await MinesReviewer.updateMany(
    { stakeStatus: 'active', $or: [{ termEndsAt: null }, { termEndsAt: { $exists: false } }] },
    { $set: { termStartedAt: now, termEndsAt: minesReviewService.reviewerTermEndsAt(now) } }
  ).catch(() => ({ modifiedCount: 0 }));
  return res?.modifiedCount || 0;
}

async function expireReviewerTerms({ now = new Date(), limit = 50 } = {}) {
  if (!termRotationEnabled()) return { skipped: true, reason: 'disabled', dropped: 0, mlcnsReturned: 0 };

  const backfilled = await backfillMissingTerms(now);

  const due = await MinesReviewer.find({
    stakeStatus: 'active',
    termEndsAt: { $ne: null, $lte: now },
  }).sort({ termEndsAt: 1 }).limit(limit).lean();

  const results = [];
  for (const row of due) {
    try {
      const roundsReleased = await minesReviewService.releaseReviewerFromOpenAssignments(row.validator_id);
      const outcome = await dropExpiredReviewer(row, now, roundsReleased);
      results.push({ ...outcome, roundsReleased });
    } catch (err) {
      logger.error('reviewerTerm', 'failed to end one reviewer term', err, {
        validatorId: String(row.validator_id),
      });
      results.push({ dropped: false, reason: 'error', error: err.message, validatorId: String(row.validator_id) });
    }
  }

  const dropped = results.filter((r) => r.dropped);
  return {
    backfilled,
    due: due.length,
    dropped: dropped.length,
    mlptsReturned: dropped.reduce((n, r) => n + (r.amount || 0), 0),
    skipped: results.filter((r) => !r.dropped),
    results,
  };
}

function start() {
  if (process.env.DISABLE_CRON === '1') {
    logger.info('reviewerTerm', 'DISABLE_CRON=1 — reviewer rotation not scheduled');
    return;
  }
  if (!termRotationEnabled()) {
    logger.info('reviewerTerm', 'MINES_REVIEWER_TERM_ENFORCEMENT=false — reviewer rotation not scheduled');
    return;
  }
  // :17 past the hour, away from the other hourly jobs. Seats change hands at
  // most once a day in practice; hourly keeps the gap between a term ending and
  // the stake landing in the account short enough to describe in one sentence.
  const schedule = process.env.MINES_REVIEWER_TERM_CRON || '17 * * * *';
  cron.schedule(schedule, () => {
    expireReviewerTerms({ limit: Number(process.env.MINES_REVIEWER_TERM_SWEEP_LIMIT) || 50 })
      .catch((err) => logger.error('reviewerTerm', 'rotation sweep threw', err));
  });
  logger.info('reviewerTerm', 'started', {
    schedule,
    termDays: minesReviewService.REVIEWER_TERM_DAYS,
    cooldownHours: minesReviewService.REVIEWER_RESTAKE_COOLDOWN_HOURS,
  });
}

module.exports = { expireReviewerTerms, dropExpiredReviewer, backfillMissingTerms, termRotationEnabled, start };
