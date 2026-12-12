/**
 * The emission figures the economics screens publish, and where each one came
 * from.
 *
 * `x/mlcoin` enforces the schedule; `routes/economy.js` is only ever allowed to
 * read it. That sounds trivial until the reader re-implements the formula —
 * which it did, in three separate ways, all of them silent:
 *
 *   • it counted months from a hardcoded launch date while the chain counts
 *     from `EmissionMonthAnchor`, so the two could name different phases;
 *   • its phase table stopped at 187,500/month while the chain keeps halving,
 *     so from month 181 the published cap was exactly double the enforced one;
 *   • it divided the monthly cap by 30 instead of the month's real length.
 *
 * And the one that mattered most: `remainingInSchedule` was
 * `415,500,000 − EmittedTotal`, where `EmittedTotal` is reset to 0 on every
 * month roll. A monthly counter was being subtracted from a lifetime budget, so
 * "months left in the schedule" was a number with no referent, and the supply
 * bar drew itself from the same figure.
 *
 * What these tests pin: the readers match the chain's own arithmetic, the chain
 * wins whenever it returned readable state, the fallback announces itself
 * instead of posing as a reading, and a figure this process cannot know is
 * `null` rather than a plausible guess.
 */
const request = require('supertest');
const express = require('express');

jest.mock('axios');
jest.mock('../utils/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
jest.mock('../services/mallcoinService', () => ({
  getMarketPrice: jest.fn().mockResolvedValue({ buyPriceKes: 0.62, sellPriceKes: 0.58 }),
}));
jest.mock('../services/conversionRateOracle', () => ({
  getDynamicConversionRate: jest.fn().mockRejectedValue(new Error('oracle off')),
}));
// /track also reads the pool ledger, which is a Mongo aggregate. This file is
// about the emission figures, so the pool is stubbed rather than waited on —
// unstubbed, every /track test spends its timeout on a database that is not
// running in this process.
jest.mock('../services/poolReserveService', () => ({
  getPoolReserveState: jest.fn().mockResolvedValue({
    inflowKes: 100000, outflowKes: 40000, committedKes: 10000, availableKes: 60000,
    drawableKes: 30000, reserveFloorPct: 20, reserveFloorKes: 20000, percent: {},
    inflowMlcns: 129032, mallcoinInflowKes: 80000, mallpointsInflowKes: 20000,
    computedAt: '2026-11-17T00:00:00.000Z',
  }),
  getAllTimeReceipts: jest.fn().mockResolvedValue({ totalKes: 115000 }),
}));

const axios = require('axios');
const economyRouter = require('../routes/economy');
const {
  emissionFacts,
  monthlyFromSchedule,
  phaseFromMonth,
  daysInMonth,
  toMlcnFromCap,
  scheduleTable,
} = economyRouter._internals;

const MICRO = 1_000_000;

describe('the schedule, read the way the chain writes it', () => {
  test('halves every 36 months and keeps halving past the fifth phase', () => {
    expect(monthlyFromSchedule(1)).toBe(3_000_000);
    expect(monthlyFromSchedule(36)).toBe(3_000_000);
    expect(monthlyFromSchedule(37)).toBe(1_500_000);
    expect(monthlyFromSchedule(73)).toBe(750_000);
    expect(monthlyFromSchedule(109)).toBe(375_000);
    expect(monthlyFromSchedule(145)).toBe(187_500);
    // The row the old five-entry lookup table could not express: it returned
    // 187,500 forever, so from here on the published cap was double the one
    // MintToWallet enforces.
    expect(monthlyFromSchedule(181)).toBe(93_750);
    expect(monthlyFromSchedule(217)).toBe(46_875);
  });

  test('month 0 and a missing month read as month 1, not as a negative shift', () => {
    // `>> -1` in Go is undefined behaviour and in JS it wraps; the chain guards
    // month 0, and so does the reader.
    expect(monthlyFromSchedule(0)).toBe(3_000_000);
    expect(monthlyFromSchedule(null)).toBe(3_000_000);
    expect(phaseFromMonth(0)).toBe(1);
  });

  test('the phase index is 1-based and steps exactly on the 36-month boundary', () => {
    expect(phaseFromMonth(36)).toBe(1);
    expect(phaseFromMonth(37)).toBe(2);
    expect(phaseFromMonth(181)).toBe(6);
  });

  test('the day count is the month’s real length, leap February included', () => {
    expect(daysInMonth(new Date(Date.UTC(2026, 10, 17)))).toBe(30);   // November
    expect(daysInMonth(new Date(Date.UTC(2026, 11, 1)))).toBe(31);    // December
    expect(daysInMonth(new Date(Date.UTC(2026, 1, 1)))).toBe(28);     // February, not a leap year
    expect(daysInMonth(new Date(Date.UTC(2028, 1, 1)))).toBe(29);     // February 2028, leap
  });

  test('the published table is generated from that formula, so it cannot go stale', () => {
    const rows = scheduleTable(6);
    expect(rows[0]).toMatchObject({ phase: 1, months: '1-36', monthly: '3,000,000' });
    expect(rows[4]).toMatchObject({ phase: 5, months: '145-180', monthly: '187,500' });
    // Phase 6 exists now: the old literal list ended at 5 and labelled it "145+",
    // which is the wrong months as soon as the schedule moves past it.
    expect(rows[5]).toMatchObject({ phase: 6, months: '181+', monthly: '93,750' });
    expect(rows[0].cumulative).toBe('108,000,000');
  });
});

describe('which denomination the chain’s caps are in', () => {
  test('a cap above the schedule’s own ceiling is base units', () => {
    expect(toMlcnFromCap(3_000_000 * MICRO)).toBe(3_000_000);
    expect(toMlcnFromCap('1500000000000')).toBe(1_500_000);
  });

  test('a cap at or below it is display units — the binary deployed today', () => {
    // Pre-fix `EmissionState` stored MonthlyCap = 3,000,000 meaning MLCNS. Blind
    // division by 1e6 there is how the screens got a "3 MLCNS a month" cap, and
    // it is the failure mode a reader must not have.
    expect(toMlcnFromCap(3_000_000)).toBe(3_000_000);
    expect(toMlcnFromCap(100_000)).toBe(100_000);
  });

  test('absent or zero caps are null, never a free 0', () => {
    expect(toMlcnFromCap(null)).toBeNull();
    expect(toMlcnFromCap(0)).toBeNull();
    expect(toMlcnFromCap('')).toBeNull();
    expect(toMlcnFromCap('not a number')).toBeNull();
  });
});

describe('emissionFacts with a node that answered', () => {
  // A post-fix emission_state, as the rebuilt binary stores it: caps in base
  // units, month counted from the chain's own anchor.
  const postFix = {
    total_supply: '670000000000000',
    circulating: '160034000000000',
    monthly_cap: '1500000000000',
    daily_limit: '48387000000',
    current_month: '40',
    current_day: '17',
    emitted_total: '120000000000',
    burned_total: '41000000',
    burn_rate_bps: '100',
  };

  test('the chain’s own figures win, and say they came from the chain', () => {
    const facts = emissionFacts(postFix, new Date(Date.UTC(2026, 10, 17)));
    expect(facts.basis).toBe('chain');
    expect(facts.unavailableReason).toBeNull();
    expect(facts.month).toBe(40);
    expect(facts.monthSource).toBe('chain anchor');
    // Month 40 is phase 2, so the chain's cap and the derived schedule agree —
    // which is the state the reconciliation below can actually certify.
    expect(facts.phase).toBe(2);
    expect(facts.monthlyCapMlcn).toBe(1_500_000);
    expect(facts.capsDisagree).toBe(false);
    expect(facts.totalSupplyMlcn).toBe(670_000_000);
    expect(facts.circulatingMlcn).toBe(160_034_000);
    expect(facts.emittedThisMonthMlcn).toBe(120_000);
    expect(facts.burnedLifetimeMlcn).toBe(41);
    expect(facts.burnRateBps).toBe(100);
  });

  test('the daily limit is the chain’s, not the monthly cap over 30', () => {
    const facts = emissionFacts(postFix, new Date(Date.UTC(2026, 10, 17)));
    expect(facts.dailyLimitMlcn).toBe(48_387);
    // 1,500,000 / 30 would say 50,000 — 3.3% more than the chain will mint in a
    // 31-day month and the reason the old arithmetic was wrong in both
    // directions depending on which month it ran in.
    expect(facts.dailyLimitMlcn).toBeLessThan(50_000);
  });

  test('what is left to issue is the ceiling minus circulation, not a budget minus this month', () => {
    const facts = emissionFacts(postFix, new Date(Date.UTC(2026, 10, 17)));
    expect(facts.issuableHeadroomMlcn).toBe(670_000_000 - 160_034_000);
    expect(facts.issuableHeadroomMlcn / facts.monthlyCapMlcn).toBeCloseTo(339.98, 2);
  });

  test('a pre-fix node reporting display-unit caps still yields the right cap', () => {
    const preFix = {
      ...postFix,
      monthly_cap: '1500000',
      daily_limit: '48387',
      // Supply was always base units, even in the pre-fix binary.
      circulating: '160034000000000',
    };
    const facts = emissionFacts(preFix, new Date(Date.UTC(2026, 10, 17)));
    expect(facts.monthlyCapMlcn).toBe(1_500_000);
    expect(facts.dailyLimitMlcn).toBe(48_387);
  });

  test('a cap that disagrees with the chain’s own month is reported, not hidden', () => {
    // e.g. the tick has not run since November rolled over: current_month is 40
    // but MonthlyCap is still the phase-1 figure.
    const stale = { ...postFix, monthly_cap: '3000000000000' };
    const facts = emissionFacts(stale, new Date(Date.UTC(2026, 10, 17)));
    expect(facts.capsDisagree).toBe(true);
    expect(facts.scheduleExpectedMonthlyMlcn).toBe(1_500_000);
    // The chain's stored value is still what MintToWallet enforces, so it stays
    // on screen — with the disagreement published beside it.
    expect(facts.monthlyCapMlcn).toBe(3_000_000);
  });

  test('a stale pre-fix display cap is not reinterpreted as a late-phase base cap', () => {
    // Month 40 expects 1.5M, but an old node can still hold phase 1's 3M in
    // DISPLAY units. Reading 3,000,000 as 3 base-unit MLCNS would replace one
    // honest stale-cap warning with a wildly wrong phase-21 cap.
    const stalePreFix = {
      ...postFix,
      monthly_cap: '3000000',
      daily_limit: '100000',
    };
    const facts = emissionFacts(stalePreFix, new Date(Date.UTC(2026, 10, 17)));
    expect(facts.monthlyCapMlcn).toBe(3_000_000);
    expect(facts.dailyLimitMlcn).toBe(100_000);
    expect(facts.capsDisagree).toBe(true);
  });

  test('late-phase base-unit caps are not mistaken for display units', () => {
    // Month 721 is phase 21: 3,000,000 >> 20 floors to 2 MLCNS/month. Its
    // base-unit cap is below the old 3,000,000 display-unit ceiling, so
    // magnitude alone reads it as 2 million MLCNS. The chain's month
    // disambiguates the scale.
    const month = 721;
    const monthly = monthlyFromSchedule(month);
    const daily = Math.floor(monthly / 30);
    const facts = emissionFacts({
      ...postFix,
      current_month: String(month),
      monthly_cap: String(monthly * MICRO),
      daily_limit: String(daily * MICRO),
    }, new Date(Date.UTC(2026, 10, 17)));
    expect(facts.monthlyCapMlcn).toBe(monthly);
    expect(facts.dailyLimitMlcn).toBe(daily);
    expect(facts.capsDisagree).toBe(false);
  });

  test('uint64s that arrive as strings, and a gateway that camelCases them, both read', () => {
    const camel = {
      totalSupply: 670_000_000 * MICRO,
      circulating: 160_000_000 * MICRO,
      monthlyCap: 3_000_000 * MICRO,
      dailyLimit: 96_774 * MICRO,
      currentMonth: 1,
      emittedTotal: 0,
      burnedTotal: 0,
      burnRateBps: 100,
    };
    const facts = emissionFacts(camel, new Date(Date.UTC(2026, 10, 17)));
    expect(facts.monthlyCapMlcn).toBe(3_000_000);
    expect(facts.dailyLimitMlcn).toBe(96_774);
    // A January cap is monthly/31 truncated, exactly as end_blocker computes it.
    expect(Math.floor(monthlyFromSchedule(1) / daysInMonth(new Date(Date.UTC(2026, 0, 1))))).toBe(96_774);
  });
});

describe('emissionFacts with a node that did not answer', () => {
  test('the fallback labels itself and keeps the figures it can derive', () => {
    const facts = emissionFacts(null, new Date(Date.UTC(2026, 10, 17)), 'connect ECONNREFUSED 127.0.0.1:1317');
    expect(facts.basis).toBe('schedule');
    expect(facts.unavailableReason).toMatch(/ECONNREFUSED/);
    expect(facts.monthSource).toBe('calendar since launch');
    expect(facts.monthlyCapMlcn).toBe(3_000_000);   // month 11 of 2026 is still phase 1
    expect(facts.dailyLimitMlcn).toBe(100_000);     // 3,000,000 / 30 days in November
    expect(facts.phase).toBe(1);
  });

  test('a lifetime figure is null rather than a number this process cannot know', () => {
    const facts = emissionFacts(null, new Date(Date.UTC(2026, 10, 17)), 'timeout of 3000ms exceeded');
    expect(facts.circulatingMlcn).toBeNull();
    expect(facts.issuableHeadroomMlcn).toBeNull();
    expect(facts.emittedThisMonthMlcn).toBeNull();
    expect(facts.burnedLifetimeMlcn).toBeNull();
    // The fallback supply is the published ceiling, and saying so is the point:
    // it is a constant, not a reading.
    expect(facts.totalSupplyMlcn).toBe(670_000_000);
  });

  test('an empty response is a schedule fallback, not a chain reading', () => {
    // `emission_state || data || null` can hand back {} on a gateway that found
    // no state. No chain figure was read, so the derived caps must not be
    // labelled as on-chain data.
    const facts = emissionFacts({}, new Date(Date.UTC(2026, 10, 17)));
    expect(facts.basis).toBe('schedule');
    expect(facts.monthlyCapMlcn).toBe(3_000_000);
    expect(facts.circulatingMlcn).toBeNull();
    expect(facts.issuableHeadroomMlcn).toBeNull();
  });

  test('an unrelated response body is not mistaken for EmissionState', () => {
    const facts = emissionFacts({ error: 'gateway unavailable' }, new Date(Date.UTC(2026, 10, 17)));
    expect(facts.basis).toBe('schedule');
    expect(facts.unavailableReason).toMatch(/no readable emission_state fields/);
    expect(facts.emittedThisMonthMlcn).toBeNull();
    expect(facts.burnedLifetimeMlcn).toBeNull();
  });

  test('a partial chain response keeps absent counters unknown, not zero', () => {
    const facts = emissionFacts({
      total_supply: String(670_000_000 * MICRO),
      circulating: String(160_034_000 * MICRO),
      current_month: '40',
    }, new Date(Date.UTC(2026, 10, 17)));
    expect(facts.basis).toBe('chain');
    expect(facts.circulatingMlcn).toBe(160_034_000);
    expect(facts.emittedThisMonthMlcn).toBeNull();
    expect(facts.burnedLifetimeMlcn).toBeNull();
  });
});

describe('GET /api/economy/state with the chain readable', () => {
  let app;
  beforeAll(() => {
    app = express();
    app.use('/api/economy', economyRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    axios.get.mockImplementation(async (url) => {
      if (url.includes('/emission_state')) {
        return {
          data: {
            emission_state: {
              total_supply: '670000000000000',
              circulating: '160034000000000',
              monthly_cap: '1500000000000',
              daily_limit: '48387000000',
              current_month: '40',
              emitted_total: '120000000000',
              burned_total: '41000000',
              burn_rate_bps: '100',
            },
          },
        };
      }
      if (url.includes('/wallet_balance')) {
        return { data: { wallet_balance: [{ address: 'mall1a', balance: '1000000' }] } };
      }
      throw new Error(`unexpected REST call: ${url}`);
    });
  });

  test('publishes the chain’s caps, the real month length, and where each figure came from', async () => {
    // Derived, not hardcoded: `daysInMonth` is the actual UTC calendar month, so
    // a literal here only passed in 30-day months. It was written as 30 and
    // failed on 2026-12-03 (a 31-day month), which is exactly the bug this
    // field exists to prevent — a fixed 30 understates the daily allowance.
    const now = new Date();
    const realMonthLength = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();

    const res = await request(app).get('/api/economy/state');
    expect(res.status).toBe(200);
    expect(res.body.emission).toMatchObject({
      currentMonth: 40,
      phase: 2,
      monthlyCap: 1_500_000,
      dailyLimit: 48_387,
      emittedTotal: 120_000,
      emittedTotalScope: 'this month',
      burnedTotal: 41,
      totalSupply: 670_000_000,
      circulating: 160_034_000,
      basis: 'chain',
      monthSource: 'chain anchor',
      daysInMonth: realMonthLength,
      capsDisagree: false,
    });
    expect(res.body.emission.remainingInSchedule).toBe(509_966_000);
    expect(res.body.emission.monthsRemaining).toBe(Math.ceil(509_966_000 / 1_500_000));
    // The bar can now be drawn from circulation against the ceiling — which is
    // what it always claimed to show.
    expect(res.body.emission.circulating / res.body.emission.totalSupply).toBeCloseTo(0.2389, 4);
  });

  test('the schedule table beside it says how far the halving goes', async () => {
    const res = await request(app).get('/api/economy/state');
    expect(res.body.schedule.phaseMonths).toBe(36);
    expect(res.body.schedule.phases).toHaveLength(6);
    expect(res.body.schedule.phases[5].months).toBe('181+');
    expect(res.body.schedule.beyondTable).toMatch(/keeps halving/);
  });

  test('a node that will not answer shows null countdowns and the reason', async () => {
    axios.get.mockImplementation(async (url) => {
      if (url.includes('/emission_state')) throw new Error('connect ECONNREFUSED 127.0.0.1:1317');
      if (url.includes('/wallet_balance')) throw new Error('connect ECONNREFUSED 127.0.0.1:1317');
      throw new Error(`unexpected REST call: ${url}`);
    });
    const res = await request(app).get('/api/economy/state');
    expect(res.status).toBe(200);
    expect(res.body.emission.basis).toBe('schedule');
    expect(res.body.emission.remainingInSchedule).toBeNull();
    expect(res.body.emission.monthsRemaining).toBeNull();
    expect(res.body.emission.circulating).toBeNull();
    expect(res.body.emission.unavailableReason).toMatch(/ECONNREFUSED/);
    // Still a usable screen: the caps are derivable from the schedule, so they
    // are published — with `basis` saying they are not a chain reading.
    expect(res.body.emission.monthlyCap).toBe(3_000_000);
  });

  test('burn_rate_bps stays a ratio and is never divided by the coin scale', async () => {
    const res = await request(app).get('/api/economy/state');
    expect(res.body.emission.burnRatePercent).toBe('1.0');
  });
});

describe('GET /api/economy/track with the chain readable', () => {
  let app;
  beforeAll(() => {
    app = express();
    app.use('/api/economy', economyRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    axios.get.mockImplementation(async (url) => {
      if (url.includes('/wallet_balance')) {
        return {
          data: {
            wallet_balance: [
              { address: 'mall1a', balance: '62000000000' },
              { address: 'mall1b', balance: '38000000000' },
            ],
          },
        };
      }
      if (url.includes('/emission_state')) {
        return {
          data: {
            emission_state: {
              total_supply: '670000000000000',
              circulating: '160034000000000',
              monthly_cap: '1500000000000',
              daily_limit: '48387000000',
              current_month: '40',
              emitted_total: '120000000000',
              burned_total: '41000000',
            },
          },
        };
      }
      throw new Error(`unexpected REST call: ${url}`);
    });
  });

  test('the supply bar is circulation, and the monthly counter says it is monthly', async () => {
    const res = await request(app).get('/api/economy/track');
    expect(res.status).toBe(200);
    expect(res.body.circulating).toBe(160_034_000);
    expect(res.body.emissionBasis).toBe('chain');
    expect(res.body.emittedTotal).toBe(120_000);
    expect(res.body.emittedTotalScope).toBe('this month');
    // 120,000 against 670,000,000 is 0.018% — a bar that used to be drawn from
    // this pair claimed "120k of 670m emitted", i.e. a month against a lifetime.
    expect((res.body.emittedTotal / res.body.totalSupply) * 100).toBeLessThan(0.02);
    expect((res.body.circulating / res.body.totalSupply) * 100).toBeCloseTo(23.89, 2);
  });

  test('totalSupply is the chain’s ceiling, and the held/unclaimed split uses it', async () => {
    const res = await request(app).get('/api/economy/track');
    expect(res.body.totalSupply).toBe(670_000_000);
    expect(res.body.heldByWallets).toBe(100_000);
    expect(res.body.unclaimedOnChain).toBe(670_000_000 - 100_000);
    expect(res.body.heldPercent).toBe('0.01');
  });

  test('an unreadable node leaves the constant ceiling but unknown figures stay null', async () => {
    axios.get.mockImplementation(async (url) => {
      if (url.includes('/wallet_balance')) return { data: { wallet_balance: [] } };
      throw new Error('node down');
    });
    const res = await request(app).get('/api/economy/track');
    expect(res.body.emissionBasis).toBe('schedule');
    expect(res.body.emissionUnavailableReason).toMatch(/node down/);
    expect(res.body.circulating).toBeNull();
    expect(res.body.totalSupply).toBe(670_000_000);
    expect(res.body.emittedTotal).toBeNull();
    expect(res.body.burnedTotal).toBeNull();
  });
});

describe('GET /api/economy/chain-state when the node is down', () => {
  let app;
  beforeAll(() => {
    app = express();
    app.use('/api/economy', economyRouter);
  });

  test('derives what it can and stops inventing a circulation figure', async () => {
    axios.get.mockImplementation(async () => { throw new Error('connect ECONNREFUSED'); });
    const res = await request(app).get('/api/economy/chain-state');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.emission_state).toBeNull();
    expect(res.body.basis).toMatch(/not a chain reading/);
    // The value this route used to hand back as `circulating: 415500000` — a
    // schedule budget wearing the name of a chain measurement.
    expect(res.body.fallback.circulating).toBeNull();
    expect(res.body.fallback.burned_total).toBeNull();
    expect(res.body.fallback.total_supply).toBe(670_000_000 * MICRO);
    expect(res.body.fallback.monthly_cap % MICRO).toBe(0);
    expect(res.body.fallback.current_month).toBeGreaterThanOrEqual(1);
  });
});
