// GET /api/economy/track is the economics screen's single read: supply,
// emissions, the liquidity pool and ALL money Mallchain has ever received.
// Since the pool became a net-margin ledger, the two views answer different
// questions and must not be confused — `liquidityPool` is what can back a
// cash-out (badge fees excluded), `receipts` is everything that has ever come
// in (badges included). And an unreadable ledger has to show up as
// "unavailable", never as a pool of zero.
const request = require('supertest');
const express = require('express');

jest.mock('axios');
jest.mock('../utils/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
jest.mock('../services/mallcoinService', () => ({
  getMarketPrice: jest.fn().mockResolvedValue({ buyPriceKes: 0.62, sellPriceKes: 0.58 }),
}));
jest.mock('../services/poolReserveService', () => {
  const actual = jest.requireActual('../services/poolReserveService');
  return { ...actual, getPoolReserveState: jest.fn(), getAllTimeReceipts: jest.fn() };
});

const axios = require('axios');
const poolReserveService = require('../services/poolReserveService');
const economyRouter = require('../routes/economy');

const POOL_STATE = {
  ...poolReserveService._derivePoolState({
    mlcnsInflowKes: 80000,
    mlcnsInflowMlcns: 129032,
    mlcnsInflowCount: 210,
    mallpointsInflowKes: 20000,
    mallpointsInflowCount: 96,
    settledOutflowKes: 40000,
    settledOutflowMlcns: 64516,
    settledOutflowCount: 33,
    committedOutflowKes: 10000,
    committedOutflowCount: 4,
  }),
};

const RECEIPTS = {
  totalKes: 115000,
  mallcoinPurchaseKes: 80000,
  mallpointsPurchaseKes: 20000,
  badgePurchaseKes: 15000,
  badgePurchaseCount: 12,
  paidOutKes: 40000,
  netHeldKes: 75000,
  poolInflowKes: 100000,
  badgeExcludedFromPool: true,
  percent: { mallcoinOfTotal: 69.57, mallpointsOfTotal: 17.39, badgeOfTotal: 13.04, paidOutOfTotal: 34.78 },
};

// The chain reads this route makes: the paginated wallet list and the emission
// state. Anything else is a call the route should no longer be making.
function mockChainReads({ bankBalances = null } = {}) {
  axios.get.mockImplementation(async (url) => {
    if (url.includes('/wallet_balance')) {
      return {
        data: {
          wallet_balance: [
            { address: 'mall1a', balance: '62000000000' }, // 62,000 MLCNS
            { address: 'mall1b', balance: '38000000000' },
          ],
        },
      };
    }
    if (url.includes('/emission_state')) {
      return {
        data: {
          emission_state: {
            emitted_total: '1000000000',
            burned_total: '41000000',
            circulating: '160034000000000',
          },
        },
      };
    }
    if (url.includes('/cosmos/bank/v1beta1/balances/')) {
      if (!bankBalances) throw new Error('no bank route');
      return { data: { balances: bankBalances } };
    }
    throw new Error(`unexpected REST call: ${url}`);
  });
}

let app;
beforeAll(() => {
  app = express();
  app.use('/api/economy', economyRouter);
});

beforeEach(() => {
  jest.clearAllMocks();
  poolReserveService.getPoolReserveState.mockResolvedValue(POOL_STATE);
  poolReserveService.getAllTimeReceipts.mockResolvedValue(RECEIPTS);
  mockChainReads();
});

describe('GET /api/economy/track', () => {
  test('shows the pool net of payouts, with the gross figure alongside it', async () => {
    const res = await request(app).get('/api/economy/track');

    expect(res.status).toBe(200);
    expect(res.body.liquidityPool).toMatchObject({
      name: 'MLCN/KES',
      // NET: 100,000 in, 40,000 paid out.
      reserve1: 60000,
      tvlKes: 60000,
      // GROSS: what the direct-buy lock and the pool cap are measured against.
      reserve1Gross: 100000,
      mallcoinInflowKes: 80000,
      mallpointsInflowKes: 20000,
      paidOutKes: 40000,
      committedPayoutsKes: 10000,
      reserveFloorPct: 20,
      reserveFloorKes: 20000,
      drawableKes: 30000,
      badgeExcludedFromPool: true,
    });
    expect(res.body.liquidityPoolKes).toBe(60000);
  });

  test('every pool relationship is stated as a percentage for the screen to render', async () => {
    const res = await request(app).get('/api/economy/track');

    expect(res.body.liquidityPool.percent).toMatchObject({
      ofInflowPaidOut: 40,
      ofInflowDrawable: 30,
      utilization: 50,
    });
  });

  test('reports all money Mallchain has received separately, badges included', async () => {
    const res = await request(app).get('/api/economy/track');

    expect(res.body.receipts).toMatchObject({
      totalKes: 115000,
      badgePurchaseKes: 15000,
      poolInflowKes: 100000,
      badgeExcludedFromPool: true,
    });
    // The pool number is the badge-excluded subset, so the two can never be
    // quietly the same figure.
    expect(res.body.liquidityPool.reserve1Gross).toBe(100000);
    expect(res.body.receipts.totalKes).toBe(115000);
  });

  test('reads the pool ledger instead of calling its own HTTP endpoint', async () => {
    // The old implementation self-HTTP'd /api/liquidity/pools, which cost a
    // request against this server's own rate limiter and could only show the
    // gross figure.
    const res = await request(app).get('/api/economy/track');
    expect(res.status).toBe(200);

    const urls = axios.get.mock.calls.map(([url]) => url);
    expect(urls.some((u) => u.includes('/api/liquidity'))).toBe(false);
    expect(poolReserveService.getPoolReserveState).toHaveBeenCalled();
    expect(poolReserveService.getAllTimeReceipts).toHaveBeenCalled();
  });

  test('an unreadable ledger is reported as unavailable, not as an empty pool', async () => {
    delete process.env.POOL_ACCOUNT_ADDRESS;
    poolReserveService.getPoolReserveState.mockRejectedValue(new Error('mongo down'));

    const res = await request(app).get('/api/economy/track');

    expect(res.status).toBe(200);
    expect(res.body.poolUnavailable).toBe(true);
    expect(res.body.receipts).toBeNull();
    // No fabricated zero: the screen has to be able to say "unknown".
    expect(res.body.liquidityPool).toBeNull();
    expect(res.body.liquidityPoolKes).toBe(0);
  });

  test('with no ledger, a configured pool wallet is still a real reserve figure', async () => {
    process.env.POOL_ACCOUNT_ADDRESS = 'mall1poolwallet';
    poolReserveService.getPoolReserveState.mockRejectedValue(new Error('mongo down'));
    mockChainReads({ bankBalances: [{ denom: 'mlcoin', amount: '500000000000' }, { denom: 'umal', amount: '250000000' }] });

    const res = await request(app).get('/api/economy/track');

    expect(res.body.poolUnavailable).toBe(true);
    expect(res.body.liquidityPool).toMatchObject({
      source: 'pool-wallet-bank-balances',
      reserve0: 500000,
      reserve1: 250,
    });
    // 500,000 MLCNS at KES 0.62 plus 250 KES.
    expect(res.body.liquidityPoolKes).toBe(310250);
    delete process.env.POOL_ACCOUNT_ADDRESS;
  });

  test('supply and emissions still come from the chain', async () => {
    const res = await request(app).get('/api/economy/track');

    expect(res.body.heldByWallets).toBe(100000); // 62,000 + 38,000
    expect(res.body.totalWallets).toBe(2);
    // The chain reports emitted_total / burned_total / circulating in BASE
    // units (1e6 per MLCNS), the same denomination as wallet balances. The
    // progress bar uses circulating/totalSupply; emittedTotal remains a
    // separately labelled monthly counter.
    expect(res.body.burnedTotal).toBe(41);
    expect(res.body.emittedTotal).toBe(1000);
    expect(res.body.circulating).toBe(160034000);
    expect(res.body.heldPercent).toMatch(/\d+\.\d\d/);
    expect(res.body.unclaimedOnChain).toBeCloseTo(res.body.totalSupply - 100000, 0);
  });

  test('the circulating/totalSupply ratio the bar renders stays a real percentage', async () => {
    const res = await request(app).get('/api/economy/track');

    const circulatingPercent = (res.body.circulating / res.body.totalSupply) * 100;
    expect(circulatingPercent).toBeCloseTo(23.89, 2);
    // Read raw, the same fixture is 160,034,000,000,000 against a 670,000,000
    // display-unit supply. Spelled out so nobody "fixes" this by dropping the
    // /1e6 and calling the display-unit totals a regression.
    const baseUnitPercent = (160034000000000 / res.body.totalSupply) * 100;
    expect(baseUnitPercent).toBeGreaterThan(100);
  });
});

// The other half of the economics screen reads /state, whose emission block is
// what powers "remaining in schedule" and "months left". The chain's ceiling
// minus circulating supply is the issuable headroom; EmittedTotal is a monthly
// counter and cannot be subtracted from the lifetime supply.
describe('GET /api/economy/state', () => {
  test('emits the emission schedule figures in display units so the countdown works', async () => {
    const res = await request(app).get('/api/economy/state');

    expect(res.status).toBe(200);
    expect(res.body.emission.emittedTotal).toBe(1000);
    expect(res.body.emission.burnedTotal).toBe(41);

    // TOTAL_AVAILABLE is 670,000,000 display units and this fixture reports
    // 160,034,000 circulating, leaving 509,966,000 issuable. Phase 1 caps at
    // 3,000,000 a month.
    expect(res.body.emission.remainingInSchedule).toBe(509966000);
    expect(res.body.emission.monthsRemaining).toBe(Math.ceil(509966000 / 3000000));
    expect(res.body.emission.monthsRemaining).toBeGreaterThan(0);

    // burn_rate_bps is a ratio, not a coin amount — must NOT be converted.
    // The fixture omits it, so the route's 100 bps default is what comes back.
    expect(res.body.emission.burnRatePercent).toBe('1.0');
  });
});
