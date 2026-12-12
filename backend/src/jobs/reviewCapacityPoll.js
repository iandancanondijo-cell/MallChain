/**
 * The reviewer-capacity cycle: close any poll that has run its window, then ask
 * again if the queue is still short-handed.
 *
 * Ten minutes is the cadence because the trigger is a backlog measurement, not an
 * event: submissions pile up between reviews, and a daily sweep would let a queue
 * sit for 23 hours after the point where reviewers could have said "let more of us
 * in". services/reviewCapacityService.js owns both halves — `closeDuePolls` claims
 * each poll before applying its result so a second run cannot grant the same bonus
 * twice, and `openPoll` refuses when a poll is already open, when the cooldown from
 * the last one has not run out, or when the measurement no longer supports asking.
 *
 * A refused open is normal and is not logged as a problem: "not_overloaded" is the
 * rule working. Only the two refusals that mean something is wrong upstream — the
 * approval list being unreadable, and an empty pool that no poll can staff — are
 * logged, because those need a person.
 */
const cron = require('node-cron');
const reviewCapacity = require('../services/reviewCapacityService');
const logger = require('../utils/logger');

async function run({ now = new Date() } = {}) {
  const result = await reviewCapacity.sweep({ now });
  for (const closed of result.closed) {
    if (closed.closed) {
      logger.info('reviewCapacityPoll', 'capacity poll closed', {
        pollId: closed.pollId, status: closed.status, reason: closed.reason,
        ballots: closed.ballots, quorum: closed.quorum,
        reviewersPerTask: closed.reviewersPerTask ?? null,
        applicantsApproved: closed.applicantsApproved ?? 0,
      });
    }
  }
  if (!result.opened.opened && ['approval_list_unreadable', 'no_staked_reviewers', 'no_eligible_reviewers']
    .includes(result.opened.reason)) {
    logger.warn('reviewCapacityPoll', 'capacity is short but no poll may open', {
      reason: result.opened.reason,
      stakedReviewers: result.opened.snapshot?.staked_reviewers,
      eligibleReviewers: result.opened.snapshot?.eligible_reviewers ?? null,
    });
  }
  return result;
}

function start() {
  if (process.env.DISABLE_CRON === '1') {
    logger.info('reviewCapacityPoll', 'DISABLE_CRON=1 — capacity polls not scheduled');
    return;
  }
  if (!reviewCapacity.capacityPollEnabled()) {
    logger.info('reviewCapacityPoll', 'REVIEW_CAPACITY_POLLS=false — capacity polls not scheduled');
    return;
  }
  // 4/10 past the hour: away from the :00 marks the other sweeps use, and often
  // away from the hourly reviewer-rotation job that releases seats at :17. Spelled
  // as a list because node-cron rejects a bare `4/10` in the minute field
  // ("invalid expression for minute"), and a throwing start() here takes the whole
  // API down with it rather than just this job.
  const schedule = process.env.REVIEW_CAPACITY_CRON || '4,14,24,34,44 * * * *';
  cron.schedule(schedule, () => {
    run().catch((err) => logger.error('reviewCapacityPoll', 'capacity sweep threw', err));
  });
  logger.info('reviewCapacityPoll', 'started', {
    schedule,
    triggerVotes: reviewCapacity.TRIGGER_VOTES,
    bandMinutes: reviewCapacity.BAND_MINUTES,
    minutesPerVote: reviewCapacity.MINUTES_PER_VOTE,
    votingHours: reviewCapacity.VOTING_HOURS,
    cooldownHours: reviewCapacity.COOLDOWN_HOURS,
    step: reviewCapacity.STEP,
  });
}

module.exports = { run, start };
