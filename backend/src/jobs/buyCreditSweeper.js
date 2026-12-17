/**
 * Every five minutes, credit paid-but-uncredited Mallcoin buys.
 *
 * An M-Pesa callback marks a purchase 'confirmed', and the browser normally
 * calls POST /api/buy/credit right after. But the money is already with the
 * platform: if the buyer closes the tab, or the credit attempt failed (Vault
 * sealed, chain busy), nothing else ever retries. This sweep finishes those
 * purchases on its own, using the same handleReservedCredit atomic
 * confirmed→processing claim as the HTTP route, so a double run cannot double
 * credit.
 *
 * Failed orders wait BUY_CREDIT_RETRY_COOLDOWN_MS before another attempt so a
 * persistent fault (e.g. a sealed Vault) does not hammer the payout wallet or
 * the chain every cycle.
 */
const cron = require('node-cron');
const MallcoinPurchase = require('../models/MallcoinPurchase');
const logger = require('../utils/logger');

const RETRY_COOLDOWN_MS = Number(process.env.BUY_CREDIT_RETRY_COOLDOWN_MS || 10 * 60 * 1000);

async function runBuyCreditSweep({ limit = Number(process.env.BUY_CREDIT_SWEEP_LIMIT) || 20 } = {}) {
  const { handleReservedCredit } = require('../routes/buy');
  const { creditMlcns } = require('../services/faucetService');
  const cutoff = new Date(Date.now() - RETRY_COOLDOWN_MS);
  const purchases = await MallcoinPurchase.find({
    status: 'confirmed',
    $or: [{ creditFailedAt: { $exists: false } }, { creditFailedAt: { $lte: cutoff } }],
  })
    .sort({ createdAt: 1 })
    .limit(limit)
    .select('quoteId')
    .lean();

  const summary = { found: purchases.length, credited: 0, failed: 0, errors: [] };
  for (const p of purchases) {
    try {
      // eslint-disable-next-line no-await-in-loop -- one on-chain payout at a time
      await handleReservedCredit({ quoteId: p.quoteId, creditMlcns });
      summary.credited += 1;
    } catch (e) {
      if (e && e.status === 409) continue; // another worker claimed it
      summary.failed += 1;
      summary.errors.push({ quoteId: p.quoteId, error: e && e.message ? e.message : String(e) });
    }
  }

  if (summary.credited) {
    logger.info('buyCreditSweeper', 'credited confirmed purchases', {
      credited: summary.credited,
      failed: summary.failed,
    });
  } else if (summary.failed) {
    logger.warn('buyCreditSweeper', 'confirmed purchases still awaiting credit', {
      failed: summary.failed,
      errors: summary.errors.slice(0, 5),
    });
  }
  return summary;
}

function start() {
  if (process.env.DISABLE_CRON === '1') {
    logger.info('buyCreditSweeper', 'DISABLE_CRON=1 — buy credit sweep not scheduled');
    return;
  }
  const schedule = process.env.BUY_CREDIT_SWEEP_CRON || '*/5 * * * *';
  cron.schedule(schedule, () => {
    runBuyCreditSweep().catch((err) => logger.error('buyCreditSweeper', 'sweep threw', err));
  });
  logger.info('buyCreditSweeper', 'started', { schedule });
}

module.exports = { runBuyCreditSweep, start };
