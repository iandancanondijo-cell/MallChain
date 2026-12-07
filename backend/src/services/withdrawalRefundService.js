/* eslint-env node */
/* global require, module, process, console */
const WithdrawalRequest = require('../models/WithdrawalRequest');
const MallcoinSale = require('../models/MallcoinSale');
const B2CPayout = require('../models/B2CPayout');
const TreasuryLedger = require('../models/TreasuryLedger');
const logger = require('../utils/logger');
const config = require('../config').config;
const { resolveSigningMnemonic } = require('../utils/signingKeys');
const { transferFromMnemonic } = require('./mallcoinTxBuilder');
const { getWalletBalance } = require('./mallcoinService');
const { appendAuditEvent } = require('./auditChainService');

// Refunding a failed cash-out.
//
// A cash-out is two moves: the user's MLCNS leaves their wallet (the signed sell
// broadcasts), and KES arrives on their phone (the B2C payout). When the second
// move fails for good, the first one has already happened — the seller is left
// with neither their MLCNS nor their shillings. Nothing in the codebase returned
// the MLCNS: `cancelHeldWithdrawal` only closes waits where the sell NEVER
// broadcast, and the admin resolve route records a refund that a human performed
// somewhere else. Both leave the sold-and-unpaid holder stranded, which is what
// this service ends.
//
// What it will NOT do is guess. A refund is signed only when the platform's own
// records prove the user is owed their MLCNS and cannot also be paid KES:
//
//   1. The sell must have BROADCAST. `sellTxHash` is written at
//      sellExecutionService.js only after the chain confirms code 0, so it is the
//      one field that distinguishes "the MLCNS is gone" from "nothing moved".
//      Refunding a row with no sellTxHash would mint MLCNS for a wallet that
//      never lost any — that is the case `cancelHeldWithdrawal` closes instead.
//   2. The payout must be DEAD, not merely late. `status: 'failed'` means
//      Safaricom answered and refused (see b2cPayoutService.js: an unreachable
//      provider holds for a human rather than failing, precisely because the
//      payment might have happened). For a hold that outlived its 72-hour
//      ceiling, the sweep also requires that no B2C payout is sitting
//      'initiated'/'succeeded' for the same sale — otherwise a refund here and a
//      payout landing later would pay the same cash-out twice.
//
// Once both hold, the transfer is claimed atomically before anything is signed,
// and the claim survives a crash mid-broadcast (`refundState: 'broadcast'`
// records the tx hash before the withdrawal is closed as 'refunded'), so a
// restart between "chain moved the MLCNS" and "we wrote it down" finishes the
// bookkeeping instead of paying a second time.

const MAX_ATTEMPTS = Number(process.env.WITHDRAWAL_REFUND_MAX_ATTEMPTS) || 5;
// How long an escalated, never-initiated payout must stay unresolved before the
// platform stops waiting on a human and returns the MLCNS.
const ESCALATED_GRACE_MS = Number(process.env.WITHDRAWAL_REFUND_ESCALATED_GRACE_HOURS || 24) * 60 * 60 * 1000;

function autoRefundEnabled() {
  // 'false' and '0' both switch it off, matching how the other opt-out flags in
  // .env are written.
  const flag = String(process.env.WITHDRAWAL_AUTO_REFUND_ENABLED ?? '').toLowerCase();
  return flag !== 'false' && flag !== '0';
}

let sweepInFlight = false;

async function deriveAddress(mnemonic) {
  const { DirectSecp256k1HdWallet } = require('@cosmjs/proto-signing');
  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, { prefix: config.chain.prefix });
  const [account] = await wallet.getAccounts();
  return account.address;
}

/**
 * The MLCNS the holder is owed back, or 0 when nothing needs returning.
 * `reason` explains a 0 to the caller — "nothing moved" and "we cannot tell"
 * are different answers, and only the third one (owed) may be acted on.
 */
function refundOwedMlcns(withdrawal) {
  const amount = Number(withdrawal?.amountMlcns) || 0;
  if (amount <= 0) return { owed: 0, reason: 'no MLCNS amount on the record' };
  if (!withdrawal.sellTxHash) {
    return { owed: 0, reason: 'the sell never broadcast — the MLCNS is still in the user wallet, so there is nothing to return' };
  }
  return { owed: amount, reason: null };
}

/**
 * True when a KES payout for this sale may still move: Safaricom accepted it and
 * the callback has not reported a terminal result. A refund must never race one.
 */
