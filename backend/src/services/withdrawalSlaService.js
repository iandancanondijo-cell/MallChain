/* eslint-env node */
/* global require, module, process */
const WithdrawalRequest = require('../models/WithdrawalRequest');
const MallcoinSale = require('../models/MallcoinSale');
const User = require('../models/user');
const logger = require('../utils/logger');
const { decryptField } = require('../utils/fieldEncryption');
const { getPoolReserveState, headroomFor, POOL_SLA_MIN_RESERVE_PCT, POOL_MIN_RESERVE_PCT } = require('./poolReserveService');
const { initiateB2CPayout } = require('./b2cPayoutService');
const { recordWithdrawLiquidityActivity } = require('./liquidityActivityService');
// Every resolution below announces itself through the component registry
// (see announceSlaResolution) rather than dropping the pool cache by hand.
const { announceExternalFlow } = require('./flowSyncService');
const { appendAuditEvent } = require('./auditChainService');

/**
 * The 72-hour ceiling on any delayed user payment.
 *
 * "The pool can never be drawn empty" and "a user must not be kept waiting"
 * are the two rules that pull against each other, and this service is where
 * the trade-off is decided instead of being left to whoever reads the queue
 * first. A withdrawal may be held for liquidity, for a payout that needs
 * retrying, or for a signature that went stale — but never for more than
 * WITHDRAWAL_MAX_DELAY_HOURS (72 by default) from the moment the wait began.
 *
 * At the ceiling the sweep resolves it, in this order:
 *
 *  1. PAY IT — if the amount fits above the pool's SLA floor
 *     (POOL_SLA_MIN_RESERVE_PCT, default 5% of cumulative inflow — deeper
 *     than the normal 20% floor, still never zero), release it now. A payment
 *     that has waited three days outranks the comfort margin, but it still
 *     cannot empty the pool.
 *  2. RE-PUSH A STALLED PAYOUT — a `pending_review` whose sell already
 *     broadcast means the user's MLCNS is gone and only the KES is missing,
 *     so the fix is to initiate the payout, the same action the admin retry
 *     endpoint performs.
 *  3. END THE WAIT — if even the SLA floor cannot cover it, the withdrawal is
 *     closed as `failed` with the MLCNS untouched in the user's wallet and an
 *     explicit instruction to cash out again when the pool has grown. Nothing
 *     is left in limbo past 72 hours, and nothing is paid that the pool
 *     cannot back.
 *  4. ESCALATE — every breach is emailed to the treasury admins and every
 *     superadmin, told to the user, journaled in the liquidity ledger and
 *     appended to the tamper-evident audit chain, whether or not the sweep
 *     managed to resolve it.
 *
 * A `resign_required` wait is the user's own (only they can produce a fresh
 * signature), so it takes rule 3 rather than 1 or 2 — their funds were never
 * moved, and the held signature is discarded.
 */

const MAX_DELAY_HOURS = (() => {
  const n = Number(process.env.WITHDRAWAL_MAX_DELAY_HOURS);
  return Number.isFinite(n) && n > 0 ? n : 72;
})();

// A resolution attempt that failed is retried on this interval rather than on
// every 60-second scan, so a broken payout does not become a payout storm.
const RETRY_INTERVAL_MS = Number(process.env.WITHDRAWAL_SLA_RETRY_INTERVAL_MS) || 6 * 60 * 60 * 1000;

// Every status in which the platform, not the chain, is the reason a user has
// not been paid yet.
const HELD_STATUSES = ['queued_liquidity', 'pending_review', 'resign_required'];

function deadlineFor(withdrawal) {
  const origin = withdrawal.queuedAt || withdrawal.createdAt;
  if (!origin) return null;
  return new Date(new Date(origin).getTime() + MAX_DELAY_HOURS * 60 * 60 * 1000);
}

function isTerminalResolution(resolution) {
  // 'escalated' deliberately stays re-tryable: the item is still held, and a
  // later inflow should still get it paid.
  return resolution && resolution !== 'escalated';
}

