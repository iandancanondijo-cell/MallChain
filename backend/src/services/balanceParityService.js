/* eslint-env node */
/* global require, module, process */
/**
 * Chain ↔ ledger parity: the answer to "is everything balanced, and did every
 * component get told about it?"
 *
 * Two independent checks, deliberately kept apart because they fail for
 * different reasons:
 *
 *  1. THE CHAIN'S OWN IDENTITY. x/mlcoin checks this itself in
 *     keeper/supply_balance.go and emits it from the EndBlocker. That check is
 *     re-implemented here from the raw store read rather than read from the
 *     event: if the two implementations agree, the number is verified; if they
 *     disagree, this report says so. Copying the chain's verdict would only
 *     ever confirm that the chain agrees with itself.
 *
 *       actual   = Circulating(now) - Circulating(baseline)
 *       expected = Σ minted - Σ burned - Σ sold
 *       unexplained = actual - expected        (allowance: Σ settlements, one
 *                                               truncated base unit each)
 *
 *  2. CHAIN ↔ MONGO PARITY. Each on-chain position is compared with the
 *     backend's own durable record of the same activity. This is where the
 *     asymmetry of the production flows becomes visible instead of being
 *     assumed away: a fiat M-Pesa purchase is settled by transferring MLCNS out
 *     of a treasury wallet (services/faucetService.js's creditMlcns →
 *     MsgTransferMallcoin), NOT by MsgBuyMallcoin, so it lands in the chain's
 *     `transfer` bucket and contributes nothing to `buy`. That is not a defect
 *     — a purchase genuinely mints nothing — but it does mean a naive
 *     "chain buy volume == Mongo buy volume" check would report a false
 *     imbalance on every purchase. Each comparison below therefore states
 *     whether it is DIRECT (same event, both sides, expected to agree) or
 *     ADVISORY (both sides measure different things, and the report shows the
 *     relationship rather than a pass/fail).
 *
 * A `verdict` of 'unverified' is a first-class outcome, not a failure: it is
 * what a chain that predates the position ledger reports, and what this
 * backend reports while the ledger binary is not yet deployed
 * (docs/emissions-and-flow-sync-2026-11-28.md). Reporting 'balanced' in that
 * state would be the exact dishonesty this file exists to prevent.
 */
const MallcoinPurchase = require('../models/MallcoinPurchase');
const WithdrawalRequest = require('../models/WithdrawalRequest');
const MallcoinSale = require('../models/MallcoinSale');
const LiquidityPoolActivity = require('../models/LiquidityPoolActivity');
const ChainBalanceParity = require('../models/ChainBalanceParity');
const { getPoolReserveState } = require('./poolReserveService');
const chainPosition = require('./chainPositionService');
const logger = require('../utils/logger');

const MLCNS_BASE_UNITS = chainPosition.MLCNS_BASE_UNITS;
const KES_CENTS_PER_KES = chainPosition.KES_CENTS_PER_KES;

// Imbalance tolerance, in basis points of the reference figure, for a DIRECT
// comparison. 25 bps (0.25%) absorbs the display-unit rounding every Mongo
// document carries (a purchase records MLCNS to 6 decimals as a JS float, the
// chain holds exact base units) without letting a real leak through: on a
// 100,000 MLCNS position that is 250 MLCNS.
const DIRECT_TOLERANCE_BPS = Number(process.env.PARITY_TOLERANCE_BPS || 25);

function bps(value, reference) {
  if (!Number.isFinite(value) || !Number.isFinite(reference) || reference <= 0) return 0;
  return Math.round((Math.abs(value) / reference) * 10000);
}

function diff(chainValue, ledgerValue) {
  const chain = Number(chainValue) || 0;
  const ledger = Number(ledgerValue) || 0;
  return { chain, ledger, delta: Number((chain - ledger).toFixed(6)) };
}

// --- the Mongo half --------------------------------------------------------

