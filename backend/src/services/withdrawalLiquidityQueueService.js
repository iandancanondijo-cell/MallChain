const WithdrawalRequest = require('../models/WithdrawalRequest');
const MallcoinSale = require('../models/MallcoinSale');
const User = require('../models/user');
const { getPoolReserveState, headroomFor } = require('./poolReserveService');
const { executeSellSettlement } = require('./sellExecutionService');
const { recordWithdrawLiquidityActivity } = require('./liquidityActivityService');
// A released queue item journals its own settlement row, which syncs every
// component through that row. What the scan still has to do afterwards is tell
// the pool "your position changed, re-read it" — done through the registry so
// the buy gate and the chain mirror come along too, instead of this file
// maintaining its own private half of the sync.
const { announceExternalFlow } = require('./flowSyncService');
const { notifyUser } = require('./notify');
const logger = require('../utils/logger');
const { blindIndex } = require('../utils/fieldEncryption');
const { checkWalletWithdrawalAge } = require('./walletAgeService');
const { deadlineFor } = require('./withdrawalSlaService');

/**
 * Notifies the withdrawer of a state change. Falls back to a direct SMS
 * (the withdrawal's own phone number) when the wallet was never linked to a
 * User account — POST /sell itself needs no login, so this is the common
 * case, not an edge case.
 */
async function notifyWithdrawalStateChange(withdrawal, { title, body }) {
  try {
    const user = await User.findOne({ walletAddress_blind: blindIndex(withdrawal.walletAddress) });
    if (user) {
      await notifyUser(user, { kind: 'system', title, body, category: 'withdrawals' });
      return;
    }
    const decryptedPhone = WithdrawalRequest.decryptPhone(withdrawal).phone;
    if (decryptedPhone) {
      const { sendSMS } = require('./brevoService');
      await sendSMS(decryptedPhone, `${title} — ${body}`).catch(() => {});
    }
  } catch (err) {
    logger.warn('withdrawalLiquidityQueueService: notification failed (non-blocking)', { error: err.message });
  }
}

/**
 * Holds a signed withdrawal instead of broadcasting it: MLCNS stays in the
 * user's wallet, nothing touches the chain, until processQueuedWithdrawals()
 * releases it once the pool has recovered. `sale`/`withdrawal` are already-
 * created documents (matching the original /sell flow's own placement of
 * record creation) — this just transitions them into the held state.
 */
async function holdForLiquidity({ sale, withdrawal, txBytes, estimatedKes, reserveKes }) {
  const now = new Date();

  sale.status = 'queued_liquidity';
  sale.pendingTxBytes = txBytes; // encrypted on save via MallcoinSale's pre-save hook
  sale.pendingTxBytesSetAt = now;
  await sale.save();

  withdrawal.status = 'queued_liquidity';
  withdrawal.queuedAt = now;
  // The 72-hour promise starts here and is recorded so the queue depth, the
  // user's own view and the admin panel all count down the same deadline
  // (services/withdrawalSlaService.js).
  withdrawal.slaDeadlineAt = deadlineFor({ queuedAt: now, createdAt: now });
  withdrawal.notes = 'Pool liquidity is temporarily insufficient — this withdrawal is queued and will be processed automatically once liquidity recovers.';
  await withdrawal.save();

  await recordWithdrawLiquidityActivity('withdraw_queued_liquidity', withdrawal, {
    status: 'pending',
    reserveKes,
    fiatAmount: estimatedKes,
    note: 'Withdrawal queued pending pool liquidity recovery.',
  });

  await notifyWithdrawalStateChange(withdrawal, {
    title: 'Withdrawal queued',
    body: `Your withdrawal of ~${Math.round(estimatedKes)} KES is queued until pool liquidity recovers — no action needed, it will process automatically and never later than ${withdrawal.slaDeadlineAt ? new Date(withdrawal.slaDeadlineAt).toISOString().slice(0, 10) : 'within 72 hours'}.`,
  });
}

/**
 * Releases one queued withdrawal: decrypts its held signed tx and runs the
 * real settlement sequence. Distinguishes a stale (sequence-mismatch)
 * signature from a genuine failure — see executeSellSettlement's
 * broadcastSignedTx classification.
 */