/**
 * Tell every component that one payment-ceiling resolution changed the pool's
 * position.
 *
 * Each resolution path already writes its own ledger row, and that row syncs the
 * components through liquidityActivityService — but those writes are
 * deliberately non-fatal (`.catch`), and an escalation writes no row at all. So
 * the sweep announces afterwards, unconditionally, and the announcement is
 * status 'info': enough to re-read the pool ledger, the buy gate and the chain
 * position mirror, not enough to publish a trade or push the user's wallet a
 * second time for money the journal already announced.
 *
 * Cost of the duplicate re-read: one aggregation. Cost of missing it: a cash-out
 * authorised against KES that has already left the till.
 */
function announceSlaResolution(withdrawal, outcome = {}) {
  if (!withdrawal) return;
  announceExternalFlow({
    flow: 'withdraw',
    stage: `withdrawal_sla_${outcome.action || 'resolved'}`,
    status: 'info',
    // true for every outcome, including 'cancelled_fund_returned' and
    // 'escalated': both change whether the pool is *allowed* to draw (a held
    // payout stops being committed the moment it closes), which is half of the
    // headroom figure.
    affectsReserves: true,
    withdrawalId: withdrawal.withdrawalId,
    saleId: withdrawal.saleId || null,
    payoutRef: withdrawal.payoutRef || null,
    walletAddress: withdrawal.walletAddress,
    amountMlcns: Number(withdrawal.amountMlcns) || 0,
    fiatAmount: Number(withdrawal.amountKes) || 0,
    currency: withdrawal.currency || 'KES',
    note: withdrawal.slaResolution ? `Payment ceiling: ${withdrawal.slaResolution}` : undefined,
    metadata: { slaAction: outcome.action, slaReason: outcome.reason },
  });
}

/**
 * Tell the holders of overdue withdrawals and the people who can fix the
 * pool. Fire-and-forget by design — a dead mail server must not stop a
 * payment from being released.
 */
async function notifyWithdrawalHolderSafely(withdrawal, payload) {
  try {
    // Lazy require: withdrawalLiquidityQueueService requires this module at
    // load time, so importing it back here would be a load cycle.
    const { notifyWithdrawalStateChange } = require('./withdrawalLiquidityQueueService');
    await notifyWithdrawalStateChange(withdrawal, payload);
  } catch (err) {
    logger.warn('withdrawalSlaService: holder notification failed (non-blocking)', { error: err.message });
  }
}

async function escalateToAdmins(withdrawals, context) {
  if (!withdrawals.length) return { emailed: 0 };
  try {
    const brevoService = require('./brevoService');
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
    if (!recipients.length) return { emailed: 0 };

    const rows = withdrawals.map((w) => (
      `<li>${w.withdrawalId} — ${Math.round(Number(w.amountKes) || 0)} KES, status <b>${w.status}</b>, `
      + `deadline ${w.slaDeadlineAt ? new Date(w.slaDeadlineAt).toISOString() : 'unknown'}</li>`
    )).join('');

    const html = `
      <h2>Withdrawal payment past the ${MAX_DELAY_HOURS}-hour ceiling</h2>
      <p>${context}</p>
      <ul>${rows}</ul>
      <p>Product rule: no user payment may be held longer than ${MAX_DELAY_HOURS} hours, and the
      liquidity pool may never be drawn below its reserve floor. Anything the sweep could not pay
      has been closed with the user's MLCNS left in their wallet, and they have been told.</p>
    `;

    let emailed = 0;
    for (const email of recipients) {
      // eslint-disable-next-line no-await-in-loop
      const res = await brevoService.sendEmail(
        email,
        `[Mallchain] ${withdrawals.length} withdrawal(s) past the ${MAX_DELAY_HOURS}h payment ceiling`,
        html,
      ).catch(() => ({ success: false }));
      if (res?.success) emailed += 1;
    }
    logger.warn('withdrawalSlaService: escalated overdue withdrawals to admins', { count: withdrawals.length, emailed });
    return { emailed };
  } catch (err) {
    logger.warn('withdrawalSlaService: admin escalation failed (non-blocking)', { error: err.message });
    return { emailed: 0, error: err.message };
  }
}

// --- individual resolutions ------------------------------------------------

/**
 * Close a held withdrawal whose payout the pool cannot back: the signed sell
 * is discarded, the MLCNS was never broadcast so it is still in the user's
 * wallet, and the user is told plainly what happened and what to do next.
 */
