// Regression coverage for the sell-side liquidity gate: a cash-out may not
// promise more KES than the MLCN/KES pool can pay without breaking its
// percentage reserve floor.
//
// The gate used to compare the amount against `reserve1`, which was a gross
// cumulative figure that payouts never reduced — so "within the reserve"
// silently meant "the till may be drained to zero". It now delegates the whole
// decision to services/poolReserveService.js (net-margin ledger + floor) and
// these tests assert the contract between the two, plus the two properties that
// must survive any refactor: an unreadable pool blocks the draw, and the KES
// figure the caller reports is the drawable amount, not the pool's size.
jest.mock('../services/poolReserveService', () => ({
  evaluatePoolDraw: jest.fn(),
}));
jest.mock('../utils/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));

const { evaluatePoolDraw } = require('../services/poolReserveService');
const { checkSellLiquidity, SELL_POOL_ID } = require('../services/sellGateService');

// A pool that has taken in 100,000 KES, paid out 40,000, has 10,000 committed
// to payouts in flight, and therefore 40,000 drawable above its 20% floor.
const OPEN = {
  ok: true,
  code: 'within_floor',
  requestedKes: 5000,
  requestedPctOfPool: 5,
  drawableKes: 40000,
  drawablePct: 40,
  availableKes: 50000,
  inflowKes: 100000,
  reserveFloorPct: 20,
  reserveFloorKes: 20000,
  utilizationPercent: 50,
  resultingFloorPct: 45,
  reserveKes: 40000,
};

const BLOCKED = {
  ok: false,
  code: 'insufficient_drawable_liquidity',
  requestedKes: 60000,
  requestedPctOfPool: 60,
  drawableKes: 40000,
  drawablePct: 40,
  availableKes: 50000,
  inflowKes: 100000,
  reserveFloorPct: 20,
  reserveFloorKes: 20000,
  utilizationPercent: 50,
  resultingFloorPct: -10,
  reserveKes: 40000,
  error: 'Only 40000 KES (40% of the pool) can be paid out right now without drawing the Mallchain liquidity pool below its 20% reserve floor.',
};

const UNREADABLE = {
  ok: false,
  code: 'pool_state_unreadable',
  requestedKes: 100,
  drawableKes: null,
  reserveKes: null,
  error: 'Unable to verify available liquidity right now. Please try again shortly.',
};

describe('sellGateService.checkSellLiquidity', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('passes a draw the pool ledger accepts, and reports it in pool percentages', async () => {
    evaluatePoolDraw.mockResolvedValue(OPEN);

    const result = await checkSellLiquidity(5000);

    expect(evaluatePoolDraw).toHaveBeenCalledWith(5000, {});
    expect(result.ok).toBe(true);
    // reserveKes is the DRAWABLE headroom, deliberately not the pool's size:
    // a caller that quoted `reserveKes` as "the pool holds" would overstate it.
    expect(result.reserveKes).toBe(40000);
    expect(result.drawableKes).toBe(40000);
    expect(result.drawablePct).toBe(40);
    expect(result.inflowKes).toBe(100000);
    expect(result.reserveFloorPct).toBe(20);
    expect(result.resultingFloorPct).toBe(45);
  });

  test('forwards a floorPct override so the 72-hour SLA path can reach the deeper floor', async () => {
    evaluatePoolDraw.mockResolvedValue(OPEN);

    await checkSellLiquidity(5000, { floorPct: 5 });

    expect(evaluatePoolDraw).toHaveBeenCalledWith(5000, { floorPct: 5 });
  });

  test('blocks a draw that would cross the reserve floor and returns the floor reason verbatim', async () => {
    evaluatePoolDraw.mockResolvedValue(BLOCKED);

    const result = await checkSellLiquidity(60000);

    expect(result.ok).toBe(false);
    expect(result.code).toBe('insufficient_drawable_liquidity');
    expect(result.error).toMatch(/reserve floor/);
    // The number a queued payment is measured against stays the drawable one.
    expect(result.reserveKes).toBe(40000);
  });

  test('fails closed (blocks the withdrawal) when the pool ledger cannot be read', async () => {
    evaluatePoolDraw.mockResolvedValue(UNREADABLE);

    const result = await checkSellLiquidity(100);

    expect(result.ok).toBe(false);
    expect(result.reserveKes).toBeNull();
  });

  test('fails closed when the ledger read itself throws', async () => {
    // evaluatePoolDraw swallows an expected class of failures into a result
    // object, but a programming error inside it must not become "allowed".
    evaluatePoolDraw.mockRejectedValue(new Error('boom'));

    await expect(checkSellLiquidity(100)).rejects.toThrow('boom');
  });

  test('still exports the pool id it accounts against', () => {
    expect(SELL_POOL_ID).toBe(2);
  });
});