async function payoutStillPossible(withdrawal) {
  const keys = [
    withdrawal.saleId,
    `withdrawal-${withdrawal.withdrawalId}`,
    withdrawal.payoutRef,
  ].filter(Boolean);
  if (keys.length === 0) return false;
  const live = await B2CPayout.findOne({
    saleId: { $in: keys },
    payoutStatus: { $in: ['initiated', 'pending', 'succeeded'] },
  }).lean();
  return Boolean(live);
}

/**
 * Which kind of unpaid-and-owed row this is, or null.
 *
 * 'terminal_failure'  — status 'failed': refused outright, nothing further can pay it.
 * 'escalated_unpaid'  — still a hold, but past its 72-hour ceiling, the ceiling
 *                       sweep gave up on it ('escalated'), no payout ever reached
 *                       the provider, and the grace period has passed. This is the
 *                       shape of a deployment whose B2C credentials are refused:
 *                       the sell broadcasts and the payout never starts.
 */
async function refundBasis(withdrawal) {
  if (!withdrawal) return null;
  if (withdrawal.status === 'failed') return { kind: 'terminal_failure' };
  if (withdrawal.status !== 'pending_review') return null;
  if (withdrawal.slaResolution !== 'escalated') return null;

  const breachedAt = withdrawal.slaBreachedAt || withdrawal.slaDeadlineAt;
  if (!breachedAt || Date.now() - new Date(breachedAt).getTime() < ESCALATED_GRACE_MS) return null;
  if (await payoutStillPossible(withdrawal)) return null;
  return { kind: 'escalated_unpaid' };
}

/**
 * Write the refund's own record before anything that can fail afterwards:
 * the tx hash and 'broadcast' state are what stop a crash between the
 * broadcast and the status transition from turning into a second payment.
 */
async function markBroadcast(row, transfer) {
  await WithdrawalRequest.updateOne(
    { _id: row._id },
    {
      $set: {
        refundState: 'broadcast',
        refundTxHash: transfer.txHash,
        refundHeight: transfer.height || null,
      },
    }
  );
}

/**
 * Close the row: 'failed' -> 'refunded'. The model's post-save hook journals the
 * pool-ledger `withdrawal_refunded` row and pushes the owner's wallet room, so
 * this single save is what makes the movement visible everywhere else.
 */
async function markCredited(row, { txHash, amountMlcns, note }) {
  const withdrawal = await WithdrawalRequest.findById(row._id);
  if (!withdrawal) return null;
  withdrawal.status = 'refunded';
  withdrawal.refundState = 'credited';
  withdrawal.refundTxHash = txHash;
  withdrawal.refundAmountMlcns = amountMlcns;
  withdrawal.refundedAt = new Date();
  withdrawal.refundLastError = undefined;
  if (note) withdrawal.notes = note;
  await withdrawal.save();
  return withdrawal;
}

async function notifyHolder(withdrawal, { amountMlcns, txHash }) {
  try {
    const { notifyWithdrawalStateChange } = require('./withdrawalLiquidityQueueService');
    await notifyWithdrawalStateChange(withdrawal, {
      title: 'Cash-out refunded — your MLCNS is back in your wallet',
      body: `Your cash-out of ${amountMlcns} MLCNS could not be paid out, so the full amount has been returned `
        + `to your wallet on-chain (tx ${txHash}). Nothing more is required from you; you can cash out again `
        + 'when the payout channel is available.',
    });
  } catch (err) {
    logger.warn('withdrawalRefund', 'holder notification failed (non-blocking)', { error: err.message });
  }
}

async function recordFailure(row, reason, { abandon = false } = {}) {
  await WithdrawalRequest.updateOne(
    { _id: row._id },
    {
      $set: {
        refundLastError: reason,
        ...(abandon ? { refundState: 'abandoned' } : {}),
      },
    }
  );
  logger.error('withdrawalRefund', { withdrawalId: row.withdrawalId, error: reason, abandoned: abandon });
}

/**
 * Send a failed cash-out's MLCNS back to the holder's wallet from the treasury.
 *
 * @param {object} withdrawal a WithdrawalRequest row (or its lean copy)
 * @param {{trigger?: string, actor?: string, note?: string}} opts
 * @returns {Promise<{action: string, reason?: string, txHash?: string, amountMlcns?: number}>}
 */
