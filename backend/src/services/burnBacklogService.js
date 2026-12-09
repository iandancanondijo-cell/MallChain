/* eslint-env node */
/* global require, module, process, console */
const MallcoinSale = require('../models/MallcoinSale');
const TreasuryLedger = require('../models/TreasuryLedger');
const { burnCoinsOnChain } = require('./burnTxBuilder');
const { resolveSigningMnemonic } = require('../utils/signingKeys');
const logger = require('../utils/logger');

// The burn backlog.
//
// When a cash-out's MsgBurnMallcoin fails, the holder has already been paid
// from the pool and the sale is recorded honestly: burnStatus 'failed',
// burnAmount set, burnTxHash absent, plus a treasury reconciliation row that
// says the burn share is still held and must not be counted as destroyed.
//
// That honesty had a hole: nothing ever acted on it. The reconciliation text
// itself instructs "Re-burn after the cause is fixed", but no code listed the
// affected sales and no code could re-run the step, so a burn that failed for
// a *deployment* reason — which is exactly what happened while the live node
// binary had no MsgBurnMallcoin at all, i.e. every single sale — became a
// permanent, growing gap that only a human reading Mongo would ever notice.
//
// This module closes the loop:
//   - `getBurnBacklog()` counts and lists what is owed a burn (read-only).
//   - `replayBurnBacklog()` burns it, ONE SALE AT A TIME, oldest first, and is
//     DRY-RUN BY DEFAULT. Executing requires apply:true from an authenticated
//     superadmin; nothing here runs from a cron. Destroying supply is a
//     deliberate operator act, not a background side effect of a restart.
//
// Safety properties that matter more than the convenience:
//   - Only sales with burnStatus 'failed', burnAmount > 0 and NO burnTxHash are
//     candidates, so an already-burned sale can never be burned twice.
//   - A sale is flipped to 'executed' only after the chain confirms the burn;
//     if the broadcast fails again it stays 'failed' with the fresh reason.
//   - A single in-process guard blocks concurrent replays (two admins, or one
//     admin twice) from signing the same sale in parallel.
//   - The key is resolved through utils/signingKeys, so a Vault-only
//     deployment can actually replay; the source is reported back.

const CANDIDATE_FILTER = { burnStatus: 'failed', burnAmount: { $gt: 0 }, $or: [{ burnTxHash: null }, { burnTxHash: '' }, { burnTxHash: { $exists: false } }] };

let replayInFlight = false;

async function getBurnBacklog({ limit = 50 } = {}) {
  const [summary] = await MallcoinSale.aggregate([
    { $match: CANDIDATE_FILTER },
    {
      $group: {
        _id: null,
        sales: { $sum: 1 },
        mlcnsOwed: { $sum: '$burnAmount' },
        oldest: { $min: '$createdAt' },
        newest: { $max: '$createdAt' },
      },
    },
    { $project: { _id: 0, sales: 1, mlcnsOwed: 1, oldest: 1, newest: 1 } },
  ]);

  const items = await MallcoinSale.find(CANDIDATE_FILTER)
    .sort({ createdAt: 1 })
    .limit(Math.max(1, Math.min(Number(limit) || 50, 500)))
    .select('sellerAddress amount burnAmount burnPercentage burnStatus burnError txHash createdAt')
    .lean();

  return {
    sales: summary?.sales || 0,
    mlcnsOwed: summary?.mlcnsOwed || 0,
    oldest: summary?.oldest || null,
    newest: summary?.newest || null,
    items: items.map((s) => ({
      saleId: String(s._id),
      sellerAddress: s.sellerAddress,
      sellTxHash: s.txHash || null,
      soldMlcns: s.amount,
      burnOwedMlcns: s.burnAmount,
      burnPercentage: s.burnPercentage,
      lastError: s.burnError || null,
      createdAt: s.createdAt,
    })),
  };
}

/**
 * @param {{apply?: boolean, limit?: number, actor?: string}} opts
 *   apply:false (the default) returns the plan and changes nothing.
 */
