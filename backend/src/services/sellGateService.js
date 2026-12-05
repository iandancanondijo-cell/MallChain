const { evaluatePoolDraw } = require('./poolReserveService');
const logger = require('../utils/logger');

// The MLCN/KES pool (id 2).
const SELL_POOL_ID = 2;

/**
 * A cash-out (MLCNS -> KES) is only as safe as the liquidity actually
 * backing it. That used to mean "is `estimatedKes` under the pool's KES
 * reserve" — an absolute comparison against a reserve figure that only ever
 * went UP (it was the sum of credited buys, never reduced by the payouts it
 * had already funded), so the check happily authorized drawing the real till
 * to exactly zero.
 *
 * It is now a percentage calculation against the pool's net-margin ledger
 * (services/poolReserveService.js): the draw may only use `drawableKes`, the
 * part of what is genuinely present that sits ABOVE the pool's reserve floor —
 * a fixed percentage of the pool's cumulative inflow. The pool can therefore
 * never be drawn empty, and never below `POOL_MIN_RESERVE_PCT` of everything
 * it has taken in, however many withdrawals come through.
 *
 * Fails closed (blocks the withdrawal) if the pool ledger can't be read —
 * unlike the buy-gate, which fails open, a withdrawal is money leaving the
 * system via a real M-Pesa payout, so an unreadable pool state should stop it
 * rather than let it through unchecked.
 *
 * @param {number} estimatedKes the payout under consideration
 * @param {{floorPct?: number}} [options] `floorPct` asks for a different
 *   reserve floor percentage than the policy default. Only
 *   services/withdrawalSlaService.js uses it, to drop to the deeper SLA floor
 *   for a payment that has already waited 72 hours — an exception to the
 *   margin, never to the "not empty" rule.
 */
async function checkSellLiquidity(estimatedKes, options = {}) {
  const result = await evaluatePoolDraw(estimatedKes, options);

  if (!result.ok) {
    logger.warn('sellGateService: draw refused by the pool reserve floor', {
      code: result.code,
      requestedKes: result.requestedKes,
      drawableKes: result.drawableKes,
      reserveFloorPct: result.reserveFloorPct,
    });
  }

  // `reserveKes` is kept as the field name callers and the quote endpoint
  // already read, but its meaning is now honest: it is what the pool can pay,
  // not what it has ever received.
  return {
    ok: result.ok,
    code: result.code,
    reserveKes: result.reserveKes,
    drawableKes: result.drawableKes,
    drawablePct: result.drawablePct,
    requestedPctOfPool: result.requestedPctOfPool,
    reserveFloorPct: result.reserveFloorPct,
    reserveFloorKes: result.reserveFloorKes,
    availableKes: result.availableKes,
    inflowKes: result.inflowKes,
    utilizationPercent: result.utilizationPercent,
    resultingFloorPct: result.resultingFloorPct,
    error: result.ok ? undefined : result.error,
  };
}

module.exports = { checkSellLiquidity, SELL_POOL_ID };