async function refundFailedWithdrawal(withdrawal, { trigger = 'payout_callback', actor = 'system', note } = {}) {
  if (!withdrawal) return { action: 'skipped', reason: 'no withdrawal' };
  if (!autoRefundEnabled()) return { action: 'disabled', reason: 'WITHDRAWAL_AUTO_REFUND_ENABLED=false' };

  // Re-read rather than trust the caller's copy: this is reachable from a payout
  // callback, from the status mirror and from the hourly sweep, and the row may
  // have moved — or already been refunded — since whichever of them loaded it.
  const row = await WithdrawalRequest.findById(withdrawal._id).lean();
  if (!row) return { action: 'skipped', reason: 'withdrawal not found' };
  if (row.refundState) return { action: 'skipped', reason: `refund already ${row.refundState}` };

  const { owed, reason } = refundOwedMlcns(row);
  if (!owed) return { action: 'not_owed', reason };
  const basis = await refundBasis(row);
  if (!basis) return { action: 'skipped', reason: 'the fiat payout is not terminally failed yet' };

  // Claim: only the writer that moves refundState from absent to 'pending' may
  // sign. Safaricom retries a callback it did not get a 200 for, the status
  // mirror and the hourly sweep can all arrive at the same row at once.
  const claimed = await WithdrawalRequest.findOneAndUpdate(
    { _id: row._id, status: row.status, refundState: null },
    {
      $set: {
        refundState: 'pending',
        refundAmountMlcns: owed,
        refundInitiatedAt: new Date(),
        refundTrigger: trigger,
      },
      $inc: { refundAttempts: 1 },
    },
    { new: true }
  ).lean();
  if (!claimed) return { action: 'skipped', reason: 'another writer claimed this refund' };

  const attempts = Number(claimed.refundAttempts) || 1;
  if (attempts > MAX_ATTEMPTS) {
    await recordFailure(claimed, `giving up after ${attempts - 1} attempts`, { abandon: true });
    return { action: 'abandoned', reason: 'attempt ceiling reached', withdrawalId: claimed.withdrawalId };
  }

  const key = await resolveSigningMnemonic('treasury');
  if (!key.mnemonic) {
    const reason = `no treasury key to sign the refund: ${key.reason || 'unavailable'}`;
    await recordFailure(claimed, reason);
    return { action: 'retry_scheduled', reason, withdrawalId: claimed.withdrawalId };
  }

  // The treasury is the wallet the sold MLCNS was received into, so this is the
  // account that can hand it back. Checked before signing because a broadcast
  // that fails on insufficient funds still costs a fee and a sequence number.
  let treasuryAddress = null;
  try {
    treasuryAddress = await deriveAddress(key.mnemonic);
    const balance = await getWalletBalance(treasuryAddress);
    const available = Number(balance.availableDisplay) || 0;
    if (available < owed) {
      const reason = `treasury holds ${available} MLCNS, refund needs ${owed}`;
      await recordFailure(claimed, reason);
      return { action: 'retry_scheduled', reason, withdrawalId: claimed.withdrawalId };
    }
  } catch (err) {
    // A chain read that fails is not a reason to refuse the holder their money;
    // sign anyway and let the broadcast report the real state.
    logger.warn('withdrawalRefund', 'treasury balance pre-check unavailable, proceeding', { error: err.message });
  }

  try {
    const transfer = await transferFromMnemonic({
      mnemonic: key.mnemonic,
      toAddress: claimed.walletAddress,
      amountMlcns: owed,
      memo: `Mallchain cash-out refund ${claimed.withdrawalId}`,
    });

    await markBroadcast(claimed, transfer);

    // The burn share of a cash-out was destroyed, so the treasury funds the
    // refund from its own holding — recorded rather than quietly absorbed, or the
    // treasury ledger and the chain stop agreeing about where the MLCNS went.
    const sale = claimed.saleId ? await MallcoinSale.findOne({ saleId: claimed.saleId }).lean() : null;
    await TreasuryLedger.create([
      {
        txHash: transfer.txHash,
        activity: 'outflow_payout',
        amount: owed,
        direction: 'outflow',
        relatedSaleId: claimed.saleId || `withdrawal-${claimed.withdrawalId}`,
        description:
          `Refunded ${owed} MLCNS to ${claimed.walletAddress} for cash-out ${claimed.withdrawalId} `
          + `(sell tx ${claimed.sellTxHash}, payout ${basis.kind}). Signed by treasury key from ${key.source}`,
      },
      {
        txHash: transfer.txHash,
        activity: 'reconciliation',
        amount: owed,
        direction: 'inflow',
        relatedSaleId: claimed.saleId || `withdrawal-${claimed.withdrawalId}`,
        description:
          `Cash-out ${claimed.withdrawalId} closed as refunded: the fiat payout never reached the seller, `
          + `so the sold MLCNS was returned to their wallet. Net fiat obligation for this sale is zero.`
          + (sale?.burnAmount ? ` ${sale.burnAmount} MLCNS of it was burned at settlement and is covered by treasury holdings.` : ''),
      },
    ]).catch((ledgerErr) => {
      logger.warn('withdrawalRefund', 'treasury ledger rows failed (non-fatal)', { error: ledgerErr?.message || ledgerErr });
    });

    const settledNote = note
      || `Payout failed (${basis.kind === 'terminal_failure' ? 'refused by the payout provider' : 'held past its payment ceiling with no payout started'}); `
        + `${owed} MLCNS returned to the wallet on-chain (tx ${transfer.txHash}).`;
    const updated = await markCredited(claimed, { txHash: transfer.txHash, amountMlcns: owed, note: settledNote });

    appendAuditEvent(
      { id: actor, role: actor === 'system' ? 'system' : 'admin' },
      'withdrawal_refunded_onchain',
      `withdrawal:${claimed.withdrawalId}`,
      { walletAddress: claimed.walletAddress, amountMlcns: owed, refundTxHash: transfer.txHash, basis: basis.kind, trigger }
    ).catch(() => {});

    if (updated) await notifyHolder(updated, { amountMlcns: owed, txHash: transfer.txHash });

    logger.info('withdrawalRefund', 'failed cash-out refunded to the holder wallet', {
      withdrawalId: claimed.withdrawalId,
      amountMlcns: owed,
      txHash: transfer.txHash,
      from: transfer.from || treasuryAddress,
      basis: basis.kind,
      keySource: key.source,
    });
    return { action: 'refunded', txHash: transfer.txHash, amountMlcns: owed, withdrawalId: claimed.withdrawalId };
  } catch (err) {
    const reason = err.message || String(err);
    // A broadcast that was rejected before it entered the mempool moved nothing,
    // so it is safe to try again. Anything past that point is not knowable from
    // here, so the row keeps refundState 'pending' with the reason recorded and
    // the attempt counted: the next sweep re-reads it, and after MAX_ATTEMPTS it
    // stops signing and hands the decision to a human.
    await recordFailure(claimed, `refund broadcast failed: ${reason}`);
    return { action: 'retry_scheduled', reason, withdrawalId: claimed.withdrawalId };
  }
}

