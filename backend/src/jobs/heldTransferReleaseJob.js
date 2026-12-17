/**
 * Releases signed transfers whose 24-hour cooling-off hold has elapsed.
 *
 * The guardrails layer stores a held transfer's txBytes off-chain; this job
 * broadcasts them once releaseAt <= now (see services/walletGuardrailsService.js
 * releaseDueHeldTransfers). A release whose broadcast is rejected on-chain
 * (e.g. the sender's sequence advanced during the hold) is marked `failed`
 * with the chain's reason — the funds never left the wallet.
 */
const cron = require('node-cron');
const logger = require('../utils/logger');
const { releaseDueHeldTransfers } = require('../services/walletGuardrailsService');

async function runHeldTransferRelease() {
  const { broadcastTx } = require('../controllers/sendController');
  const result = await releaseDueHeldTransfers({ broadcastFn: broadcastTx });
  if (result.released || result.failed) {
    logger.info('heldTransferReleaseJob', 'cooling-off holds processed', result);
  }
  return result;
}

function start() {
  if (process.env.DISABLE_CRON === '1') {
    logger.info('heldTransferReleaseJob', 'DISABLE_CRON=1 — cooling-off release sweep not scheduled');
    return;
  }
  const schedule = process.env.HELD_TRANSFER_RELEASE_CRON || '* * * * *';
  cron.schedule(schedule, () => {
    runHeldTransferRelease().catch((err) => logger.error('heldTransferReleaseJob', 'release sweep threw', err));
  });
  logger.info('heldTransferReleaseJob', 'started', { schedule });
}

module.exports = { runHeldTransferRelease, start };