async function readLedgerFigures() {
  const [
    [purchases],
    [mlpts],
    [settled],
    [queued],
    [sales],
    [burnExecuted],
    [burnOutstanding],
    [convertRows],
    [transferRows],
    [rewardRows],
  ] = await Promise.all([
    MallcoinPurchase.aggregate([
      { $match: { status: 'credited' } },
      { $group: { _id: null, mlcns: { $sum: '$amount' }, kes: { $sum: '$fiatAmount' }, count: { $sum: 1 } } },
    ]),
    // Mallpoints bought with real fiat: journal rows are the only durable
    // record (see poolReserveService's header comment for why).
    LiquidityPoolActivity.aggregate([
      { $match: { flow: 'mallpoints_purchase', status: 'success' } },
      { $group: { _id: null, kes: { $sum: '$fiatAmount' }, count: { $sum: 1 } } },
    ]),
    WithdrawalRequest.aggregate([
      { $match: { status: 'completed' } },
      { $group: { _id: null, mlcns: { $sum: '$amountMlcns' }, kes: { $sum: '$amountKes' }, count: { $sum: 1 } } },
    ]),
    // Held/queued payouts: promised money, and the pool must be measured
    // against it, but nothing has left the till yet.
    WithdrawalRequest.aggregate([
      { $match: { status: { $in: ['payout_initiated', 'queued_liquidity'] } } },
      { $group: { _id: null, kes: { $sum: '$amountKes' }, count: { $sum: 1 } } },
    ]),
    MallcoinSale.aggregate([
      { $match: { status: 'completed' } },
      { $group: { _id: null, mlcns: { $sum: '$amount' }, count: { $sum: 1 } } },
    ]),
    // The burn the backend ASKED the chain to destroy, split by whether it
    // actually landed. burnStatus exists precisely so this distinction is
    // queryable rather than inferred from a missing tx hash
    // (models/MallcoinSale.js).
    MallcoinSale.aggregate([
      { $match: { burnStatus: 'executed' } },
      { $group: { _id: null, mlcns: { $sum: '$burnAmount' }, count: { $sum: 1 } } },
    ]),
    MallcoinSale.aggregate([
      { $match: { burnStatus: { $in: ['failed', 'pending'] }, burnAmount: { $gt: 0 } } },
      { $group: { _id: null, mlcns: { $sum: '$burnAmount' }, count: { $sum: 1 } } },
    ]),
    LiquidityPoolActivity.aggregate([
      { $match: { flow: 'mallpoints_convert', status: 'success' } },
      { $group: { _id: null, mlcns: { $sum: '$amountMlcns' }, count: { $sum: 1 } } },
    ]),
    LiquidityPoolActivity.aggregate([
      { $match: { flow: 'transfer', status: 'success' } },
      { $group: { _id: null, mlcns: { $sum: '$amountMlcns' }, count: { $sum: 1 } } },
    ]),
    LiquidityPoolActivity.aggregate([
      { $match: { flow: 'reward', status: 'success' } },
      { $group: { _id: null, mlcns: { $sum: '$amountMlcns' }, count: { $sum: 1 } } },
    ]),
  ]);

  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

  return {
    creditedPurchases: { mlcns: num(purchases?.mlcns), kes: num(purchases?.kes), count: num(purchases?.count) },
    mallpointsPurchases: { kes: num(mlpts?.kes), count: num(mlpts?.count) },
    settledWithdrawals: { mlcns: num(settled?.mlcns), kes: num(settled?.kes), count: num(settled?.count) },
    pendingPayouts: { kes: num(queued?.kes), count: num(queued?.count) },
    completedSales: { mlcns: num(sales?.mlcns), count: num(sales?.count) },
    burnExecuted: { mlcns: num(burnExecuted?.mlcns), count: num(burnExecuted?.count) },
    burnOutstanding: { mlcns: num(burnOutstanding?.mlcns), count: num(burnOutstanding?.count) },
    mallpointsConversions: { mlcns: num(convertRows?.mlcns), count: num(convertRows?.count) },
    p2pTransfers: { mlcns: num(transferRows?.mlcns), count: num(transferRows?.count) },
    rewardGrants: { mlcns: num(rewardRows?.mlcns), count: num(rewardRows?.count) },
  };
}

// --- check 1: the chain's own identity, recomputed --------------------------

/**
 * Independent re-implementation of keeper/supply_balance.go's CheckSupplyBalance
 * from the raw store read. Same identity, same rounding allowance, same
 * findings-in-preference-to-flags shape.
 */
