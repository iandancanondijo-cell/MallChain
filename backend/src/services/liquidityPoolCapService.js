const logger = require('../utils/logger')
const { getPoolReserveState, onPoolCacheInvalidated } = require('./poolReserveService')

// The ceiling on how much KES the liquidity pool is allowed to accumulate
// from buys before direct fiat buying closes. It is a GROSS figure — every
// KES that has ever entered the pool — because it answers "has the pool
// reached its target size", not "what is left in it". Read
// poolReserveService's inflow rather than a pool `reserve1`, which is now the
// net position and would let payouts walk this number back down.
const LIQUIDITY_POOL_CAP_KES = Number(process.env.LIQUIDITY_POOL_CAP_KES) || 500000
const CACHE_TTL_MS = Number(process.env.LIQUIDITY_POOL_CACHE_TTL_MS) || 30000

let cachedPoolValueKes = null
let cachedAt = 0

/**
 * Gross cumulative KES inflow, cached for CACHE_TTL_MS.
 *
 * This used to reach into `liquidityController.getAllPools` with a fabricated
 * req/res pair and pick `reserve1` out of the JSON it wrote — which worked
 * while `reserve1` happened to be the gross credited-buy total, and would now
 * silently start reporting the net position the moment payouts moved.
 */
async function getPoolValueKes() {
  const now = Date.now()
  if (cachedPoolValueKes !== null && (now - cachedAt) < CACHE_TTL_MS) {
    return cachedPoolValueKes
  }

  try {
    const state = await getPoolReserveState()
    cachedPoolValueKes = state.inflowKes
    cachedAt = now
    return cachedPoolValueKes
  } catch (err) {
    logger.error('liquidity-cap', 'Failed to fetch pool value', { error: err.message })
    // Last known value, or 0. Never a fresh guess: a cap check on stale data
    // is a slower "not yet", while 0 reads as "the pool is empty".
    return cachedPoolValueKes || 0
  }
}

function isPoolCapReached() {
  return getPoolValueKes().then(value => value >= LIQUIDITY_POOL_CAP_KES)
}

async function getPoolCapStatus() {
  const value = await getPoolValueKes()
  return {
    currentKes: value,
    capKes: LIQUIDITY_POOL_CAP_KES,
    reached: value >= LIQUIDITY_POOL_CAP_KES,
    remainingKes: Math.max(0, LIQUIDITY_POOL_CAP_KES - value),
    utilizationPercent: Math.min(100, (value / LIQUIDITY_POOL_CAP_KES) * 100),
    // Percentage language for every pool relationship, per the product rule
    // that nothing is compared against the pool as a bare absolute.
    percent: {
      capUtilization: Math.min(100, round2((value / LIQUIDITY_POOL_CAP_KES) * 100)),
      capRemaining: Math.max(0, round2(((LIQUIDITY_POOL_CAP_KES - value) / LIQUIDITY_POOL_CAP_KES) * 100)),
    },
  }
}

function round2(n) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

// Called by every flow that moves money: the cap answer must reflect the
// inflow that just landed, not one cache tick old.
function invalidateCache() {
  cachedPoolValueKes = null
  cachedAt = 0
}

// Follow the pool ledger's own invalidation: every recorded movement that
// affects reserves resets this cache too, so a buy that just landed is
// counted against the cap immediately instead of up to CACHE_TTL_MS later.
onPoolCacheInvalidated(invalidateCache)

module.exports = {
  LIQUIDITY_POOL_CAP_KES,
  getPoolValueKes,
  isPoolCapReached,
  getPoolCapStatus,
  invalidateCache,
}