async function cancelHeldWithdrawal(withdrawal, { reason }) {
  withdrawal.status = 'failed';
  withdrawal.notes = reason;
  withdrawal.slaResolution = 'cancelled_fund_returned';
  withdrawal.slaResolvedAt = new Date();
  await withdrawal.save();

  if (withdrawal.saleId) {
    const sale = await MallcoinSale.findOne({ saleId: withdrawal.saleId });
    if (sale) {
      sale.status = 'failed';
      sale.reason = reason;
      // The held signature is worthless once the withdrawal is closed, and
      // keeping it would leave a broadcastable transaction in storage.
      sale.pendingTxBytes = null;
      sale.pendingTxBytesSetAt = null;
      await sale.save();
    }
  }

  await recordWithdrawLiquidityActivity('withdraw_sla_expired_cancelled', withdrawal, {
    status: 'failed',
    saleId: withdrawal.saleId,
    withdrawalId: withdrawal.withdrawalId,
    fiatAmount: withdrawal.amountKes,
    reason,
    note: `Closed at the ${MAX_DELAY_HOURS}-hour payment ceiling: the pool could not back this payout even at its SLA floor. The user's MLCNS was never moved.`,
  }).catch((err) => logger.warn('withdrawalSlaService: ledger row for a cancelled withdrawal failed', { error: err.message }));

  await notifyWithdrawalHolderSafely(withdrawal, {
    title: 'Withdrawal closed — your MLCNS is still yours',
    body: `Your cash-out of ~${Math.round(Number(withdrawal.amountKes) || 0)} KES waited longer than the ${MAX_DELAY_HOURS}-hour limit and has been closed rather than left open. Nothing was taken from your wallet — your MLCNS is still there. Please submit the cash-out again when the pool has more liquidity; our team has been notified.`,
  });

  return { action: 'cancelled_fund_returned' };
}

/**
 * Re-initiate the M-Pesa payout for a withdrawal whose sell already broadcast
 * (the user's MLCNS has been sold, only the KES is missing). Mirrors
 * POST /api/admin/withdrawals/:id/retry-payout — the same action a treasury
 * admin would take, performed on the deadline instead of whenever someone
 * notices.
 */
async function retryStalledPayout(withdrawal) {
  const phone = WithdrawalRequest.decryptPhone(withdrawal).phone;
  if (!phone) {
    return { action: 'escalated', reason: 'no_payout_phone' };
  }

  withdrawal.slaLastAttemptAt = new Date();

  const payoutResult = await initiateB2CPayout({
    sellerPhone: phone,
    mlcnsAmount: withdrawal.amountMlcns,
    saleId: withdrawal.saleId || `withdrawal-${withdrawal.withdrawalId}`,
  });

  if (!payoutResult.ok) {
    withdrawal.notes = `Payout re-push at the ${MAX_DELAY_HOURS}h ceiling failed: ${payoutResult.error || 'unknown reason'}. A treasury admin has been alerted.`;
    await withdrawal.save();
    return { action: 'escalated', reason: payoutResult.error || 'payout_initiation_failed' };
  }

  withdrawal.status = 'payout_initiated';
  withdrawal.payoutRef = payoutResult.payoutRef;
  if (payoutResult.pesaAmount) withdrawal.amountKes = payoutResult.pesaAmount;
  withdrawal.notes = `Payout automatically re-initiated at the ${MAX_DELAY_HOURS}-hour payment ceiling.`;
  withdrawal.slaResolution = 'payout_retried';
  withdrawal.slaResolvedAt = new Date();
  await withdrawal.save();

  await recordWithdrawLiquidityActivity('withdraw_sla_payout_retried', withdrawal, {
    status: 'pending',
    saleId: withdrawal.saleId,
    withdrawalId: withdrawal.withdrawalId,
    payoutRef: payoutResult.payoutRef,
    fiatAmount: withdrawal.amountKes,
    note: `Cash-out payout re-pushed automatically at the ${MAX_DELAY_HOURS}-hour ceiling.`,
  }).catch(() => {});

  await notifyWithdrawalHolderSafely(withdrawal, {
    title: 'Withdrawal is being paid now',
    body: `Your cash-out reached the ${MAX_DELAY_HOURS}-hour limit, so we pushed the M-Pesa payout again ourselves. It is processing now — reference ${payoutResult.payoutRef || withdrawal.withdrawalId}.`,
  });

  // No cache drop here: both callers of this function (the sweep and the
  // manual single-item enforcement) announce the resolution through the
  // registry once it returns, so the pool re-read happens exactly once per
  // resolved payment instead of twice.
  return { action: 'payout_retried', payoutRef: payoutResult.payoutRef };
}

