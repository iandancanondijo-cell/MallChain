/**
 * Canonical Mallcoin market-price contract, mirrored from
 * x/mlcoin/types/market_price.go. Chain values are integer KES cents; API
 * values are decimal KES. Every quote boundary normalizes through here so a
 * legacy node, stale cache, or malformed response cannot publish a value
 * outside the protocol band.
 */
const INITIAL_BUY_PRICE_KES = 0.62
const INITIAL_SELL_PRICE_KES = 0.58
const MAX_BUY_PRICE_KES = 0.93
const MAX_SELL_PRICE_KES = 0.87

function finiteNumber(value) {
  if (value === undefined || value === null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function clamp(value, floor, ceiling) {
  return Math.min(ceiling, Math.max(floor, value))
}

const MARKET_PRICE_UNAVAILABLE_MESSAGE =
  'Unable to verify the current market price right now. Please try again shortly.'

/**
 * Provenance is part of the quote contract, not presentation metadata. A
 * normalized number without a successful chain read is still only a default;
 * it must never authorize a sale, burn, or fiat payout.
 */
function isVerifiedMarketPrice(market = {}) {
  return Boolean(
    market &&
      market.fallback === false &&
      market.source === 'onchain' &&
      finiteNumber(market.buyPriceKes) !== null &&
      finiteNumber(market.sellPriceKes) !== null
  )
}

function requireVerifiedMarketPrice(market = {}) {
  if (!isVerifiedMarketPrice(market)) {
    const error = new Error(MARKET_PRICE_UNAVAILABLE_MESSAGE)
    error.status = 503
    error.code = 'market_price_unverified'
    error.retryable = true
    throw error
  }
  return normalizeMarketPrice(market)
}

function normalizeMarketPrice(market = {}) {
  const rawBuy = finiteNumber(market.buyPriceKes)
  const rawSell = finiteNumber(market.sellPriceKes)
  const buyPriceKes = clamp(
    rawBuy === null ? INITIAL_BUY_PRICE_KES : rawBuy,
    INITIAL_BUY_PRICE_KES,
    MAX_BUY_PRICE_KES,
  )
  const sellPriceKes = clamp(
    rawSell === null ? INITIAL_SELL_PRICE_KES : rawSell,
    INITIAL_SELL_PRICE_KES,
    MAX_SELL_PRICE_KES,
  )
  return {
    buyPriceKes,
    sellPriceKes,
    // Never trust a separately supplied midpoint: it may be stale or outside
    // the band even when the two sides are valid.
    midPriceKes: Math.round(((buyPriceKes + sellPriceKes) / 2) * 1e6) / 1e6,
  }
}

function initialMarketPrice() {
  return normalizeMarketPrice()
}

/** Convert the chain proto's snake_case/camelCase integer-cent quote. */
function marketPriceFromCents(marketPrice = {}) {
  const buyCents = finiteNumber(marketPrice.buy_price ?? marketPrice.buyPrice)
  const sellCents = finiteNumber(marketPrice.sell_price ?? marketPrice.sellPrice)
  return normalizeMarketPrice({
    buyPriceKes: buyCents === null ? undefined : buyCents / 100,
    sellPriceKes: sellCents === null ? undefined : sellCents / 100,
  })
}

/** A successful HTTP response with no quote is not a verified price read. */
function hasMarketPriceCents(marketPrice = {}) {
  return (
    finiteNumber(marketPrice.buy_price ?? marketPrice.buyPrice) !== null &&
    finiteNumber(marketPrice.sell_price ?? marketPrice.sellPrice) !== null
  )
}

/**
 * Preserve chain diagnostics without allowing their raw quote fields to leak a
 * legacy value outside the protocol band. Only fields present in the response
 * are rewritten, so snake_case and camelCase payload shapes stay intact.
 */
function marketPriceRawPayload(marketPrice = {}) {
  const quote = marketPriceFromCents(marketPrice)
  const buyCents = Math.round(quote.buyPriceKes * 100)
  const sellCents = Math.round(quote.sellPriceKes * 100)
  const raw = { ...marketPrice }
  if (Object.prototype.hasOwnProperty.call(raw, 'buy_price')) raw.buy_price = buyCents
  if (Object.prototype.hasOwnProperty.call(raw, 'buyPrice')) raw.buyPrice = buyCents
  if (Object.prototype.hasOwnProperty.call(raw, 'sell_price')) raw.sell_price = sellCents
  if (Object.prototype.hasOwnProperty.call(raw, 'sellPrice')) raw.sellPrice = sellCents
  return raw
}

/** Shape a normalized quote for endpoints that expose decimal KES fields. */
function marketPricePayload(market = {}) {
  const quote = normalizeMarketPrice(market)
  return {
    buy_price: quote.buyPriceKes,
    sell_price: quote.sellPriceKes,
    mid: quote.midPriceKes,
  }
}

module.exports = {
  INITIAL_BUY_PRICE_KES,
  INITIAL_SELL_PRICE_KES,
  MAX_BUY_PRICE_KES,
  MAX_SELL_PRICE_KES,
  initialMarketPrice,
  isVerifiedMarketPrice,
  requireVerifiedMarketPrice,
  normalizeMarketPrice,
  marketPriceFromCents,
  hasMarketPriceCents,
  marketPriceRawPayload,
  marketPricePayload,
}