/**
 * Finish refunds whose transfer is already on chain.
 *
 * A process that died between the broadcast and the status write leaves a row
 * with refundTxHash set, still 'failed', and still owing the user their
 * 'refunded' record. The hash is proof the MLCNS moved, so this completes the
 * bookkeeping without signing anything.
 */
async function completeBroadcastRefunds({ limit = 20 } = {}) {
  const rows = await WithdrawalRequest.find({ refundState: 'broadcast', refundTxHash: { $nin: [null, ''] } })
    .sort({ refundInitiatedAt: 1 })
    .limit(Math.max(1, Math.min(Number(limit) || 20, 200)))
    .lean();

  const completed = [];
  for (const row of rows) {
    const withdrawal = await markCredited(row, {
      txHash: row.refundTxHash,
      amountMlcns: Number(row.refundAmountMlcns) || Number(row.amountMlcns) || 0,
      note: `Refund tx ${row.refundTxHash} was broadcast before the record was closed; completed on the next sweep.`,
    });
    if (!withdrawal) continue;
    appendAuditEvent(
      { id: 'system', role: 'system' },
      'withdrawal_refund_record_completed',
      `withdrawal:${withdrawal.withdrawalId}`,
      { refundTxHash: row.refundTxHash, amountMlcns: withdrawal.refundAmountMlcns }
    ).catch(() => {});
    await notifyHolder(withdrawal, {
      amountMlcns: withdrawal.refundAmountMlcns,
      txHash: row.refundTxHash,
    });
    completed.push(withdrawal.withdrawalId);
  }
  return completed;
}

