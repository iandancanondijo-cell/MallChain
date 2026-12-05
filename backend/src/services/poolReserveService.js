/* eslint-env node */
/* global require, module, process */
const logger = require('../utils/logger');

const MallcoinPurchase = require('../models/MallcoinPurchase');
const WithdrawalRequest = require('../models/WithdrawalRequest');
const LiquidityPoolActivity = require('../models/LiquidityPoolActivity');
const BadgePurchase = require('../models/BadgePurchase');

/**
 * The liquidity pool as a NET MARGIN LEDGER.
 *
 * Until now the pool was only ever credited: `reserve1` was the sum of every
 * credited MLCNS buy (`liquidityController.fetchLedgerPoolReserves`), and the
 * KES that left the system through cash-out payouts was never subtracted. So a
 * pool that had taken in 100,000 KES and paid out 99,000 KES still reported
 * 100,000 KES of reserve, and every gate built on it (`sellGateService`,
 * `withdrawalLiquidityQueueService`) was free to draw the real till down to
 * zero — an absolute comparison against a number that never went down.
 *
 * This service is the single source of truth for what the pool actually holds,
 * computed from authoritative money documents rather than from the activity
 * journal:
 *
 *   inflow   = credited MLCNS buys + Mallpoints (MLPTS) buys
 *   outflow  = withdrawals whose payout actually settled ('completed')
 *   committed = withdrawals whose payout is in flight ('payout_initiated')
 *   available = inflow - outflow
 *   floor     = inflow x POOL_MIN_RESERVE_PCT%   (the pool can never be
 *              drawn below this — it is a percentage of the pool's own
 *              capital base, so it shrinks and grows with the pool)
 *   drawable  = max(0, available - committed - floor)
 *
 * Why each source is what it is:
 *
 * - MLCNS buys come from `MallcoinPurchase` (status 'credited'), the durable
 *   purchase ledger. NOT from the activity journal's 'buy' rows: one purchase
 *   writes several of those (`credit_processing_started`, `credit_settled`,
 *   `liquidity_added`, `liquidity_add_reconciled`), so summing journal rows
 *   multi-counts the same money.
 * - MLPTS buys have no durable purchase document — a Mallpoints purchase lives
 *   in Redis with a 10-minute TTL — so the `mallpoints_purchase` journal rows
 *   are the only persistent record of that fiat. They are written once per
 *   settled credit with `status: 'success'`, which is why they are safe to sum
 *   here while 'buy' rows are not.
 * - Badge buys are deliberately EXCLUDED from the pool. A badge purchase is a
 *   one-off membership fee, not liquidity that can back a cash-out, and the
 *   product owner asked for it kept out of the pool math. Because the pool
 *   reads `MallcoinPurchase`/`mallpoints_purchase` and never `BadgePurchase`,
 *   the exclusion is structural, not a filter that could be forgotten later.
 *   Badge fiat is still counted in full in `getAllTimeReceipts()` — the
 *   economics view shows every KES Mallchain has ever received.
 *
 * Everything a consumer needs is available both as an absolute and as a
 * percentage of the pool's capital base, because every calculation *against*
 * the pool is now expressed as a percentage (see `evaluatePoolDraw`).
 */

const SELL_POOL_ID = 2;

// The share of cumulative inflow that must remain in the pool no matter what
// is being settled. 20% by default: the pool may be drawn down to one fifth
// of everything it has ever taken in, never below it, and never to empty.
const POOL_MIN_RESERVE_PCT = resolveFloorPct(process.env.POOL_MIN_RESERVE_PCT, 20);

// The deeper floor the 72-hour payment SLA break-glass is allowed to reach
// (services/withdrawalSlaService.js). Deliberately below POOL_MIN_RESERVE_PCT
// and still above zero: a payment that has waited three days gets priority
// over the comfort margin, but it still cannot empty the pool.
const POOL_SLA_MIN_RESERVE_PCT = resolveFloorPct(process.env.POOL_SLA_MIN_RESERVE_PCT, 5);