async function releaseQueuedWithdrawal(withdrawal) {
  const sale = await MallcoinSale.findOne({ saleId: withdrawal.saleId });
  if (!sale || !sale.pendingTxBytes) {
    logger.error('withdrawalLiquidityQueueService: queued withdrawal has no held transaction', {
      withdrawalId: withdrawal.withdrawalId,
      saleId: withdrawal.saleId,
    });
    return { ok: false, reason: 'missing_pending_tx' };
  }

  const txBytes = MallcoinSale.decryptPendingTxBytes(sale);

  // Wallet-age rule, checked before settlement or any write: a withdrawal for
  // a wallet under the minimum simply stays queued with its signature intact.
  // executeSellSettlement performs the same check again at the final broadcast
  // boundary, where it owns signature consumption.
  const ageCheck = await checkWalletWithdrawalAge(withdrawal.walletAddress);
  if (!ageCheck.ok) {
    logger.info('withdrawalLiquidityQueueService: held withdrawal skipped — wallet age not met', {
      withdrawalId: withdrawal.withdrawalId,
      walletAddress: withdrawal.walletAddress,
      code: ageCheck.code,
      ageDays: ageCheck.ageDays,
      minimumDays: ageCheck.minimumDays,
    });
    return { ok: false, reason: ageCheck.code || 'wallet_age_not_met' };
  }

  // executeSellSettlement consumes pendingTxBytes only after its price and
  // wallet-age preflight gates pass. A temporary verification failure therefore
  // leaves the signed transaction intact for the next scan.
  const result = await executeSellSettlement({
    sale,
    withdrawal,
    txBytes,
    amount: withdrawal.amountMlcns,
    phone: WithdrawalRequest.decryptPhone(withdrawal).phone,
    sellerAddress: withdrawal.walletAddress,
    saleId: withdrawal.saleId,
    withdrawalId: withdrawal.withdrawalId,
    estimatedKes: withdrawal.amountKes,
  });

  // 200 = sold and payout in flight, 202 = sold and payout held for retry. Both
  // mean the queue did its job (the signature was broadcast and the withdrawal
  // left the queue), so neither may be reported as a failed release — a release
  // that "failed" after broadcasting would be re-tried by the next scan and
  // sell the same MLCNS twice.
  if (result.status === 200 || result.status === 202) {
    await notifyWithdrawalStateChange(withdrawal, {
      title: 'Withdrawal released',
      body: result.status === 202
        ? 'Pool liquidity has recovered and your MLCNS was cashed out. The M-Pesa payment is queued and will be sent shortly.'
        : 'Pool liquidity has recovered — your withdrawal is now processing.',
    });
    return { ok: true };
  }

  if (result.status === 409) {
    await notifyWithdrawalStateChange(withdrawal, {
      title: 'Action needed: re-sign your withdrawal',
      body: 'Your withdrawal was ready to process, but your account made another transaction while it waited, so the held signature is now stale. Please re-sign it to continue.',
    });
    return { ok: false, resignRequired: true };
  }

  return {
    ok: false,
    reason: result.body?.error || 'settlement_failed',
    code: result.body?.code,
    retryable: result.body?.retryable === true,
  };
}

/**
 * Scans queued withdrawals oldest-first against the pool's *current*
 * drawable headroom, releasing what fits. Strict FIFO — stops at the first
 * withdrawal that doesn't fit rather than skipping ahead to smaller ones
 * behind it, matching "wait in a queue" as a literal first-come-first-served
 * model (not bin-packing for maximum pool utilization).
 *
 * The headroom is a percentage calculation, not the whole reserve: it is the
 * part of what the pool actually holds that sits above its reserve floor
 * (POOL_MIN_RESERVE_PCT of cumulative inflow, default 20%). The queue can
 * therefore never drain the pool — releases stop while the floor is still
 * intact, which is the point of the floor. Each release is deducted from the
 * running headroom so one scan cannot jointly promise more than it has.
 */
async function processQueuedWithdrawals({ floorPct } = {}) {
  let drawableKes;
  let reserveFloorPct;
  try {
    // force: a scan runs right after the inflow that is supposed to unblock
    // it, so it must read the ledger, not a cached tick.
    const state = await getPoolReserveState({ force: true });
    const headroom = headroomFor(state, floorPct === undefined ? {} : { floorPct });
    drawableKes = headroom.drawableKes;
    reserveFloorPct = headroom.floorPct;
  } catch (err) {
    logger.warn('withdrawalLiquidityQueueService: pool read failed, skipping this scan', { error: err.message });
    return { released: [], skipped: true };
  }

  const queued = await WithdrawalRequest.find({ status: 'queued_liquidity' }).sort({ queuedAt: 1 });
  const released = [];

  for (const withdrawal of queued) {
    if (Number(withdrawal.amountKes) > drawableKes) break;

    const result = await releaseQueuedWithdrawal(withdrawal);
    if (result.ok) {
      drawableKes -= Number(withdrawal.amountKes);
      released.push(withdrawal.withdrawalId);
    }
    // resign_required / other failure: leave it out of the queue (status
    // changed by releaseQueuedWithdrawal / executeSellSettlement already)
    // and keep scanning the rest — one bad item shouldn't block the queue.
  }

  // Money has left the pool: the next gate check must see the new position
  // immediately, not one cache tick later. status 'info' because each released
  // settlement already published its own trade and wallet update through its
  // journal row — this announcement exists to re-read the pool, the buy gate
  // and the chain mirror, not to tell the user twice.
  if (released.length) {
    announceExternalFlow({
      flow: 'withdraw',
      stage: 'liquidity_queue_released',
      status: 'info',
      affectsReserves: true,
      direction: 'out',
      amountMlcns: 0,
      fiatAmount: 0,
      metadata: { released, count: released.length },
    });
  }

  return { released, skipped: false, drawableKes, reserveFloorPct };
}

module.exports = { holdForLiquidity, releaseQueuedWithdrawal, processQueuedWithdrawals, notifyWithdrawalStateChange };