/** Withdrawals that owe their holder an MLCNS refund and have not been paid back. */
async function getRefundBacklog({ limit = 50 } = {}) {
  const rows = await WithdrawalRequest.find({
    status: { $in: ['failed', 'pending_review'] },
    refundState: null,
    sellTxHash: { $nin: [null, ''] },
    amountMlcns: { $gt: 0 },
  }).sort({ createdAt: 1 }).limit(Math.max(1, Math.min(Number(limit) || 50, 500))).lean();

  const items = [];
  for (const row of rows) {
    const basis = await refundBasis(row);
    if (!basis) continue;
    const { owed } = refundOwedMlcns(row);
    if (!owed) continue;
    items.push({
      withdrawalId: row.withdrawalId,
      walletAddress: row.walletAddress,
      amountMlcns: owed,
      basis: basis.kind,
      sellTxHash: row.sellTxHash,
      status: row.status,
      createdAt: row.createdAt,
    });
  }

  const abandoned = await WithdrawalRequest.find({ refundState: 'abandoned' })
    .sort({ refundInitiatedAt: -1 }).limit(50).select('withdrawalId walletAddress amountMlcns refundAttempts refundLastError')
    .lean();

  return {
    owed: items.length,
    mlcnsOwed: items.reduce((n, i) => n + i.amountMlcns, 0),
    items,
    // Refunds the platform could not sign and stopped retrying: these need a
    // treasury top-up or a human decision, and are listed so they cannot be lost.
    blocked: abandoned.map((r) => ({
      withdrawalId: r.withdrawalId,
      amountMlcns: r.amountMlcns,
      attempts: r.refundAttempts,
      lastError: r.refundLastError,
    })),
  };
}

/**
 * The hourly sweep: finish recorded-but-unfinished refunds, then refund what is
 * owed. One row at a time, oldest first, and it stops signing as soon as a
 * transfer fails — if the treasury key or the chain is the problem, every
 * remaining refund is the same doomed broadcast, and 50 of them is an outage.
 */
async function sweepFailedWithdrawalRefunds({ actor = 'system', limit = 20 } = {}) {
  if (sweepInFlight) return { skipped: true, reason: 'a refund sweep is already running in this process' };
  if (!autoRefundEnabled()) return { skipped: true, reason: 'WITHDRAWAL_AUTO_REFUND_ENABLED=false' };
  sweepInFlight = true;

  try {
    const completed = await completeBroadcastRefunds({ limit }).catch((err) => {
      logger.warn('withdrawalRefund', 'broadcast-refund completion pass failed', { error: err.message });
      return [];
    });

    const backlog = await getRefundBacklog({ limit });
    const results = [];
    for (const item of backlog.items) {
      const row = await WithdrawalRequest.findOne({ withdrawalId: item.withdrawalId }).lean();
      if (!row) continue;
      // eslint-disable-next-line no-await-in-loop -- one refund signed at a time, see above
      const outcome = await refundFailedWithdrawal(row, { trigger: 'scheduled_sweep', actor });
      results.push({ withdrawalId: item.withdrawalId, ...outcome });
      if (outcome.action === 'retry_scheduled' || outcome.action === 'abandoned') break;
    }

    const refunded = results.filter((r) => r.action === 'refunded');
    if (refunded.length || completed.length) {
      logger.info('withdrawalRefund', 'refund sweep', {
        refunded: refunded.length,
        mlcnsReturned: refunded.reduce((n, r) => n + (r.amountMlcns || 0), 0),
        recordsCompleted: completed.length,
        stillOwed: backlog.owed - refunded.length,
      });
    }
    return {
      refunded: refunded.length,
      mlcnsReturned: refunded.reduce((n, r) => n + (r.amountMlcns || 0), 0),
      recordsCompleted: completed.length,
      results,
      // The rows themselves, not just a count: whoever ran the sweep has to name
      // them, because an unrefundable MLCNS is money a seller is still owed.
      blocked: backlog.blocked,
    };
  } finally {
    sweepInFlight = false;
  }
}

function _resetRefundSweepGuard() {
  sweepInFlight = false;
}

module.exports = {
  refundFailedWithdrawal,
  refundOwedMlcns,
  refundBasis,
  getRefundBacklog,
  completeBroadcastRefunds,
  sweepFailedWithdrawalRefunds,
  autoRefundEnabled,
  _resetRefundSweepGuard,
};
module.exports._internals = { MAX_ATTEMPTS, ESCALATED_GRACE_MS, deriveAddress, payoutStillPossible };
