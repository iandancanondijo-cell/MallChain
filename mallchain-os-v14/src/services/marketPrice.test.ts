import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  INITIAL_BUY_PRICE_CENTS,
  INITIAL_SELL_PRICE_CENTS,
  MAX_BUY_PRICE_CENTS,
  MAX_SELL_PRICE_CENTS,
  marketPriceFromCents,
  normalizeBuyPriceKes,
  normalizeMarketPrices,
  normalizeSellPriceKes,
} from './marketPrice';
import { api } from './api';
import { economyApi } from './economyApi';
import { buyApi } from './buyApi';
import { fetchMarketPrice } from './marketPriceApi';

vi.mock('./api', () => ({
  api: { get: vi.fn(), post: vi.fn() },
}));

const get = vi.mocked(api.get);

beforeEach(() => {
  get.mockReset();
});

describe('marketPrice', () => {
  test('keeps the canonical floors and preserved ceilings in KES cents', () => {
    expect([INITIAL_BUY_PRICE_CENTS, INITIAL_SELL_PRICE_CENTS, MAX_BUY_PRICE_CENTS, MAX_SELL_PRICE_CENTS])
      .toEqual([62, 58, 93, 87]);
  });

  test('retains in-band buy/sell and recomputes mid instead of trusting the server', () => {
    expect(normalizeMarketPrices({ buyPriceKes: 0.72, sellPriceKes: 0.7, midPriceKes: 9.99 }))
      .toEqual({ buyPriceKes: 0.72, sellPriceKes: 0.7, midPriceKes: 0.71 });
  });

  test('clamps quotes below their floors', () => {
    expect(normalizeMarketPrices({ buyPriceKes: 0.1, sellPriceKes: -1, midPriceKes: 0 }))
      .toEqual({ buyPriceKes: 0.62, sellPriceKes: 0.58, midPriceKes: 0.6 });
  });

  test('clamps quotes above their preserved ceilings', () => {
    expect(normalizeMarketPrices({ buyPriceKes: 1.36, sellPriceKes: 1.3, midPriceKes: 1.33 }))
      .toEqual({ buyPriceKes: 0.93, sellPriceKes: 0.87, midPriceKes: 0.9 });
  });

  test.each([undefined, null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '0.7'])(
    'uses the corresponding initial floor for invalid value %s',
    (value) => {
      expect(normalizeMarketPrices({ buyPriceKes: value, sellPriceKes: value }))
        .toEqual({ buyPriceKes: 0.62, sellPriceKes: 0.58, midPriceKes: 0.6 });
    },
  );

  test('fills a missing buy without discarding an in-band sell', () => {
    expect(normalizeMarketPrices({ sellPriceKes: 0.8, midPriceKes: 0.8 }))
      .toEqual({ buyPriceKes: 0.62, sellPriceKes: 0.8, midPriceKes: 0.71 });
  });

  test('fills a missing sell without discarding an in-band buy', () => {
    expect(normalizeMarketPrices({ buyPriceKes: 0.8 }))
      .toEqual({ buyPriceKes: 0.8, sellPriceKes: 0.58, midPriceKes: 0.69 });
  });

  test('normalizes an absent market to the canonical initial quote', () => {
    expect(normalizeMarketPrices()).toEqual({ buyPriceKes: 0.62, sellPriceKes: 0.58, midPriceKes: 0.6 });
    expect(normalizeBuyPriceKes(Number.MAX_VALUE)).toBe(0.93);
    expect(normalizeSellPriceKes(Number.MAX_VALUE)).toBe(0.87);
  });

  test('converts raw chain cents before applying the quote band', () => {
    expect(marketPriceFromCents({ buy_price: 11, sell_price: 10 }))
      .toEqual({ buyPriceKes: 0.62, sellPriceKes: 0.58, midPriceKes: 0.6 });
    expect(marketPriceFromCents({ buyPrice: '150', sellPrice: '160' }))
      .toEqual({ buyPriceKes: 0.93, sellPriceKes: 0.87, midPriceKes: 0.9 });
  });
});