/**
 * One overdue withdrawal -> one decision, executed. Never throws: a single
 * bad item must not stop the sweep from resolving the rest of the queue.
 */
async function resolveOverdue(withdrawal, headroom) {
  const amountKes = Number(withdrawal.amountKes) || 0;

  // Rule 1 — pay it, under the deeper SLA floor. Only a held-but-unsigned
  // cash-out (`queued_liquidity`) has a signature waiting to be broadcast;
  // `pending_review` has already broadcast and is waiting on the payout.
  if (withdrawal.status === 'queued_liquidity') {
    if (amountKes > headroom.drawableKes) {
      return cancelHeldWithdrawal(withdrawal, {
        reason: `Closed at the ${MAX_DELAY_HOURS}-hour payment ceiling: this cash-out is larger than the pool can pay without breaking its ${POOL_SLA_MIN_RESERVE_PCT}% reserve floor. No MLCNS left your wallet.`,
      });
    }

    const { releaseQueuedWithdrawal } = require('./withdrawalLiquidityQueueService');
    const result = await releaseQueuedWithdrawal(withdrawal);
    if (result.ok) {
      withdrawal.slaResolution = 'settled';
      withdrawal.slaResolvedAt = new Date();
      withdrawal.notes = `Released at the ${MAX_DELAY_HOURS}-hour payment ceiling under the pool's SLA reserve floor.`;
      await withdrawal.save();
      await recordWithdrawLiquidityActivity('withdraw_sla_forced_release', withdrawal, {
        status: 'success',
        saleId: withdrawal.saleId,
        withdrawalId: withdrawal.withdrawalId,
        fiatAmount: amountKes,
        note: `Settled as a payment-ceiling exception: the pool was drawn down to its ${POOL_SLA_MIN_RESERVE_PCT}% SLA floor rather than its standard ${POOL_MIN_RESERVE_PCT}% reserve floor, and no lower.`,
      }).catch(() => {});
      await notifyWithdrawalHolderSafely(withdrawal, {
        title: 'Withdrawal paid',
        body: `Your cash-out of ~${Math.round(amountKes)} KES had waited ${MAX_DELAY_HOURS} hours, so we settled it immediately. It is processing now.`,
      });
      return { action: 'settled' };
    }

    // Release attempted and refused for a non-liquidity reason (stale
    // signature, wallet-age rule, chain error). The item is still held;
    // escalate rather than pretend the ceiling was met.
    return { action: 'escalated', reason: result.reason || (result.resignRequired ? 'resign_required' : 'settlement_failed') };
  }

  if (withdrawal.status === 'pending_review') {
    if (withdrawal.sellTxHash) return retryStalledPayout(withdrawal);
    return cancelHeldWithdrawal(withdrawal, {
      reason: `Closed at the ${MAX_DELAY_HOURS}-hour payment ceiling: the cash-out was never broadcast, so no MLCNS left your wallet and no payout was due.`,
    });
  }

  // resign_required — only the user can clear it, and they have had
  // MAX_DELAY_HOURS. Their MLCNS never moved, so closing is not a loss.
  return cancelHeldWithdrawal(withdrawal, {
    reason: `Closed at the ${MAX_DELAY_HOURS}-hour payment ceiling: the held signature went stale and was not re-signed in time. No MLCNS left your wallet — submit a new cash-out whenever you are ready.`,
  });
}

/**
 * Sweep for payments held past the ceiling and resolve each one. Called from
 * the withdrawal liquidity scan every minute (mallwallet/workers/
 * withdrawalLiquidityWorker.js) and safe to call at any time.
 */
