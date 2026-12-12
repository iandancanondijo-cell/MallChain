/**
 * Hourly refund of sold-but-unpaid cash-outs.
 *
 * A withdrawal whose sell broadcast and whose M-Pesa payout then died leaves the
 * holder with neither their MLCNS nor their shillings. Two things are supposed to
 * refund it — the payout callback and the status mirror in GET
 * /api/withdraw/status/:id — but both need something to happen first. A
 * deployment whose B2C credentials are refused never gets a failure callback at
 * all: the sale broadcasts, the payout attempt is refused, and the row sits
 * `failed` or `pending_review` until a human notices.
 *
 * This makes the return of the money an event on its own schedule. Every hour it
 * finishes refunds whose broadcast outran its record-keeping, then refunds what
 * it finds owed, oldest first (services/withdrawalRefundService.js holds the
 * eligibility rules and the double-refund claim).
 *
 * It also emails the treasury admins the refunds it could NOT sign — a sealed
 * Vault or an empty treasury is otherwise silent, and the row's `failed` status
 * reads as "the user was told", not "the user is still owed".
 */
const cron = require('node-cron');
const User = require('../models/user');
const logger = require('../utils/logger');
const { decryptField } = require('../utils/fieldEncryption');
const {
  sweepFailedWithdrawalRefunds,
  autoRefundEnabled,
} = require('../services/withdrawalRefundService');

const BLOCKED_ESCALATION_COOLDOWN_MS = Number(process.env.WITHDRAWAL_REFUND_ESCALATION_COOLDOWN_HOURS || 6) * 60 * 60 * 1000;

let lastEscalationAt = 0;

async function escalateBlockedRefunds(blocked) {
  if (!blocked?.length) return { emailed: 0 };
  if (Date.now() - lastEscalationAt < BLOCKED_ESCALATION_COOLDOWN_MS) return { emailed: 0, reason: 'cooldown' };
  lastEscalationAt = new Date().getTime();

  try {
    const brevoService = require('../services/brevoService');
    const admins = await User.find({
      role: { $in: ['admin', 'superadmin'] },
      banned: false,
      erasedAt: null,
      $or: [{ adminCategory: 'treasury' }, { role: 'superadmin' }],
    }).lean();

    const recipients = admins
      .map((u) => {
        try { return decryptField(u.email) || null; } catch { return null; }
      })
      .filter(Boolean);
    if (!recipients.length) return { emailed: 0, reason: 'no_decryptable_admin_email' };

    const rows = blocked.map((b) => (
      `<li>${b.withdrawalId} — <b>${b.amountMlcns} MLCNS</b> owed, ${b.attempts || 0} attempt(s): `
      + `${b.lastError || 'no reason recorded'}</li>`
    )).join('');

    const html = `
      <h2>Cash-out refunds the platform could not pay</h2>
      <p>These sellers had their MLCNS sold on-chain but never received their KES. The automatic
      refund stopped retrying them, so the MLCNS is still not in their wallets:</p>
      <ul>${rows}</ul>
      <p>Usual causes: the treasury wallet's Vault key is unavailable (Vault boots sealed — run
      scripts/vault-unseal.sh), or the treasury holds less MLCNS than these refunds need.
      Total still owed: <b>${blocked.reduce((n, b) => n + (Number(b.amountMlcns) || 0), 0)} MLCNS</b>.</p>
    `;

    let emailed = 0;
    for (const email of recipients) {
      // eslint-disable-next-line no-await-in-loop -- one send per recipient
      const res = await brevoService.sendEmail(
        email,
        `[Mallchain] ${blocked.length} cash-out refund(s) the platform could not pay`,
        html,
      ).catch(() => ({ success: false }));
      if (res?.success) emailed += 1;
    }
    logger.warn('withdrawalRefundSweeper', 'escalated blocked refunds to admins', { count: blocked.length, emailed });
    return { emailed };
  } catch (err) {
    logger.warn('withdrawalRefundSweeper', 'admin escalation failed (non-blocking)', { error: err.message });
    return { emailed: 0, error: err.message };
  }
}

async function runWithdrawalRefundSweep() {
  const result = await sweepFailedWithdrawalRefunds({ limit: Number(process.env.WITHDRAWAL_REFUND_SWEEP_LIMIT) || 20 });
  if (result.skipped) {
    logger.info('withdrawalRefundSweeper', 'sweep skipped', { reason: result.reason });
    return result;
  }
  if (result.refunded || result.recordsCompleted) {
    logger.info('withdrawalRefundSweeper', 'refund sweep completed', {
      refunded: result.refunded,
      mlcnsReturned: result.mlcnsReturned,
      recordsCompleted: result.recordsCompleted,
    });
  }
  if (result.blocked?.length) await escalateBlockedRefunds(result.blocked);
  return result;
}

function start() {
  if (process.env.DISABLE_CRON === '1') {
    logger.info('withdrawalRefundSweeper', 'DISABLE_CRON=1 — hourly refund sweep not scheduled');
    return;
  }
  if (!autoRefundEnabled()) {
    logger.info('withdrawalRefundSweeper', 'WITHDRAWAL_AUTO_REFUND_ENABLED=false — refund sweep not scheduled');
    return;
  }
  const schedule = process.env.WITHDRAWAL_REFUND_SWEEP_CRON || '23 * * * *';
  cron.schedule(schedule, () => {
    runWithdrawalRefundSweep().catch((err) => logger.error('withdrawalRefundSweeper', 'sweep threw', err));
  });
  logger.info('withdrawalRefundSweeper', 'started', { schedule });
}

module.exports = { runWithdrawalRefundSweep, escalateBlockedRefunds, start };
module.exports._internals = { BLOCKED_ESCALATION_COOLDOWN_MS, resetEscalationCooldown: () => { lastEscalationAt = 0; } };
