/**
 * Mallcoin's client-side KES quote invariant.
 *
 * The chain stores prices as integer KES cents. REST and socket quote fields use
 * decimal KES, while raw chain diagnostics use cents; keep the canonical bounds
 * in cents and convert explicitly at each wire boundary. A quote is never
 * trusted as a pair: buy and sell are normalized independently, then mid is
 * derived from those normalized values.
 */

export const INITIAL_BUY_PRICE_CENTS = 62;
export const INITIAL_SELL_PRICE_CENTS = 58;
export const MAX_BUY_PRICE_CENTS = 93;
export const MAX_SELL_PRICE_CENTS = 87;

export const INITIAL_BUY_PRICE_KES = INITIAL_BUY_PRICE_CENTS / 100;
export const INITIAL_SELL_PRICE_KES = INITIAL_SELL_PRICE_CENTS / 100;
export const MAX_BUY_PRICE_KES = MAX_BUY_PRICE_CENTS / 100;
export const MAX_SELL_PRICE_KES = MAX_SELL_PRICE_CENTS / 100;

export interface MarketPriceInput {
  buyPriceKes?: unknown;
  sellPriceKes?: unknown;
  /** Accepted for call-site compatibility, but never trusted or returned. */
  midPriceKes?: unknown;
}

export interface NormalizedMarketPrice {
  buyPriceKes: number;
  sellPriceKes: number;
  midPriceKes: number;
}

/** Raw x/mlcoin quote fields are integer KES cents, not decimal KES. */
export interface MarketPriceCentsInput {
  buy_price?: unknown;
  sell_price?: unknown;
  buyPrice?: unknown;
  sellPrice?: unknown;
}

function normalizeQuote(value: unknown, initialKes: number, maxKes: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return initialKes;
  return Math.min(maxKes, Math.max(initialKes, value));
}

export function normalizeBuyPriceKes(value: unknown): number {
  return normalizeQuote(value, INITIAL_BUY_PRICE_KES, MAX_BUY_PRICE_KES);
}

export function normalizeSellPriceKes(value: unknown): number {
  return normalizeQuote(value, INITIAL_SELL_PRICE_KES, MAX_SELL_PRICE_KES);
}

/** Missing or invalid sides use their own initial floor; server mid is ignored. */
export function normalizeMarketPrices(market?: MarketPriceInput | null): NormalizedMarketPrice {
  const buyPriceKes = normalizeBuyPriceKes(market?.buyPriceKes);
  const sellPriceKes = normalizeSellPriceKes(market?.sellPriceKes);
  return {
    buyPriceKes,
    sellPriceKes,
    midPriceKes: (buyPriceKes + sellPriceKes) / 2,
  };
}

function centsToKes(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  const cents = Number(value);
  return Number.isFinite(cents) ? cents / 100 : undefined;
}

/** Convert raw chain cents before applying the same canonical quote contract. */
export function marketPriceFromCents(market?: MarketPriceCentsInput | null): NormalizedMarketPrice {
  const buyPriceKes = centsToKes(market?.buy_price ?? market?.buyPrice);
  const sellPriceKes = centsToKes(market?.sell_price ?? market?.sellPrice);
  return normalizeMarketPrices({ buyPriceKes, sellPriceKes });
}