async function replayBurnBacklog({ apply = false, limit = 50, actor = 'unknown' } = {}) {
  const backlog = await getBurnBacklog({ limit });

  if (!apply) {
    return {
      dryRun: true,
      wouldReplay: backlog.sales,
      mlcnsOwed: backlog.mlcnsOwed,
      items: backlog.items.map((i) => ({ saleId: i.saleId, burnOwedMlcns: i.burnOwedMlcns, lastError: i.lastError })),
    };
  }

  if (replayInFlight) {
    const err = new Error('a burn replay is already running in this process');
    err.code = 'burn_replay_in_progress';
    throw err;
  }
  replayInFlight = true;

  try {
    const key = await resolveSigningMnemonic('operator', { forceFresh: true });
    if (!key.mnemonic) {
      const err = new Error(`no operator key to sign the burns: ${key.reason}`);
      err.code = 'operator_key_unavailable';
      throw err;
    }

    const results = [];
    for (const item of backlog.items) {
      // Re-read by id: the row may have changed since the plan was built, and
      // a burn must never be signed off a stale snapshot.
      const sale = await MallcoinSale.findOne({ _id: item.saleId, ...CANDIDATE_FILTER });
      if (!sale) {
        results.push({ saleId: item.saleId, status: 'skipped', reason: 'no longer a backlog item (already burned, or status changed)' });
        continue;
      }

      try {
        const burn = await burnCoinsOnChain({
          mnemonic: key.mnemonic,
          burnAmountMlcns: sale.burnAmount,
          memo: `Mallcoin sale burn replay ${sale._id}`,
        });

        sale.burnTxHash = burn.txHash;
        sale.burnStatus = 'executed';
        sale.burnError = undefined;
        if (Number.isFinite(burn.burnedTotal) && burn.burnedTotal !== null) sale.burnedTotalAfter = burn.burnedTotal;
        await sale.save();

        await TreasuryLedger.create({
          txHash: burn.txHash,
          activity: 'burn',
          amount: sale.burnAmount,
          direction: 'burn',
          relatedSaleId: String(sale._id),
          description:
            `Replayed burn for sale ${sale._id}: ${sale.burnAmount} MLCNS (${sale.burnPercentage}%) destroyed on-chain, ` +
            `signed by operator key from ${key.source}` +
            (sale.burnedTotalAfter !== null ? ` (module burned_total now ${sale.burnedTotalAfter})` : ''),
        });

        // The original failure left a reconciliation row saying "not destroyed".
        // Close it with an equal and opposite row rather than deleting history:
        // Σ reconciliation nets back to zero and the audit trail keeps both.
        await TreasuryLedger.create({
          txHash: burn.txHash,
          activity: 'reconciliation',
          amount: sale.burnAmount,
          direction: 'outflow',
          relatedSaleId: String(sale._id),
          description:
            `Burn backlog item for sale ${sale._id} settled by burn tx ${burn.txHash}; ` +
            `the earlier "BURN DID NOT EXECUTE" reconciliation row for this sale is closed.`,
        });

        results.push({ saleId: String(sale._id), status: 'executed', burnTxHash: burn.txHash, burnedMlcns: sale.burnAmount });
        logger.info('burnBacklog', `replayed burn for sale ${sale._id}: ${burn.txHash} (actor ${actor})`);
      } catch (e) {
        const reason = e.message || String(e);
        sale.burnError = `replay failed: ${reason}`;
        await sale.save().catch(() => {});
        results.push({ saleId: String(sale._id), status: 'failed', reason });
        logger.error('burnBacklog', { saleId: String(sale._id), error: reason });
        // If the chain rejected this message once, it will reject it for every
        // remaining sale — stop rather than sign 50 doomed transactions.
        break;
      }
    }

    const burned = results.filter((r) => r.status === 'executed');
    return {
      dryRun: false,
      signingKeySource: key.source,
      attempted: results.length,
      burned: burned.length,
      mlcnsBurned: burned.reduce((n, r) => n + (r.burnedMlcns || 0), 0),
      remaining: await MallcoinSale.countDocuments(CANDIDATE_FILTER),
      results,
    };
  } finally {
    replayInFlight = false;
  }
}

// exported for tests — clears the single-flight guard between cases
function _resetBurnReplayGuard() {
  replayInFlight = false;
}

module.exports = { getBurnBacklog, replayBurnBacklog, _resetBurnReplayGuard };
