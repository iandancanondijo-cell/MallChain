/**
 * Closes community post review windows that ran out without reaching a
 * threshold. The live vote path (POST /api/community/posts/:id/community-vote)
 * resolves instantly when a side crosses the majority, so this sweep only
 * handles the quiet case: the window lapses while the room is undecided, and
 * services/communityReview.js applies the same expiry rule the route would
 * (publish only with more agrees than disagrees and at least two agrees).
 *
 * Runs every minute because the window is twelve minutes long: a coarser cadence
 * would leave a post invisible, undecided, and past its stated deadline for up
 * to that coarser interval. The scan is indexed on (status, review.endsAt), so
 * a pass with nothing due touches no documents.
 */
const cron = require('node-cron');
const review = require('../services/communityReview');
const logger = require('../utils/logger');

async function run() {
  const result = await review.sweep();
  if (result.scanned > 0) {
    logger.info('communityReviewSweep', 'closed expired review windows', result);
  }
  return result;
}

function start() {
  if (process.env.DISABLE_CRON === '1') {
    logger.info('communityReviewSweep', 'DISABLE_CRON=1 — review sweep not scheduled');
    return;
  }
  const schedule = process.env.COMMUNITY_REVIEW_SWEEP_CRON || '* * * * *';
  cron.schedule(schedule, () => {
    run().catch((err) => logger.error('communityReviewSweep', 'sweep threw', err));
  });
  logger.info('communityReviewSweep', 'started', { schedule, windowMs: review.REVIEW_WINDOW_MS });
}

module.exports = { run, start };
