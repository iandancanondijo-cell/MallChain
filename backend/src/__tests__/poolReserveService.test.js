// The liquidity pool as a NET MARGIN LEDGER ("everything calculates at
// margins", "the pool can never draw empty"). These tests are the contract for
// services/poolReserveService.js: inflow minus what has actually been paid out,
// a reserve floor expressed as a PERCENTAGE of the pool's own capital base, a
// draw gate that compares against the drawable headroom above that floor, badge
// money kept out of the pool while still counted in the all-time economics
// figure, and fail-closed behaviour whenever the ledger can't be read.
jest.mock('../models/MallcoinPurchase', () => ({ aggregate: jest.fn() }));
jest.mock('../models/WithdrawalRequest', () => ({ aggregate: jest.fn() }));
jest.mock('../models/LiquidityPoolActivity', () => ({ aggregate: jest.fn() }));
jest.mock('../models/BadgePurchase', () => ({ aggregate: jest.fn() }));
jest.mock('../utils/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));

const MallcoinPurchase = require('../models/MallcoinPurchase');
const WithdrawalRequest = require('../models/WithdrawalRequest');
const LiquidityPoolActivity = require('../models/LiquidityPoolActivity');
const BadgePurchase = require('../models/BadgePurchase');
const pool = require('../services/poolReserveService');

const {
  getPoolReserveState,
  invalidatePoolReserveCache,
  onPoolCacheInvalidated,
  evaluatePoolDraw,
  headroomFor,
  getAllTimeReceipts,
  _derivePoolState,
  _internals,
} = pool;

// The group documents each ledger read returns, as Mongo would: one row, no
// _id. Aggregations are called in the order compute() awaits them.
function ledger({ mlcnsBuys = null, mlptsBuys = null, settled = null, committed = null, badges = null } = {}) {
  MallcoinPurchase.aggregate.mockResolvedValue(mlcnsBuys ? [mlcnsBuys] : []);
  LiquidityPoolActivity.aggregate.mockResolvedValue(mlptsBuys ? [mlptsBuys] : []);
  // WithdrawalRequest is aggregated twice: settled outflow first, then the
  // in-flight (committed) payouts.
  WithdrawalRequest.aggregate
    .mockResolvedValueOnce(settled ? [settled] : [])
    .mockResolvedValueOnce(committed ? [committed] : []);
  BadgePurchase.aggregate.mockResolvedValue(badges ? [badges] : []);
}

const BASE_LEDGER = {
  mlcnsBuys: { kes: 80000, mlcns: 1000, count: 12 },
  mlptsBuys: { kes: 20000, count: 30 },
  settled: { kes: 40000, mlcns: 500, count: 7 },
  committed: { kes: 10000, mlcns: 120, count: 2 },
};

beforeEach(() => {
  jest.clearAllMocks();
  // The derived state is cached process-wide; every test starts from a cold
  // cache so a previous test's snapshot can't leak into it.
  invalidatePoolReserveCache();
});

describe('poolReserveService: net-margin derivation', () => {
  test('inflow is MLCNS buys plus Mallpoints buys; outflow is settled payouts', async () => {
    ledger(BASE_LEDGER);
    const state = await getPoolReserveState();

    expect(state.inflowKes).toBe(100000); // 80,000 + 20,000
    expect(state.mallcoinInflowKes).toBe(80000);
    expect(state.mallpointsInflowKes).toBe(20000);
    expect(state.outflowKes).toBe(40000);
    expect(state.committedKes).toBe(10000);
    expect(state.availableKes).toBe(60000); // inflow - paid out
    expect(state.uncommittedKes).toBe(50000); // - what an in-flight payout already promised
  });

  test('the reserve floor is a percentage of the pool, and drawable is what sits above it', async () => {
    ledger(BASE_LEDGER);
    const state = await getPoolReserveState();

    // The documented default: the pool may be drawn down to one fifth of
    // everything it has taken in, never below.
    expect(pool.POOL_MIN_RESERVE_PCT).toBe(20);
    expect(state.reserveFloorPct).toBe(20);
    expect(state.reserveFloorKes).toBe(20000);
    expect(state.drawableKes).toBe(30000); // 50,000 uncommitted - 20,000 floor
  });

  test('every relationship to the pool is also expressed as a percentage of its capital base', async () => {
    ledger(BASE_LEDGER);
    const state = await getPoolReserveState();

    expect(state.percent).toMatchObject({
      ofInflowPaidOut: 40, // 40,000 / 100,000
      ofInflowCommitted: 10,
      ofInflowAvailable: 60,
      ofInflowFloorReserved: 20,
      ofInflowDrawable: 30,
      utilization: 50, // paid out + promised
    });
  });

  test('payouts beyond what was ever taken in leave the pool at zero, never negative', async () => {
    ledger({
      ...BASE_LEDGER,
      mlcnsBuys: { kes: 1000, mlcns: 10, count: 1 },
      mlptsBuys: { kes: 0, count: 0 },
      settled: { kes: 5000, mlcns: 0, count: 3 },
      committed: { kes: 0, mlcns: 0, count: 0 },
    });
    const state = await getPoolReserveState();

    expect(state.availableKes).toBe(0);
    expect(state.drawableKes).toBe(0);
    // A percentage of nothing is nothing; it is not "100% free to draw".
    expect(state.percent.ofInflowAvailable).toBe(0);
    expect(state.percent.ofInflowDrawable).toBe(0);
  });

  test('the Mallpoints inflow comes from the journal, matched on status success', async () => {
    ledger(BASE_LEDGER);
    await getPoolReserveState();

    const pipeline = LiquidityPoolActivity.aggregate.mock.calls[0][0];
    expect(pipeline[0]).toEqual({ $match: { flow: 'mallpoints_purchase', status: 'success' } });
  });

  test('the MLCNS inflow comes from the purchase ledger, never from buy journal rows', async () => {
    // A single credited purchase writes several 'buy' journal rows
    // (credit_processing_started / credit_settled / liquidity_added /
    // liquidity_add_reconciled); summing them would multi-count the same money.
    ledger(BASE_LEDGER);
    await getPoolReserveState();

    const pipeline = MallcoinPurchase.aggregate.mock.calls[0][0];
    expect(pipeline[0]).toEqual({ $match: { status: 'credited' } });
  });

  test('outflow is the settled-payout documents, and committed is the in-flight ones', async () => {
    ledger(BASE_LEDGER);
    await getPoolReserveState();

    expect(WithdrawalRequest.aggregate.mock.calls[0][0][0]).toEqual({ $match: { status: 'completed' } });
    expect(WithdrawalRequest.aggregate.mock.calls[1][0][0]).toEqual({ $match: { status: 'payout_initiated' } });
  });

  test('badge money is structurally absent from the pool', async () => {
    ledger(BASE_LEDGER);
    const state = await getPoolReserveState();

    expect(BadgePurchase.aggregate).not.toHaveBeenCalled();
    expect(state.badgeReceiptsExcludedFromPool).toBe(true);
  });

  test('_derivePoolState is pure and usable without a database', () => {
    const state = _derivePoolState({
      mlcnsInflowKes: 5000,
      mlcnsInflowMlcns: 60,
      mlcnsInflowCount: 4,
      mallpointsInflowKes: 1000,
      mallpointsInflowCount: 6,
      settledOutflowKes: 2000,
      settledOutflowMlcns: 25,
      settledOutflowCount: 2,
      committedOutflowKes: 500,
      committedOutflowCount: 1,
    });
    expect(state.inflowKes).toBe(6000);
    expect(state.availableKes).toBe(4000);
    expect(state.uncommittedKes).toBe(3500);
    expect(state.reserveFloorKes).toBe(1200); // 20% of 6,000
    expect(state.drawableKes).toBe(2300);
  });
});

describe('poolReserveService: the reserve floor can never be negotiated to zero', () => {
  test('resolveFloorPct clamps an out-of-range request up to the minimum rather than granting it', () => {
    expect(_internals.resolveFloorPct(0, 20)).toBe(1); // "draw it empty" -> deepest floor allowed
    expect(_internals.resolveFloorPct(-5, 20)).toBe(1);
    expect(_internals.resolveFloorPct(250, 20)).toBe(100);
    expect(pool.MIN_FLOOR_PCT).toBe(1);
    // Absent / unparseable configuration falls back to the caller's default
    // instead of silently becoming a 0% floor.
    expect(_internals.resolveFloorPct(undefined, 20)).toBe(20);
    expect(_internals.resolveFloorPct('', 20)).toBe(20);
    expect(_internals.resolveFloorPct('abc', 20)).toBe(20);
  });

  test('headroomFor keeps a floor even when asked for the shallowest possible one', () => {
    const state = { inflowKes: 100000, uncommittedKes: 90000, reserveFloorPct: 20 };

    expect(headroomFor(state)).toMatchObject({ floorPct: 20, floorKes: 20000, drawableKes: 70000 });
    // The 72-hour break-glass floor: deeper, still not empty.
    expect(headroomFor(state, { floorPct: 5 })).toMatchObject({ floorPct: 5, floorKes: 5000, drawableKes: 85000 });
    // 0% is refused: the largest draw ever permitted is 99% of the capital base.
    const deepest = headroomFor(state, { floorPct: 0 });
    expect(deepest.floorPct).toBe(1);
    expect(deepest.drawableKes).toBe(89000);
    expect(deepest.drawableKes).toBeLessThan(state.uncommittedKes);
  });

  test('a pool that has never taken money in has no headroom at all', () => {
    const empty = headroomFor({ inflowKes: 0, uncommittedKes: 0, reserveFloorPct: 20 });
    expect(empty).toMatchObject({ floorKes: 0, drawableKes: 0, drawablePct: 0 });
  });

  test('the headroom percentage is stated against the pool, not against what is left', () => {
    const state = { inflowKes: 100000, uncommittedKes: 30000, reserveFloorPct: 20 };
    const headroom = headroomFor(state);
    expect(headroom.drawableKes).toBe(10000);
    expect(headroom.drawablePct).toBe(10); // 10% of cumulative inflow
  });
});

describe('poolReserveService: evaluatePoolDraw is a percentage gate', () => {
  test('allows a draw that fits above the floor and reports the resulting margin', async () => {
    ledger(BASE_LEDGER); // drawable 30,000 of a 100,000 pool
    const result = await evaluatePoolDraw(10000);

    expect(result.ok).toBe(true);
    expect(result.code).toBe('within_floor');
    expect(result.reserveKes).toBe(30000); // what may be drawn, not the pool size
    expect(result.requestedPctOfPool).toBe(10);
    expect(result.resultingFloorPct).toBe(50); // 60,000 available - 10,000 = 50% of inflow
    expect(result.reserveFloorPct).toBe(20);
  });

  test('blocks a draw that would take the pool below its floor, quoting both the amount and the percentage', async () => {
    ledger(BASE_LEDGER);
    const result = await evaluatePoolDraw(35000);

    expect(result.ok).toBe(false);
    expect(result.code).toBe('insufficient_drawable_liquidity');
    expect(result.drawableKes).toBe(30000);
    expect(result.error).toContain('30000 KES');
    expect(result.error).toContain('30% of the pool');
    expect(result.error).toContain('20% reserve floor');
    expect(result.requestedPctOfPool).toBe(35);
  });

  test('the floor still applies when the pool is only ever drawn in sequence', async () => {
    // Individually each of these is allowed by the old absolute check, and
    // together they used to be able to empty the till.
    ledger(BASE_LEDGER); // drawable 30,000 of a 100,000 pool
    expect((await evaluatePoolDraw(30000)).ok).toBe(true);
    // ...and once they have been paid, the drawable figure the next gate sees
    // has dropped, because the payout is now in the ledger as outflow.
    invalidatePoolReserveCache();
    ledger({ ...BASE_LEDGER, settled: { kes: 70000, mlcns: 900, count: 8 } });
    const after = await evaluatePoolDraw(1);
    expect(after.ok).toBe(false);
    expect(after.drawableKes).toBe(0);
  });

  test('a 72-hour break-glass draw is measured against the deeper SLA floor, never a lower one', async () => {
    ledger(BASE_LEDGER);
    // 40,000 is beyond the standard floor but inside the 5% SLA floor
    // (uncommitted 50,000 - floor 5,000 = 45,000 drawable).
    expect((await evaluatePoolDraw(40000)).ok).toBe(false);
    const sla = await evaluatePoolDraw(40000, { floorPct: pool.POOL_SLA_MIN_RESERVE_PCT });
    expect(sla.ok).toBe(true);
    expect(sla.reserveFloorPct).toBe(5);

    const greedy = await evaluatePoolDraw(49500, { floorPct: 0 });
    expect(greedy.ok).toBe(false);
    expect(greedy.reserveFloorPct).toBe(1); // clamped, not honoured
    expect(greedy.drawableKes).toBe(49000); // 50,000 uncommitted less a 1% floor
  });

  test('a pool with no inflow yet cannot be drawn from, and says so', async () => {
    ledger({});
    const result = await evaluatePoolDraw(100);

    expect(result.ok).toBe(false);
    expect(result.code).toBe('pool_has_no_inflow');
    expect(result.drawableKes).toBe(0);
    expect(result.error).toMatch(/queued/);
  });

  test('an amount that is not a positive number is refused rather than waved through', async () => {
    ledger(BASE_LEDGER);
    for (const amount of [undefined, 0, -500, 'abc', NaN]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await evaluatePoolDraw(amount);
      expect(result.ok).toBe(false);
      expect(result.code).toBe('unknown_amount');
    }
  });

  test('fails CLOSED when the ledger cannot be read: no draw is authorised on an unknown pool', async () => {
    MallcoinPurchase.aggregate.mockRejectedValue(new Error('mongo down'));
    const result = await evaluatePoolDraw(100);

    expect(result.ok).toBe(false);
    expect(result.code).toBe('pool_state_unreadable');
    expect(result.drawableKes).toBeNull();
    expect(result.reserveKes).toBeNull();
    // Not silently turned into a zero — the caller must be able to tell
    // "nothing drawable" from "we could not tell".
    expect(result.error).toMatch(/Unable to verify available liquidity/);
  });
});

describe('poolReserveService: the cached snapshot stays honest', () => {
  test('concurrent readers share one ledger computation', async () => {
    ledger(BASE_LEDGER);
    const [a, b] = await Promise.all([getPoolReserveState(), getPoolReserveState()]);

    expect(a).toBe(b);
    expect(MallcoinPurchase.aggregate).toHaveBeenCalledTimes(1);
  });

  test('a cached tick is served until it is invalidated or expires', async () => {
    ledger(BASE_LEDGER);
    await getPoolReserveState();
    await getPoolReserveState();
    expect(MallcoinPurchase.aggregate).toHaveBeenCalledTimes(1);

    ledger(BASE_LEDGER);
    await getPoolReserveState({ force: true });
    expect(MallcoinPurchase.aggregate).toHaveBeenCalledTimes(2);

    ledger(BASE_LEDGER);
    invalidatePoolReserveCache();
    await getPoolReserveState();
    expect(MallcoinPurchase.aggregate).toHaveBeenCalledTimes(3);
  });

  test('an inflow is reflected the moment the ledger is re-read, so a gate sees it immediately', async () => {
    ledger(BASE_LEDGER);
    expect((await getPoolReserveState()).drawableKes).toBe(30000);

    invalidatePoolReserveCache();
    ledger({ ...BASE_LEDGER, mlptsBuys: { kes: 60000, count: 90 } });
    const after = await getPoolReserveState();

    expect(after.inflowKes).toBe(140000);
    // available 100,000 - committed 10,000 = 90,000 uncommitted, and the floor
    // has grown with the pool (20% of 140,000), so 62,000 is drawable.
    expect(after.reserveFloorKes).toBe(28000);
    expect(after.drawableKes).toBe(62000); // floor moved with the pool, not left behind
  });

  test('derived caches are reset from the same single place', () => {
    const listener = jest.fn();
    const unsubscribe = onPoolCacheInvalidated(listener);

    invalidatePoolReserveCache();
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    invalidatePoolReserveCache();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  test('a listener that throws cannot break the money movement that invalidated the cache', () => {
    const unsubscribe = onPoolCacheInvalidated(() => { throw new Error('derived cache exploded'); });
    expect(() => invalidatePoolReserveCache()).not.toThrow();
    unsubscribe();
  });
});

describe('poolReserveService: all-time receipts (the economics view)', () => {
  test('sums every KES Mallchain has received, badges included', async () => {
    ledger({ ...BASE_LEDGER, badges: { kes: 15000, count: 40 } });
    const receipts = await getAllTimeReceipts();

    expect(receipts.totalKes).toBe(115000); // 100,000 pool inflow + 15,000 badges
    expect(receipts.mallcoinPurchaseKes).toBe(80000);
    expect(receipts.mallpointsPurchaseKes).toBe(20000);
    expect(receipts.badgePurchaseKes).toBe(15000);
    expect(receipts.badgeExcludedFromPool).toBe(true);
    expect(receipts.poolInflowKes).toBe(100000);
  });

  test('reports what has been paid out and what the platform is still holding', async () => {
    ledger({ ...BASE_LEDGER, badges: { kes: 15000, count: 40 } });
    const receipts = await getAllTimeReceipts();

    expect(receipts.paidOutKes).toBe(40000);
    expect(receipts.committedPayoutsKes).toBe(10000);
    expect(receipts.netHeldKes).toBe(75000);
  });

  test('every receipt line is also a share of the total', async () => {
    ledger({ ...BASE_LEDGER, badges: { kes: 15000, count: 40 } });
    const { percent } = await getAllTimeReceipts();

    expect(percent).toMatchObject({
      mallcoinOfTotal: 69.57,
      mallpointsOfTotal: 17.39,
      badgeOfTotal: 13.04,
      paidOutOfTotal: 34.78,
    });
  });

  test('badges are only ever counted here, and only in the paid states', async () => {
    ledger({ ...BASE_LEDGER, badges: { kes: 15000, count: 40 } });
    await getAllTimeReceipts();

    const pipeline = BadgePurchase.aggregate.mock.calls[0][0];
    // 'failed'/'rejected'/'pending'/'payment_initiated' never put money in the
    // till; every later state means the M-Pesa payment landed.
    expect(pipeline[0]).toEqual({
      $match: { status: { $in: ['confirmed', 'awaiting_admin', 'processing', 'issued'] } },
    });
  });

  test('unreadable ledger propagates instead of reporting zero receipts', async () => {
    MallcoinPurchase.aggregate.mockRejectedValue(new Error('mongo down'));
    await expect(getAllTimeReceipts()).rejects.toThrow('mongo down');
  });
});
