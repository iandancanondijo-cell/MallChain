// The pool cap ("how big is the pool allowed to get before direct fiat buying
// closes") is a GROSS cumulative threshold, deliberately not the pool's net
// position. Since services/poolReserveService.js made `reserve1` net, a cap
// that read it would walk back down every time a user got paid and quietly
// re-open a closed phase of the economy. These tests pin the gross semantics,
// the percentage view the buy screen renders, and the cache wiring that keeps
// the answer current without re-reading the ledger on every request.
// Names prefixed with `mock` are the ones a hoisted jest.mock factory may
// reference; this collects the cache-reset hooks the cap service registers, so
// a test can fire one the way the ledger would.
const mockInvalidationListeners = [];

jest.mock('../services/poolReserveService', () => ({
  getPoolReserveState: jest.fn(),
  onPoolCacheInvalidated: jest.fn((listener) => {
    mockInvalidationListeners.push(listener);
    return () => {};
  }),
  invalidatePoolReserveCache: jest.fn(),
  POOL_MIN_RESERVE_PCT: 20,
}));
jest.mock('../utils/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));

const poolReserveService = require('../services/poolReserveService');
const {
  LIQUIDITY_POOL_CAP_KES,
  getPoolValueKes,
  isPoolCapReached,
  getPoolCapStatus,
  invalidateCache,
} = require('../services/liquidityPoolCapService');

// A pool that has taken in 300,000 and paid out 250,000: gross 300,000, net
// 50,000. The cap cares about the first number, the gates about the second.
function pool({ inflowKes = 300000, availableKes = 50000 } = {}) {
  poolReserveService.getPoolReserveState.mockResolvedValue({
    inflowKes,
    availableKes,
    uncommittedKes: availableKes,
    outflowKes: inflowKes - availableKes,
    committedKes: 0,
    reserveFloorPct: 20,
    drawableKes: 0,
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  invalidateCache();
});

describe('liquidityPoolCapService', () => {
  test('the cap is the documented 500,000 KES allowance', () => {
    expect(LIQUIDITY_POOL_CAP_KES).toBe(500000);
  });

  test('measures the pool by gross inflow, not by what is left after payouts', async () => {
    pool({ inflowKes: 300000, availableKes: 50000 });

    await expect(getPoolValueKes()).resolves.toBe(300000);
    // Reading `availableKes`/`reserve1` here would answer 50,000 and pretend
    // the pool had shrunk back into its allowance.
  });

  test('a payout that lowers the net position does not lower the cap figure', async () => {
    pool({ inflowKes: 480000, availableKes: 480000 });
    expect(await isPoolCapReached()).toBe(false);

    invalidateCache();
    pool({ inflowKes: 480000, availableKes: 180000 }); // 300,000 paid out
    await expect(getPoolValueKes()).resolves.toBe(480000);
  });

  test('reaches the cap at the allowance and reports the percentage both ways', async () => {
    pool({ inflowKes: 400000, availableKes: 400000 });

    const status = await getPoolCapStatus();

    expect(status).toMatchObject({
      currentKes: 400000,
      capKes: LIQUIDITY_POOL_CAP_KES,
      reached: false,
      remainingKes: 100000,
    });
    expect(status.percent).toEqual({ capUtilization: 80, capRemaining: 20 });
    expect(await isPoolCapReached()).toBe(false);

    invalidateCache();
    pool({ inflowKes: 520000, availableKes: 20000 });
    expect(await isPoolCapReached()).toBe(true);
    const after = await getPoolCapStatus();
    expect(after.reached).toBe(true);
    expect(after.remainingKes).toBe(0);
    // A pool that has overshot its allowance reports 100%, not 104%.
    expect(after.percent.capUtilization).toBe(100);
  });

  test('the cap read never falls back to a raw pool reserve figure', async () => {
    // The old implementation reached into liquidityController with a
    // fabricated req/res and picked reserve1 out of the JSON; that number is
    // now net, so the cap must not be derivable from it.
    pool({ inflowKes: 300000, availableKes: 50000 });
    await getPoolCapStatus();

    expect(poolReserveService.getPoolReserveState).toHaveBeenCalledTimes(1);
  });

  test('serves the cached figure within its own tick, then re-reads', async () => {
    pool({ inflowKes: 300000 });
    expect(await getPoolValueKes()).toBe(300000);
    expect(await getPoolValueKes()).toBe(300000);
    expect(poolReserveService.getPoolReserveState).toHaveBeenCalledTimes(1);

    invalidateCache();
    pool({ inflowKes: 320000 });
    expect(await getPoolValueKes()).toBe(320000);
    expect(poolReserveService.getPoolReserveState).toHaveBeenCalledTimes(2);
  });

  test('a pool-ledger invalidation clears the cap cache too, so a buy that just landed counts', async () => {
    // The cap service registers its reset hook with the pool ledger at load,
    // which is what keeps the two caches from ever disagreeing.
    expect(mockInvalidationListeners.length).toBeGreaterThanOrEqual(1);

    pool({ inflowKes: 300000 });
    expect(await getPoolValueKes()).toBe(300000);

    pool({ inflowKes: 360000 });
    // Still cached: the figure has not changed as far as this service knows.
    expect(await getPoolValueKes()).toBe(300000);

    mockInvalidationListeners[0](); // a reserve-moving ledger row was written
    expect(await getPoolValueKes()).toBe(360000);
  });

  test('keeps the last known figure when the ledger read fails after its tick expires', async () => {
    jest.useFakeTimers();
    try {
      pool({ inflowKes: 480000 });
      expect(await getPoolValueKes()).toBe(480000);

      // The cache tick has expired (so a fresh read is attempted) but nothing
      // explicitly invalidated it: the previous figure is still the last known
      // one, and the ledger read now fails.
      jest.setSystemTime(Date.now() + 31000);
      poolReserveService.getPoolReserveState.mockRejectedValue(new Error('mongo down'));

      // Stale-but-close is a slower "not yet"; 0 would read as "the pool is
      // empty", which would wrongly re-open the cap.
      await expect(getPoolValueKes()).resolves.toBe(480000);
      await expect(isPoolCapReached()).resolves.toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a first read that fails has nothing to fall back to and reports zero', async () => {
    poolReserveService.getPoolReserveState.mockRejectedValue(new Error('mongo down'));

    await expect(getPoolValueKes()).resolves.toBe(0);
    const status = await getPoolCapStatus();
    expect(status.reached).toBe(false);
    expect(status.percent.capRemaining).toBe(100);
  });
});
