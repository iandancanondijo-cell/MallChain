const {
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
} = require('../services/marketPriceContract');

describe('Mallcoin market price contract', () => {
  test('uses the canonical initial quote and 1.5x ceilings', () => {
    expect(initialMarketPrice()).toEqual({ buyPriceKes: 0.62, sellPriceKes: 0.58, midPriceKes: 0.6 });
    expect(INITIAL_BUY_PRICE_KES).toBe(0.62);
    expect(INITIAL_SELL_PRICE_KES).toBe(0.58);
    expect(MAX_BUY_PRICE_KES).toBe(0.93);
    expect(MAX_SELL_PRICE_KES).toBe(0.87);
  });

  test('clamps each side independently and ignores an untrusted midpoint', () => {
    expect(normalizeMarketPrice({
      buyPriceKes: 0.11,
      sellPriceKes: 1.6,
      midPriceKes: 99,
    })).toEqual({ buyPriceKes: 0.62, sellPriceKes: 0.87, midPriceKes: 0.745 });
    expect(normalizeMarketPrice({
      buyPriceKes: 2,
      sellPriceKes: 0.1,
      midPriceKes: -1,
    })).toEqual({ buyPriceKes: 0.93, sellPriceKes: 0.58, midPriceKes: 0.755 });
  });

  test('uses the floor for missing, zero, negative, or non-finite values', () => {
    for (const value of [undefined, null, '', 0, -1, NaN, Infinity, 'not-a-number']) {
      expect(normalizeMarketPrice({ buyPriceKes: value, sellPriceKes: value })).toEqual(initialMarketPrice());
    }
  });

  test('converts integer chain cents and supports camelCase responses', () => {
    expect(marketPriceFromCents({ buy_price: '80', sell_price: '75' })).toEqual({
      buyPriceKes: 0.8,
      sellPriceKes: 0.75,
      midPriceKes: 0.775,
    });
    expect(marketPriceFromCents({ buyPrice: 210, sellPrice: 190 })).toEqual({
      buyPriceKes: 0.93,
      sellPriceKes: 0.87,
      midPriceKes: 0.9,
    });
    expect(marketPriceFromCents({ buy_price: 11, sell_price: 10 })).toEqual(initialMarketPrice());
  });

  test('sanitizes raw chain diagnostics without changing their response shape or metadata', () => {
    expect(marketPriceRawPayload({
      buy_price: 11,
      sell_price: 10,
      total_buy_volume: 500,
      last_update_height: 82102,
    })).toEqual({
      buy_price: 62,
      sell_price: 58,
      total_buy_volume: 500,
      last_update_height: 82102,
    });
    expect(marketPriceRawPayload({ buyPrice: 150, sellPrice: 160 })).toEqual({
      buyPrice: 93,
      sellPrice: 87,
    });
  });

  test('shapes decimal-KES endpoint payloads from the normalized quote', () => {
    expect(marketPricePayload({ buyPriceKes: 0.11, sellPriceKes: 0.1 })).toEqual({
      buy_price: 0.62,
      sell_price: 0.58,
      mid: 0.6,
    });
  });

  test('requires explicit on-chain provenance before a quote can authorize settlement', () => {
    const verified = { buyPriceKes: 0.8, sellPriceKes: 0.75, fallback: false, source: 'onchain' };
    expect(isVerifiedMarketPrice(verified)).toBe(true);
    expect(requireVerifiedMarketPrice(verified)).toEqual({
      buyPriceKes: 0.8,
      sellPriceKes: 0.75,
      midPriceKes: 0.775,
    });

    for (const unverified of [
      { buyPriceKes: 0.8, sellPriceKes: 0.75 },
      { buyPriceKes: 0.8, sellPriceKes: 0.75, fallback: false },
      { buyPriceKes: 0.8, sellPriceKes: 0.75, source: 'onchain' },
      { buyPriceKes: 0.8, sellPriceKes: 0.75, fallback: true, source: 'onchain' },
      { buyPriceKes: 0.8, sellPriceKes: 0.75, fallback: false, source: 'fallback' },
    ]) {
      expect(isVerifiedMarketPrice(unverified)).toBe(false);
      expect(() => requireVerifiedMarketPrice(unverified)).toThrow(
        expect.objectContaining({ status: 503, code: 'market_price_unverified', retryable: true }),
      );
    }
  });

  test('recognizes a complete chain quote without treating missing fields as a verified default', () => {
    expect(hasMarketPriceCents({ buy_price: '80', sell_price: '75' })).toBe(true);
    expect(hasMarketPriceCents({ buyPrice: 80, sellPrice: 75 })).toBe(true);
    expect(hasMarketPriceCents({ buy_price: '80' })).toBe(false);
    expect(hasMarketPriceCents({ sell_price: 'not-a-number' })).toBe(false);
  });
});