function verifyChainIdentity({ positions, supplyBaseline, emission }) {
  const findings = [];
  const byCategory = positions?.positions || {};
  const totals = positions?.totals?.lifetime || {};

  const mintedBase = totals.mintedBase ?? 0;
  const burnedBase = totals.burnedBase ?? 0;
  const soldBase = byCategory.sell?.lifetime?.mlcnBase ?? 0;
  const settlements = totals.count ?? 0;

  const report = {
    mintedBase,
    burnedBase,
    soldBase,
    settlements,
    expectedDeltaBase: mintedBase - burnedBase - soldBase,
    kesInCents: totals.kesInCents ?? 0,
    kesOutCents: totals.kesOutCents ?? 0,
    feesAccruedBase: totals.feesBase ?? 0,
    feesPaidBase: totals.feesPaidBase ?? 0,
    bankMintedBase: totals.bankMintedBase ?? 0,
  };
  report.fiatNetCents = report.kesInCents - report.kesOutCents;

  const circulatingBase = emission?.circulatingBase ?? null;
  report.circulatingBase = circulatingBase;
  report.totalSupplyBase = emission?.totalSupplyBase ?? null;

  if (!supplyBaseline?.captured) {
    report.verdict = 'unverified';
    findings.push('no supply baseline captured on this chain yet: the balance check becomes meaningful from the first recorded activity');
  } else if (circulatingBase === null) {
    report.verdict = 'unverified';
    findings.push('EmissionState is unreadable, so circulating supply cannot be compared with the activity ledger');
  } else {
    report.baselineCirculatingBase = supplyBaseline.circulatingBase;
    report.actualDeltaBase = circulatingBase - supplyBaseline.circulatingBase;
    report.unexplainedBase = report.actualDeltaBase - report.expectedDeltaBase;
    // The rounding allowance is the same argument the keeper makes: every
    // recorded settlement can truncate at most one base unit.
    report.allowanceBase = settlements;
    const beyondAllowance = Math.abs(report.unexplainedBase) > settlements;
    report.unexplainedBps = beyondAllowance ? bps(report.unexplainedBase, circulatingBase) : 0;
    if (beyondAllowance) {
      report.verdict = 'imbalanced';
      findings.push(`${report.unexplainedBase} base units (${Math.abs(report.unexplainedBase) / MLCNS_BASE_UNITS} MLCNS) of supply moved with no recorded activity, beyond a ${settlements}-unit rounding allowance`);
    } else {
      report.verdict = 'balanced';
    }
  }

  if (report.fiatNetCents < 0) {
    report.verdict = 'imbalanced';
    findings.push(`the chain has recorded ${-report.fiatNetCents / KES_CENTS_PER_KES} KES more fiat out than in`);
  }
  if (report.circulatingBase !== null && report.totalSupplyBase !== null && report.circulatingBase > report.totalSupplyBase) {
    report.verdict = 'imbalanced';
    findings.push(`circulating ${report.circulatingBase / MLCNS_BASE_UNITS} exceeds total supply ${report.totalSupplyBase / MLCNS_BASE_UNITS}`);
  }
  if (soldBase > 0) {
    findings.push(`${soldBase / MLCNS_BASE_UNITS} MLCNS left circulation through sells with no burn record (MsgSellMallcoin design) — measured here so it never reads as mystery drift`);
  }

  report.findings = findings;
  return report;
}

// --- check 2: chain ↔ Mongo comparison -------------------------------------

function comparison({ label, chainValue, ledgerValue, kind, note }) {
  const delta = Number((chainValue - ledgerValue).toFixed(6));
  const reference = Math.max(Math.abs(chainValue), Math.abs(ledgerValue));
  const divergenceBps = bps(delta, reference);
  let status;
  if (kind === 'advisory') status = 'advisory';
  else if (reference === 0 && delta === 0) status = 'match';
  else status = divergenceBps <= DIRECT_TOLERANCE_BPS ? 'match' : 'gap';
  return { label, kind, chain: chainValue, ledger: ledgerValue, delta, divergenceBps, note, status };
}