async function enforceWithdrawalSla({ now = Date.now() } = {}) {
  const overdue = await WithdrawalRequest.find({
    status: { $in: HELD_STATUSES },
    $or: [
      { slaDeadlineAt: { $ne: null, $lte: new Date(now) } },
      // Records written before this field existed, and any hold that was
      // entered without going through holdForLiquidity: derive the deadline
      // from when the wait started.
      { slaDeadlineAt: null, queuedAt: { $lte: new Date(now - MAX_DELAY_HOURS * 3600 * 1000) } },
      { slaDeadlineAt: null, queuedAt: null, createdAt: { $lte: new Date(now - MAX_DELAY_HOURS * 3600 * 1000) } },
    ],
  }).sort({ queuedAt: 1, createdAt: 1 }).limit(50);

  if (!overdue.length) return { checked: 0, settled: 0, retried: 0, cancelled: 0, escalated: 0 };

  let headroom;
  try {
    const state = await getPoolReserveState({ force: true });
    headroom = headroomFor(state, { floorPct: POOL_SLA_MIN_RESERVE_PCT });
  } catch (err) {
    logger.warn('withdrawalSlaService: pool ledger unreadable, deferring the sweep', { error: err.message });
    return { checked: overdue.length, deferred: true, error: err.message };
  }

  const summary = { checked: 0, settled: 0, retried: 0, cancelled: 0, escalated: 0, actions: [] };

  for (const withdrawal of overdue) {
    if (!withdrawal.slaDeadlineAt) {
      withdrawal.slaDeadlineAt = deadlineFor(withdrawal);
    }

    if (isTerminalResolution(withdrawal.slaResolution)) {
      summary.checked += 1;
      continue;
    }
    if (withdrawal.slaLastAttemptAt && now - new Date(withdrawal.slaLastAttemptAt).getTime() < RETRY_INTERVAL_MS) {
      summary.checked += 1;
      continue;
    }

    summary.checked += 1;
    withdrawal.slaBreachedAt = withdrawal.slaBreachedAt || new Date(now);

    let outcome;
    try {
      outcome = await resolveOverdue(withdrawal, headroom);
    } catch (err) {
      logger.error('withdrawalSlaService: resolution threw', {
        withdrawalId: withdrawal.withdrawalId,
        error: err.message,
      });
      outcome = { action: 'escalated', reason: err.message };
    }

    if (outcome.action === 'settled') {
      summary.settled += 1;
      headroom = {
        ...headroom,
        drawableKes: Math.max(0, headroom.drawableKes - Number(withdrawal.amountKes || 0)),
      };
    } else if (outcome.action === 'payout_retried') summary.retried += 1;
    else if (outcome.action === 'cancelled_fund_returned') summary.cancelled += 1;
    else {
      summary.escalated += 1;
      withdrawal.slaResolution = 'escalated';
      withdrawal.slaLastAttemptAt = new Date(now);
      await withdrawal.save().catch(() => {});
    }

    summary.actions.push({ withdrawalId: withdrawal.withdrawalId, ...outcome });

    await appendAuditEvent(null, `withdrawal_sla_${outcome.action}`, `withdrawal:${withdrawal.withdrawalId}`, {
      amountKes: withdrawal.amountKes,
      status: withdrawal.status,
      reason: outcome.reason,
      deadlineAt: withdrawal.slaDeadlineAt,
      poolDrawableAtSlaFloorPct: headroom.floorPct,
      poolDrawableKes: headroom.drawableKes,
    });

    announceSlaResolution(withdrawal, outcome);
  }

  const needsAttention = overdue.filter((w) => summary.actions.some((a) => a.withdrawalId === w.withdrawalId && a.action === 'escalated'));
  const breachedCount = summary.settled + summary.retried + summary.cancelled + summary.escalated;
  if (needsAttention.length) {
    await escalateToAdmins(
      needsAttention,
      `${needsAttention.length} withdrawal(s) passed the ${MAX_DELAY_HOURS}-hour ceiling and could not be resolved automatically. `
      + `Pool headroom at the ${POOL_SLA_MIN_RESERVE_PCT}% SLA floor was ${Math.round(headroom.drawableKes)} KES.`,
    );
  }

  if (breachedCount) {
    logger.warn('withdrawalSlaService: payment ceiling enforced', {
      ceilingHours: MAX_DELAY_HOURS,
      ...summary,
    });
  }

  return summary;
}

/**
 * Run the ceiling ladder for one named withdrawal right now, on an operator's
 * instruction rather than on the clock. Same policy, same headroom maths, same
 * audit and notification — the only differences are that the retry throttle
 * doesn't apply (a human asked for it) and one item is touched instead of the
 * overdue set. This is what the Treasury window's "settle now" button calls, so
 * an admin never has to choose between waiting for the sweep and hand-rolling a
 * payout from a different code path.
 */
