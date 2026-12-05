jest.mock('axios');
jest.mock('../config', () => ({
  config: {
    chain: {
      rest: 'http://chain.test',
      prefix: 'mall',
    },
  },
}));
jest.mock('../utils/circuitBreaker', () => ({
  createBlockchainBreaker: () => ({ execute: (fn) => fn() }),
}));
jest.mock('../services/cacheService', () => ({
  getCacheService: jest.fn(),
  CacheService: {
    Keys: { marketPrice: () => 'market_price' },
    TTL: { SHORT: 30 },
  },
}));

const axios = require('axios');
const { getCacheService } = require('../services/cacheService');
const { getMarketPrice } = require('../services/mallcoinService');

const cache = {
  get: jest.fn(),
  set: jest.fn(),
  del: jest.fn(),
};

beforeEach(() => {
  jest.clearAllMocks();
  cache.get.mockResolvedValue(null);
  cache.set.mockResolvedValue(true);
  cache.del.mockResolvedValue(true);
  getCacheService.mockReturnValue(cache);
  axios.get.mockReset();
});

describe('mallcoinService market-price provenance', () => {
  test('returns a complete chain quote as verified on-chain data and caches it', async () => {
    axios.get.mockResolvedValue({
      data: {
        market_price: { buy_price: '70', sell_price: '65' },
        activity_metrics: {
          engagement_score: 400,
          price_impact_multiplier: -50,
        },
      },
    });

    const result = await getMarketPrice();

    expect(result).toMatchObject({
      buyPriceKes: 0.7,
      sellPriceKes: 0.65,
      midPriceKes: 0.675,
      fallback: false,
      source: 'onchain',
      engagementScore: 400,
      priceImpactMultiplier: -50,
      raw: { buy_price: 70, sell_price: 65 },
    });
    expect(cache.set).toHaveBeenCalledWith('market_price', result, 30);
  });

  test('normalizes a legacy below-floor chain quote without losing verified provenance', async () => {
    axios.get.mockResolvedValue({
      data: { market_price: { buy_price: '11', sell_price: '10' } },
    });

    const result = await getMarketPrice();

    expect(result).toMatchObject({
      buyPriceKes: 0.62,
      sellPriceKes: 0.58,
      midPriceKes: 0.6,
      fallback: false,
      source: 'onchain',
      raw: { buy_price: 62, sell_price: 58 },
    });
  });

  test('reuses a verified cached quote without another chain request', async () => {
    cache.get.mockResolvedValue({
      buyPriceKes: 0.7,
      sellPriceKes: 0.65,
      midPriceKes: 0.675,
      fallback: false,
      source: 'onchain',
    });

    const result = await getMarketPrice();

    expect(result.source).toBe('onchain');
    expect(result.midPriceKes).toBe(0.675);
    expect(axios.get).not.toHaveBeenCalled();
    expect(cache.del).not.toHaveBeenCalled();
  });

  test('evicts a provenance-less legacy cache entry and refetches from chain', async () => {
    cache.get.mockResolvedValue({
      buyPriceKes: 0.7,
      sellPriceKes: 0.65,
      midPriceKes: 0.675,
    });
    axios.get.mockResolvedValue({
      data: { market_price: { buy_price: '70', sell_price: '65' } },
    });

    const result = await getMarketPrice();

    expect(cache.del).toHaveBeenCalledWith('market_price');
    expect(axios.get).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ fallback: false, source: 'onchain' });
  });

  test('returns cached fallback data as fallback rather than chain data', async () => {
    cache.get.mockResolvedValue({
      buyPriceKes: 0.62,
      sellPriceKes: 0.58,
      midPriceKes: 0.6,
      fallback: true,
      source: 'fallback',
    });

    const result = await getMarketPrice();

    expect(result).toMatchObject({ fallback: true, source: 'fallback' });
    expect(axios.get).not.toHaveBeenCalled();
  });

  test('treats an incomplete successful response as a fallback, not a verified quote', async () => {
    axios.get.mockResolvedValue({
      data: { market_price: { buy_price: '70' } },
    });

    const result = await getMarketPrice();

    expect(result).toMatchObject({
      buyPriceKes: 0.62,
      sellPriceKes: 0.58,
      fallback: true,
      source: 'fallback',
    });
    expect(cache.set).toHaveBeenCalledWith('market_price', result, 30);
  });

  test('labels a chain read failure as fallback data', async () => {
    axios.get.mockRejectedValue(new Error('chain unavailable'));

    const result = await getMarketPrice();

    expect(result).toMatchObject({ fallback: true, source: 'fallback' });
  });
});