function compareChainWithLedger(state, ledger) {
  const p = state.positions.positions || {};
  const total = state.positions.totals?.lifetime || {};
  const recorded = (category) => Boolean(p[category]?.recorded);

  const mintedMlcns = (total.mintedBase ?? 0) / MLCNS_BASE_UNITS;
  // The `burn` BUCKET is only what MsgBurnMallcoin destroyed. The lifetime
  // total also carries the auto-burn inside every mint (mint.go records it on
  // the minting category), so the two are reported apart rather than compared
  // as one number.
  const cashOutBurnMlcns = (p.burn?.lifetime?.burnedBase ?? 0) / MLCNS_BASE_UNITS;
  const autoBurnMlcns = Math.max(0, (total.burnedBase ?? 0) / MLCNS_BASE_UNITS - cashOutBurnMlcns);
  const soldMlcns = (p.sell?.lifetime?.mlcnBase ?? 0) / MLCNS_BASE_UNITS;
  const transferMlcns = (p.transfer?.lifetime?.mlcnBase ?? 0) / MLCNS_BASE_UNITS;
  const convertMlcns = (p.convert?.lifetime?.mlcnBase ?? 0) / MLCNS_BASE_UNITS;
  const rewardMlcns = (p.reward?.lifetime?.mlcnBase ?? 0) / MLCNS_BASE_UNITS;
  const buyMlcns = (p.buy?.lifetime?.mlcnBase ?? 0) / MLCNS_BASE_UNITS;
  const buyKes = (p.buy?.lifetime?.kesInCents ?? 0) / KES_CENTS_PER_KES;
  const sellKes = (p.sell?.lifetime?.kesOutCents ?? 0) / KES_CENTS_PER_KES;

  const comparisons = [
    comparison({
      label: 'Cash-out burns: chain `burn` bucket vs sales whose burn executed',
      chainValue: cashOutBurnMlcns,
      ledgerValue: ledger.burnExecuted.mlcns,
      kind: 'direct',
      note: 'MsgBurnMallcoin is the only producer of either figure, so they should agree',
    }),
    comparison({
      label: 'Sell volume: chain `sell` vs completed MallcoinSale documents',
      chainValue: soldMlcns,
      ledgerValue: ledger.completedSales.mlcns,
      kind: 'direct',
      note: 'MsgSellMallcoin is the only producer of both figures',
    }),
    comparison({
      label: 'Conversion volume: chain `convert` vs Mallpoints conversion rows',
      chainValue: convertMlcns,
      ledgerValue: ledger.mallpointsConversions.mlcns,
      kind: 'direct',
      note: 'the on-chain conversion handler and the backend journal both record exactly this event',
    }),
    comparison({
      label: 'Sell KES: chain `sell` outflow vs settled cash-out valuation',
      chainValue: sellKes,
      ledgerValue: ledger.settledWithdrawals.kes,
      kind: 'advisory',
      // The chain credits KES to the seller's on-chain KesBalance at sell time;
      // the withdrawal records the M-Pesa payout, which happens later and can
      // be rejected. A chain figure above the paid figure is normal backlog,
      // not a leak.
      note: 'the chain credits an on-chain KES balance at sell time; the ledger records the fiat payout that follows',
    }),
    comparison({
      label: 'MLCNS issued: chain mints vs conversions + reward mints',
      chainValue: mintedMlcns,
      ledgerValue: Number((ledger.mallpointsConversions.mlcns + ledger.rewardGrants.mlcns).toFixed(6)),
      kind: 'advisory',
      // Authority mints and the buy path's internal mint also appear on the
      // chain side, which the backend journal does not itemise.
      note: 'chain mints also include authority mints',
    }),
    comparison({
      label: 'Reward mints: chain `reward` vs journaled reward credits',
      chainValue: rewardMlcns,
      ledgerValue: ledger.rewardGrants.mlcns,
      kind: 'advisory',
      note: 'only MLCNS reward payouts reach the chain; MLPTS accruals never do',
    }),
    comparison({
      label: 'Fiat into the pool: chain `buy` KES vs Mallcoin + Mallpoints purchases',
      chainValue: buyKes,
      ledgerValue: Number((ledger.creditedPurchases.kes + ledger.mallpointsPurchases.kes).toFixed(2)),
      kind: 'advisory',
      // THE structural asymmetry, stated instead of hidden: a real M-Pesa
      // purchase is settled by transferring MLCNS out of a treasury wallet, so
      // it never reaches the chain's buy bucket at all. A zero here against
      // non-zero Mongo fiat is expected on the current flows, and is exactly
      // why the pool is measured from the Mongo ledger.
      note: 'fiat buys are settled by MsgTransferMallcoin from a treasury wallet, so they do not appear in the chain buy bucket',
    }),
    comparison({
      label: 'Buy volume: chain `buy` mint vs credited purchases',
      chainValue: buyMlcns,
      ledgerValue: ledger.creditedPurchases.mlcns,
      kind: 'advisory',
      note: 'same attribution asymmetry as the buy KES row',
    }),
    comparison({
      label: 'Transfer volume: chain `transfer` vs P2P sends + purchase credits',
      chainValue: transferMlcns,
      ledgerValue: Number((ledger.p2pTransfers.mlcns + ledger.creditedPurchases.mlcns).toFixed(6)),
      kind: 'advisory',
      // Every purchase credit IS a transfer, so the chain bucket is the
      // superset. If the ledger side ever exceeds it, MLCNS is moving through a
      // path the chain does not record.
      note: 'the chain bucket is the superset: purchase credits land here alongside peer sends',
    }),
    comparison({
      label: 'Settlement count: chain lifetime count vs journaled money movements',
      chainValue: total.count ?? 0,
      ledgerValue: ledger.creditedPurchases.count + ledger.settledWithdrawals.count
        + ledger.completedSales.count + ledger.mallpointsPurchases.count + ledger.p2pTransfers.count,
      kind: 'advisory',
      note: 'the chain counts one settlement per mint and per leg; the journal counts rows',
    }),
  ];

  const gaps = comparisons.filter((c) => c.status === 'gap');
  const missingBuckets = ['buy', 'sell', 'convert', 'burn', 'transfer'].filter((category) => !recorded(category));

  return {
    comparisons,
    gaps,
    missingBuckets,
    decomposition: {
      // Stated as figures, not buried in the comparisons, because "who burned
      // what" is the question a reader of the burn panel actually has.
      cashOutBurnMlcns,
      autoBurnFromMintsMlcns: autoBurnMlcns,
      totalBurnedMlcns: (total.burnedBase ?? 0) / MLCNS_BASE_UNITS,
    },
  };
}