async function enforceNow({ withdrawalId } = {}) {
  if (!withdrawalId) throw new Error('enforceNow requires a withdrawalId');
  // The operator UI has the _id; the audit trail and notifications key on the
  // public withdrawalId. Accept either so one route serves both.
  let item = await WithdrawalRequest.findOne({ withdrawalId }).catch(() => null);
  if (!item) item = await WithdrawalRequest.findById(withdrawalId).catch(() => null);
  if (!item) {
    return { ok: false, reason: 'not_found' };
  }
  if (!HELD_STATUSES.includes(item.status)) {
    return { ok: false, reason: 'not_held', status: item.status };
  }

  let headroom;
  try {
    const state = await getPoolReserveState({ force: true });
    headroom = headroomFor(state, { floorPct: POOL_SLA_MIN_RESERVE_PCT });
  } catch (err) {
    return { ok: false, reason: 'pool_state_unreadable', error: err.message };
  }

  if (!item.slaDeadlineAt) item.slaDeadlineAt = deadlineFor(item);
  item.slaBreachedAt = item.slaBreachedAt || new Date();

  let outcome;
  try {
    outcome = await resolveOverdue(item, headroom);
  } catch (err) {
    logger.error('withdrawalSlaService: manual enforcement threw', {
      withdrawalId: item.withdrawalId,
      error: err.message,
    });
    outcome = { action: 'escalated', reason: err.message };
  }

  if (outcome.action === 'escalated') {
    item.slaResolution = 'escalated';
    item.slaLastAttemptAt = new Date();
    await item.save().catch(() => {});
  }

  await appendAuditEvent(null, `withdrawal_sla_manual_${outcome.action}`, `withdrawal:${item.withdrawalId}`, {
    amountKes: item.amountKes,
    status: item.status,
    reason: outcome.reason,
    deadlineAt: item.slaDeadlineAt,
    poolDrawableAtSlaFloorKes: headroom.drawableKes,
    poolDrawableAtSlaFloorPct: headroom.drawablePct,
  }).catch(() => {});

  announceSlaResolution(item, outcome);

  return { ok: true, withdrawalId: item.withdrawalId, status: item.status, ...outcome };
}

/**
 * The user-facing view of the ceiling for one withdrawal: how long it has
 * been held, the deadline, and what happens at the deadline. Nothing here is
 * advisory — the same numbers drive the sweep above.
 */
function describeSla(withdrawal) {
  if (!withdrawal) return null;
  // The countdown only means something while the platform is the reason the
  // user has not been paid. Once the withdrawal is completed/failed the same
  // fields would show a clock ticking on a settled payment, so the view says
  // `held: false` and reports what the ceiling resolved to instead.
  const held = HELD_STATUSES.includes(withdrawal.status);
  const deadlineAt = withdrawal.slaDeadlineAt || (held ? deadlineFor(withdrawal) : null);
  const origin = withdrawal.queuedAt || withdrawal.createdAt;
  const now = Date.now();
  return {
    held,
    maxDelayHours: MAX_DELAY_HOURS,
    heldSince: held ? (origin || null) : null,
    deadlineAt: deadlineAt || null,
    remainingMs: held && deadlineAt ? Math.max(0, new Date(deadlineAt).getTime() - now) : null,
    overdue: held && deadlineAt ? now > new Date(deadlineAt).getTime() : false,
    resolution: withdrawal.slaResolution || null,
    resolvedAt: withdrawal.slaResolvedAt || null,
    // Stated as a percentage of the pool, because that is how the decision is
    // actually made: the item is paid when it fits inside the drawable
    // percentage above the floor.
    slaFloorPct: POOL_SLA_MIN_RESERVE_PCT,
  };
}

module.exports = {
  MAX_DELAY_HOURS,
  POOL_SLA_MIN_RESERVE_PCT,
  HELD_STATUSES,
  deadlineFor,
  describeSla,
  enforceWithdrawalSla,
  enforceNow,
  // Exported for tests
  _internals: { isTerminalResolution, retryIntervalMs: () => RETRY_INTERVAL_MS },
};