describe('price API boundaries', () => {
  test('economy state normalizes market and top-level/user mid quotes', async () => {
    get.mockResolvedValue({
      ok: true,
      data: {
        mlcnsPriceKes: 9.99,
        market: { buyPriceKes: 1.36, sellPriceKes: 0.1, midPriceKes: 9.99, fallback: false },
        user: { mlcnsPriceKes: 9.99 },
      },
    } as never);

    const res = await economyApi.getState();

    expect(get).toHaveBeenCalledWith('/api/economy/state');
    expect(res.data?.market.buyPriceKes).toBe(0.93);
    expect(res.data?.market.sellPriceKes).toBe(0.58);
    expect(res.data?.market.midPriceKes).toBeCloseTo(0.755);
    expect(res.data?.market.fallback).toBe(false);
    expect(res.data?.mlcnsPriceKes).toBeCloseTo(0.755);
    expect(res.data?.user?.mlcnsPriceKes).toBeCloseTo(0.755);
  });

  test('buy config normalizes each rate independently', async () => {
    get.mockResolvedValue({
      ok: true,
      data: { rates: { buyPriceKes: 0.1, sellPriceKes: 1.3 } },
    } as never);

    const res = await buyApi.getConfig();

    expect(get).toHaveBeenCalledWith('/api/buy/config');
    expect(res.data?.rates).toEqual({ buyPriceKes: 0.62, sellPriceKes: 0.87, fallback: false, source: 'unknown' });
  });

  test('buy config uses initial floors for invalid and missing rates', async () => {
    get.mockResolvedValue({
      ok: true,
      data: { rates: { buyPriceKes: Number.NaN } },
    } as never);

    const res = await buyApi.getConfig();

    expect(res.data?.rates).toEqual({ buyPriceKes: 0.62, sellPriceKes: 0.58, fallback: false, source: 'unknown' });
  });

  test('wallet holdings normalize their valuation and retain fallback provenance', async () => {
    get.mockResolvedValue({
      ok: true,
      data: {
        mlcns: 10,
        mallpoints: 3,
        mlcnsPriceKes: 9.99,
        estimatedKesValue: 999,
        market: { buyPriceKes: 0.1, sellPriceKes: 0.58, midPriceKes: 0.34, fallback: true },
      },
    } as never);

    const res = await economyApi.getUserHoldings('mall1buyer');

    expect(res.data?.mlcnsPriceKes).toBe(0.62);
    expect(res.data?.estimatedKesValue).toBe(12.2);
    expect(res.data?.market?.fallback).toBe(true);
  });

  test('sell preview keeps the bounded rate and payout estimate consistent', async () => {
    get.mockResolvedValue({ ok: true, data: { amount: 10, sellPriceKes: 1.3, estimatedKes: 13, source: 'onchain' } } as never);

    const res = await buyApi.sellPreview(10, 'mall1buyer');

    expect(get).toHaveBeenCalledWith('/api/buy/sell/preview', { amount: 10, sellerAddress: 'mall1buyer' });
    expect(res.data?.sellPriceKes).toBe(0.87);
    expect(res.data?.estimatedKes).toBe(8.7);
    expect(res.data?.source).toBe('onchain');
  });

  test('market history normalizes only the current decimal quote, never recorded samples', async () => {
    const history = [{ ts: 1, mid: 0.11, buy: 0.12, sell: 0.1 }];
    get.mockResolvedValue({
      ok: true,
      data: { market_price: { buy_price: 0.11, sell_price: 0.1, mid: 0.105 }, history },
    } as never);

    const res = await fetchMarketPrice({ window: '7d' });

    expect(res?.market_price).toMatchObject({ buy_price: 0.62, sell_price: 0.58, mid: 0.6 });
    expect(res?.history).toBe(history);
    expect(res?.history?.[0].mid).toBe(0.11);
  });

  test('market history preserves a valid in-band decimal quote instead of dividing it by 100', async () => {
    get.mockResolvedValue({
      ok: true,
      data: { market_price: { buy_price: 0.72, sell_price: 0.7, mid: 9.99 }, history: [] },
    } as never);

    const res = await fetchMarketPrice();

    expect(res?.market_price).toMatchObject({ buy_price: 0.72, sell_price: 0.7, mid: 0.71 });
  });
});