// --- the report ------------------------------------------------------------

function overallVerdict({ identity, ledgerGaps, chainAvailable }) {
  if (!chainAvailable) return 'unverified';
  if (identity.verdict === 'unverified') return 'unverified';
  if (identity.verdict === 'imbalanced') return 'imbalanced';
  if (ledgerGaps.length) return 'needs_attention';
  return 'balanced';
}

/**
 * Run one parity pass.
 *
 * `persist: false` is for a screen that only wants to read; the hourly job and
 * the admin refresh button persist, so history accumulates without a poll
 * writing a document every few seconds. `triggeredBy` is stored with the
 * snapshot so a reader can tell a scheduled all-clear from a check an operator
 * ran because they were worried.
 */
async function runParityCheck({ persist = true, forceChainRefresh = false, triggeredBy = 'cron' } = {}) {
  const startedAt = Date.now();
  let state = null;
  try {
    state = await chainPosition.getChainState({ force: forceChainRefresh });
  } catch (err) {
    state = err.state || null;
  }

  const ledger = await readLedgerFigures().catch((err) => {
    logger.error('balanceParity', 'Mongo ledger figures unreadable', err);
    return null;
  });

  let pool = null;
  try {
    pool = await getPoolReserveState();
  } catch (err) {
    logger.warn('balanceParity', 'pool reserve state unreadable', { error: err.message || err });
  }

  const chainAvailable = Boolean(state?.available);
  const identity = chainAvailable
    ? verifyChainIdentity(state)
    : { verdict: 'unverified', findings: [`chain state unreadable: ${state?.unavailableReason || 'unknown'}`] };

  const chainSide = chainAvailable
    ? {
        ledgerPopulated: Boolean(state.positions.populated),
        height: state.height,
        circulating: state.emission.circulating,
        totalSupply: state.emission.totalSupply,
        emittedTotal: state.emission.emittedTotal,
        burnedTotal: state.emission.burnedTotal,
        monthlyCap: state.emission.monthlyCap,
        dailyLimit: state.emission.dailyLimit,
        currentMonth: state.emission.currentMonth,
        currentDay: state.emission.currentDay,
        burnRateBps: state.emission.burnRateBps,
        baseline: state.supplyBaseline,
        conversionWindow: state.conversionWindow,
        byActivity: Object.fromEntries(
          Object.entries(state.positions.positions || {}).map(([category, position]) => [
            category,
            {
              recorded: Boolean(position.recorded),
              lifetime: position.lifetime,
              month: position.month,
              day: position.day,
              monthIndex: position.monthIndex,
              dayIndex: position.dayIndex,
              windowResets: position.windowResets,
            },
          ])
        ),
        unknownCategories: state.positions.unknown || [],
      }
    : { available: false, reason: state?.unavailableReason || 'chain_state_unreadable' };

  const parity = chainAvailable && ledger
    ? compareChainWithLedger(state, ledger)
    : { comparisons: [], gaps: [], missingBuckets: [], decomposition: null };

  const findings = [...(identity.findings || [])];
  if (!ledger) findings.push('the backend ledger aggregates could not be read, so chain↔ledger parity was not attempted');
  if (!chainAvailable) findings.push('the on-chain position ledger could not be read, so nothing here is verified against the chain');
  else if (!state.positions.populated) {
    findings.push(
      'the position ledger is present but empty: no activity has been recorded on this chain since the ledger was deployed, so every per-activity figure is legitimately zero'
    );
    if (ledger && (ledger.creditedPurchases.count > 0 || ledger.completedSales.count > 0)) {
      findings.push(
        `…yet the backend ledger already holds ${ledger.creditedPurchases.count} credited purchases and ${ledger.completedSales.count} completed sales: this chain is running a binary from before the position ledger`
      );
    }
  }
  for (const gap of parity.gaps) {
    findings.push(`${gap.label}: chain ${gap.chain} vs ledger ${gap.ledger} (delta ${gap.delta}, ${gap.divergenceBps} bps) — ${gap.note}`);
  }
  if (ledger && ledger.burnOutstanding.count > 0) {
    // Not an on-chain imbalance — the coins were never asked to be destroyed —
    // but it is one side of the ledger ahead of the other, and the reason the
    // burn backlog exists (services/burnBacklogService.js).
    findings.push(
      `${ledger.burnOutstanding.count} sale(s) computed a burn of ${ledger.burnOutstanding.mlcns} MLCNS that has not landed on-chain; the chain cannot show a destruction the backend never broadcast`
    );
  }

  const report = {
    verdict: overallVerdict({ identity, ledgerGaps: parity.gaps, chainAvailable }),
    toleranceBps: DIRECT_TOLERANCE_BPS,
    identity,
    chain: chainSide,
    ledger,
    pool: pool
      ? {
          inflowKes: pool.inflowKes,
          outflowKes: pool.outflowKes,
          committedKes: pool.committedKes,
          availableKes: pool.availableKes,
          drawableKes: pool.drawableKes,
          reserveFloorPct: pool.reserveFloorPct,
          percent: pool.percent,
        }
      : null,
    comparisons: parity.comparisons,
    decomposition: parity.decomposition,
    findings,
    triggeredBy,
    computedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
  };

  if (persist) {
    try {
      await ChainBalanceParity.replaceLatest(report);
    } catch (err) {
      // A snapshot that cannot be stored must not invalidate the answer it
      // would have held: report it, and let the caller see the fresh numbers.
      logger.error('balanceParity', 'parity snapshot could not be persisted', err);
      report.snapshotPersisted = false;
      report.snapshotError = err.message || String(err);
    }
  }

  return report;
}

async function getLatestParity() {
  try {
    const stored = await ChainBalanceParity.findLatest();
    if (stored) return { ...stored, fresh: false };
  } catch (err) {
    logger.warn('balanceParity', 'stored parity unreadable', { error: err.message || err });
  }
  return null;
}

module.exports = {
  DIRECT_TOLERANCE_BPS,
  runParityCheck,
  getLatestParity,
  // Exported for tests: the pure halves, so the math can be asserted against a
  // hand-written store fixture without a database or a node.
  _verifyChainIdentity: verifyChainIdentity,
  _compareChainWithLedger: compareChainWithLedger,
  _readLedgerFigures: readLedgerFigures,
};