// A reserve floor of 0% would mean "the pool may be drawn empty", which the
// product rule forbids outright, so no configuration or per-request override
// is allowed to reach it. Clamped up rather than rejected, because a caller
// that passes an out-of-range floor is asking for a bigger exception than the
// system grants, not for the draw to fail.
const MIN_FLOOR_PCT = 1;

const CACHE_TTL_MS = Number(process.env.POOL_RESERVE_CACHE_TTL_MS || 3000);

function resolveFloorPct(raw, fallback) {
  const n = Number(raw);
  if (raw === undefined || raw === '' || !Number.isFinite(n)) return fallback;
  return Math.min(100, Math.max(MIN_FLOOR_PCT, n));
}

function kes(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function pct(part, whole) {
  if (!Number.isFinite(part) || !Number.isFinite(whole) || whole <= 0) return 0;
  return round2((part / whole) * 100);
}

function round2(n) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

// --- ledger reads -----------------------------------------------------------

// Every MLCNS buy that reached 'credited': its real M-Pesa fiat is in the till
// and its MLCNS pair is outstanding.
async function readMlcnsBuyInflow() {
  const [agg] = await MallcoinPurchase.aggregate([
    { $match: { status: 'credited' } },
    { $group: { _id: null, kes: { $sum: '$fiatAmount' }, mlcns: { $sum: '$amount' }, count: { $sum: 1 } } },
  ]);
  return {
    kes: kes(agg?.kes),
    mlcns: kes(agg?.mlcns),
    count: kes(agg?.count),
  };
}

// Mallpoints bought with real fiat. Journal rows because the purchase itself
// is a Redis record with a 10-minute TTL (see the header comment).
async function readMallpointsBuyInflow() {
  const [agg] = await LiquidityPoolActivity.aggregate([
    { $match: { flow: 'mallpoints_purchase', status: 'success' } },
    { $group: { _id: null, kes: { $sum: '$fiatAmount' }, count: { $sum: 1 } } },
  ]);
  return { kes: kes(agg?.kes), count: kes(agg?.count) };
}

// KES that has actually left the system.
async function readSettledOutflow() {
  const [agg] = await WithdrawalRequest.aggregate([
    { $match: { status: 'completed' } },
    { $group: { _id: null, kes: { $sum: '$amountKes' }, mlcns: { $sum: '$amountMlcns' }, count: { $sum: 1 } } },
  ]);
  return {
    kes: kes(agg?.kes),
    mlcns: kes(agg?.mlcns),
    count: kes(agg?.count),
  };
}

// KES promised to a payout that Safaricom has accepted but not confirmed yet.
// Spent for practical purposes, so it must not be promised twice.
async function readCommittedOutflow() {
  const [agg] = await WithdrawalRequest.aggregate([
    { $match: { status: 'payout_initiated' } },
    { $group: { _id: null, kes: { $sum: '$amountKes' }, mlcns: { $sum: '$amountMlcns' }, count: { $sum: 1 } } },
  ]);
  return {
    kes: kes(agg?.kes),
    mlcns: kes(agg?.mlcns),
    count: kes(agg?.count),
  };
}

// --- the derived view -------------------------------------------------------

function derivePoolState(ledger) {
  const inflowKes = round2(ledger.mlcnsInflowKes + ledger.mallpointsInflowKes);
  const outflowKes = round2(ledger.settledOutflowKes);
  const committedKes = round2(ledger.committedOutflowKes);

  // What the till holds right now, before honoring the floor.
  const availableKes = round2(Math.max(0, inflowKes - outflowKes));
  // What is not already promised to an in-flight payout.
  const uncommittedKes = round2(Math.max(0, availableKes - committedKes));

  const reserveFloorPct = POOL_MIN_RESERVE_PCT;
  // A percentage of the pool's own capital base — never a fixed figure that a
  // small pool could never satisfy and a large one would barely notice.
  const reserveFloorKes = round2((inflowKes * reserveFloorPct) / 100);
  const drawableKes = round2(Math.max(0, uncommittedKes - reserveFloorKes));

  const slaFloorKes = round2((inflowKes * POOL_SLA_MIN_RESERVE_PCT) / 100);
  const slaDrawableKes = round2(Math.max(0, uncommittedKes - slaFloorKes));

  return {
    poolId: SELL_POOL_ID,
    name: 'MLCN/KES',
    reserveSource: 'net-margin-ledger',

    // --- inflow (gross, cumulative) ---
    inflowKes,
    inflowMlcns: round2(ledger.mlcnsInflowMlcns),
    mallcoinInflowKes: round2(ledger.mlcnsInflowKes),
    mallcoinInflowCount: ledger.mlcnsInflowCount,
    mallpointsInflowKes: round2(ledger.mallpointsInflowKes),
    mallpointsInflowCount: ledger.mallpointsInflowCount,
    // Explicit, because a badge is money Mallchain has received but is not
    // pool liquidity. Reported so the omission is visible rather than silent.
    badgeReceiptsExcludedFromPool: true,

    // --- outflow ---
    outflowKes,
    outflowCount: ledger.settledOutflowCount,
    outflowMlcns: round2(ledger.settledOutflowMlcns),
    committedKes,
    committedCount: ledger.committedOutflowCount,

    // --- what is actually there to draw ---
    availableKes,
    uncommittedKes,
    reserveFloorPct,
    reserveFloorKes,
    drawableKes,
    slaReserveFloorPct: POOL_SLA_MIN_RESERVE_PCT,
    slaReserveFloorKes: slaFloorKes,
    slaDrawableKes,

    // --- every relationship to the pool expressed as a percentage of its
    //     cumulative capital base (inflowKes). With no inflow yet every
    //     percentage is 0 and nothing is drawable. ---
    percent: {
      ofInflowPaidOut: pct(outflowKes, inflowKes),
      ofInflowCommitted: pct(committedKes, inflowKes),
      ofInflowAvailable: pct(availableKes, inflowKes),
      ofInflowFloorReserved: pct(reserveFloorKes, inflowKes),
      ofInflowDrawable: pct(drawableKes, inflowKes),
      // How much of the pool has been consumed, promised included. The number
      // a reader wants before asking "can we still pay someone".
      utilization: pct(outflowKes + committedKes, inflowKes),
      // Share of what is present right now that is safe to draw.
      ofAvailableDrawable: pct(drawableKes, availableKes),
    },
    computedAt: new Date().toISOString(),
  };
}

// Single-flight: concurrent readers share one computation rather than each
// firing five aggregations, which matters on the /sell hot path.
let cache = null; // { state, fetchedAt }
let inflight = null;
const invalidationListeners = [];

async function compute() {
  const [mlcnsBuys, mlptsBuys, settled, committed] = await Promise.all([
    readMlcnsBuyInflow(),
    readMallpointsBuyInflow(),
    readSettledOutflow(),
    readCommittedOutflow(),
  ]);

  return derivePoolState({
    mlcnsInflowKes: mlcnsBuys.kes,
    mlcnsInflowMlcns: mlcnsBuys.mlcns,
    mlcnsInflowCount: mlcnsBuys.count,
    mallpointsInflowKes: mlptsBuys.kes,
    mallpointsInflowCount: mlptsBuys.count,
    settledOutflowKes: settled.kes,
    settledOutflowMlcns: settled.mlcns,
    settledOutflowCount: settled.count,
    committedOutflowKes: committed.kes,
    committedOutflowCount: committed.count,
  });
}

/**
 * The pool's current net-margin state. Cached for POOL_RESERVE_CACHE_TTL_MS so
 * a burst of checks reads one consistent snapshot, and invalidated by every
 * flow that moves money in or out (buy credit, Mallpoints credit, payout
 * settlement/callback, queue release) — `invalidatePoolReserveCache()` — so an
 * inflow is reflected immediately rather than up to a TTL later.
 *
 * Throws when the ledger cannot be read. Every caller that spends money with
 * the answer is expected to fail CLOSED on that throw; the read is deliberately
 * not wrapped into a zero, because "0 KES drawable" and "we could not tell"
 * produce the same action but very different messages.
 */
async function getPoolReserveState({ force = false } = {}) {
  const now = Date.now();
  if (!force && cache && now - cache.fetchedAt < CACHE_TTL_MS) return cache.state;

  if (!inflight) {
    inflight = compute()
      .then((state) => {
        cache = { state, fetchedAt: Date.now() };
        return state;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

function invalidatePoolReserveCache() {
  cache = null;
  // Derived caches on top of this ledger (liquidityPoolCapService's longer
  // cap cache) are reset from here, so one money movement can't leave a
  // second, staler copy of the same number alive for another TTL.
  for (const listener of invalidationListeners) {
    try {
      listener();
    } catch {
      /* a derived cache reset is never allowed to affect the movement itself */
    }
  }
}

/**
 * Register a reset hook for a cache derived from this ledger. Returns an
 * unsubscribe function; registrations are process-lifetime in practice.
 */
function onPoolCacheInvalidated(listener) {
  invalidationListeners.push(listener);
  return () => {
    const i = invalidationListeners.indexOf(listener);
    if (i >= 0) invalidationListeners.splice(i, 1);
  };
}

/**
 * How much KES may be drawn from a given pool state without breaking its
 * reserve floor. `floorPct` overrides the floor percentage (the 72-hour SLA
 * break-glass uses the deeper SLA floor); anything else is not accepted — a
 * caller cannot ask for a 0% floor, since "the pool can never be drawn empty"
 * is not a per-request option.
 */
function headroomFor(state, { floorPct } = {}) {
  const floorPctEffective = resolveFloorPct(floorPct, state.reserveFloorPct);
  // The floor is a percentage of the pool's own cumulative capital base, so a
  // pool that has taken in nothing has no headroom at all — it cannot be
  // drawn from, and it cannot be drawn below empty.
  const floorKes = round2((state.inflowKes * floorPctEffective) / 100);
  const drawableKes = round2(Math.max(0, state.uncommittedKes - floorKes));
  return {
    floorPct: floorPctEffective,
    floorKes,
    drawableKes,
    drawablePct: pct(drawableKes, state.inflowKes),
  };
}

/**
 * Percentage-based draw gate: may this KES amount be paid out of the pool
 * without taking it below its reserve floor?
 *
 * Replaces the old absolute `amount > reserveKes` comparisons, whose real-world
 * effect was to allow a sequence of withdrawals to empty the till. A draw is
 * allowed only while it fits inside the headroom — what is present, not
 * already promised, and above the floor.
 *
 * @param {number} estimatedKes the payout being considered
 * @param {{floorPct?: number}} [options] `floorPct` overrides the reserve floor
 *   percentage (used by the 72-hour SLA break-glass, which drops to the deeper
 *   SLA floor and nothing lower).
 */
async function evaluatePoolDraw(estimatedKes, { floorPct } = {}) {
  const amount = Number(estimatedKes);
  let state;
  try {
    state = await getPoolReserveState();
  } catch (err) {
    logger.warn('poolReserveService: pool ledger unreadable; blocking the draw', { error: err.message });
    return {
      ok: false,
      code: 'pool_state_unreadable',
      requestedKes: Number.isFinite(amount) ? amount : null,
      drawableKes: null,
      reserveKes: null,
      error: 'Unable to verify available liquidity right now. Please try again shortly.',
    };
  }

  if (!Number.isFinite(amount) || amount <= 0) {
    return {
      ok: false,
      code: 'unknown_amount',
      requestedKes: Number.isFinite(amount) ? amount : null,
      drawableKes: state.drawableKes,
      reserveKes: state.drawableKes,
      pool: state,
      error: 'The value of this cash-out could not be determined, so it cannot be checked against the pool.',
    };
  }

  const headroom = headroomFor(state, { floorPct });
  const { drawableKes, floorKes: reserveFloorKes, floorPct: reserveFloorPct, drawablePct } = headroom;
  const requestedPctOfPool = pct(amount, state.inflowKes);
  // Would this draw leave the pool above its floor? Reported for the UI so the
  // user can see the margin rather than just a yes/no.
  const resultingFloorPct = pct(state.availableKes - amount, state.inflowKes);

  const base = {
    requestedKes: round2(amount),
    requestedPctOfPool,
    drawableKes,
    drawablePct,
    reserveFloorPct,
    reserveFloorKes,
    availableKes: state.availableKes,
    inflowKes: state.inflowKes,
    utilizationPercent: state.percent.utilization,
    resultingFloorPct,
    pool: state,
  };

  if (state.inflowKes <= 0) {
    return {
      ...base,
      ok: false,
      code: 'pool_has_no_inflow',
      reserveKes: drawableKes,
      error: 'No liquidity has entered the pool yet, so there is nothing to cash out against. The payment will be queued and processed automatically as soon as buys build the pool.',
    };
  }

  if (amount > drawableKes) {
    return {
      ...base,
      ok: false,
      code: 'insufficient_drawable_liquidity',
      reserveKes: drawableKes,
      error: `Only ${Math.round(drawableKes)} KES (${drawablePct}% of the pool) can be paid out right now without drawing the Mallchain liquidity pool below its ${reserveFloorPct}% reserve floor. This cash-out is ${requestedPctOfPool}% of the pool — a smaller amount will go through immediately, and anything held waits for the next inflow.`,
    };
  }

  return { ...base, ok: true, code: 'within_floor', reserveKes: drawableKes };
}

// --- economics: every KES Mallchain has ever received -----------------------

// Badge purchases that were paid for. 'failed'/'rejected'/'pending'/
// 'payment_initiated' never put money in the till; every later state means the
// M-Pesa payment landed.
const BADGE_PAID_STATUSES = ['confirmed', 'awaiting_admin', 'processing', 'issued'];

async function readBadgeReceipts() {
  const [agg] = await BadgePurchase.aggregate([
    { $match: { status: { $in: BADGE_PAID_STATUSES } } },
    { $group: { _id: null, kes: { $sum: '$fiatAmount' }, count: { $sum: 1 } } },
  ]);
  return { kes: kes(agg?.kes), count: kes(agg?.count) };
}

/**
 * All money Mallchain has ever taken in, summed together — the economics view
 * the pool view deliberately is not. Includes badge fees, which the pool
 * excludes, and is the number to quote when someone asks what the platform has
 * earned rather than what the pool can currently pay out.
 */
async function getAllTimeReceipts() {
  const [state, badge] = await Promise.all([
    getPoolReserveState(),
    readBadgeReceipts(),
  ]);

  const totalKes = round2(state.inflowKes + badge.kes);

  return {
    currency: 'KES',
    totalKes,
    mallcoinPurchaseKes: state.mallcoinInflowKes,
    mallcoinPurchaseCount: state.mallcoinInflowCount,
    mallpointsPurchaseKes: state.mallpointsInflowKes,
    mallpointsPurchaseCount: state.mallpointsInflowCount,
    badgePurchaseKes: round2(badge.kes),
    badgePurchaseCount: badge.count,
    // Paid out of the till to users, and what that leaves.
    paidOutKes: state.outflowKes,
    committedPayoutsKes: state.committedKes,
    netHeldKes: round2(totalKes - state.outflowKes),
    percent: {
      mallcoinOfTotal: pct(state.mallcoinInflowKes, totalKes),
      mallpointsOfTotal: pct(state.mallpointsInflowKes, totalKes),
      badgeOfTotal: pct(badge.kes, totalKes),
      paidOutOfTotal: pct(state.outflowKes, totalKes),
    },
    // The pool is the badge-excluded subset, restated here so one response can
    // show both without the reader having to know the difference.
    poolInflowKes: state.inflowKes,
    badgeExcludedFromPool: true,
    computedAt: state.computedAt,
  };
}

module.exports = {
  SELL_POOL_ID,
  POOL_MIN_RESERVE_PCT,
  POOL_SLA_MIN_RESERVE_PCT,
  MIN_FLOOR_PCT,
  getPoolReserveState,
  invalidatePoolReserveCache,
  onPoolCacheInvalidated,
  evaluatePoolDraw,
  headroomFor,
  getAllTimeReceipts,
  // Exported for tests: the pure derivation, so the percentage/floor math can
  // be asserted without a database.
  _derivePoolState: derivePoolState,
  _internals: { pct, round2, resolveFloorPct },
};
