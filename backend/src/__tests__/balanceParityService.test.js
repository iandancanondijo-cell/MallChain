/* eslint-env node */
/* global require, module, describe, test, expect, beforeEach, jest */
/**
 * Chain ↔ ledger parity (services/balanceParityService.js).
 *
 * The two checks this file runs are asserted separately, because they fail for
 * different reasons: the chain's own supply identity recomputed from the raw
 * store read, and the per-activity comparison against the backend's durable
 * journal. The second is where the structural asymmetry of the production flows
 * has to stay visible — a fiat buy is settled by MsgTransferMallcoin out of a
 * treasury wallet, so it never reaches the chain's `buy` bucket. If that row
 * ever became a DIRECT comparison, every purchase would report a false
 * imbalance; if the sell/burn/convert rows ever became ADVISORY, a real leak
 * would stop being a verdict. Both directions are pinned here.
 *
 * No database and no node: the pure halves are exported for exactly this, and
 * runParityCheck is exercised against a mocked chain read plus mock aggregates.
 */
jest.mock('../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

jest.mock('../services/chainPositionService', () => ({
  MLCNS_BASE_UNITS: 1_000_000,
  KES_CENTS_PER_KES: 100,
  getChainState: jest.fn(),
  invalidateChainState: jest.fn(),
}));

jest.mock('../services/poolReserveService', () => ({
  getPoolReserveState: jest.fn().mockResolvedValue({
    inflowKes: 1_000_000, outflowKes: 300_000, committedKes: 50_000,
    availableKes: 650_000, drawableKes: 520_000, reserveFloorPct: 20, percent: 65,
  }),
}));

const mockEmptyAgg = { mlcns: 0, kes: 0, count: 0 };
jest.mock('../models/MallcoinPurchase', () => ({ aggregate: jest.fn().mockResolvedValue([mockEmptyAgg]) }));
jest.mock('../models/WithdrawalRequest', () => ({ aggregate: jest.fn().mockResolvedValue([mockEmptyAgg]) }));
jest.mock('../models/MallcoinSale', () => ({ aggregate: jest.fn().mockResolvedValue([mockEmptyAgg]) }));
jest.mock('../models/LiquidityPoolActivity', () => ({ aggregate: jest.fn().mockResolvedValue([mockEmptyAgg]) }));
jest.mock('../models/ChainBalanceParity', () => ({
  replaceLatest: jest.fn().mockImplementation(async (report) => ({ ...report })),
  findLatest: jest.fn().mockResolvedValue(null),
  findRecent: jest.fn().mockResolvedValue([]),
}));

const parity = require('../services/balanceParityService');
const chainPositions = require('../services/chainPositionService');
const MallcoinPurchase = require('../models/MallcoinPurchase');
const WithdrawalRequest = require('../models/WithdrawalRequest');
const MallcoinSale = require('../models/MallcoinSale');
const LiquidityPoolActivity = require('../models/LiquidityPoolActivity');
const ChainBalanceParity = require('../models/ChainBalanceParity');

const BASE = chainPositions.MLCNS_BASE_UNITS;

/** Position entry as chainPositionService hands it over. */
function category(over = {}) {
  const window = {
    count: 0, mlcnBase: 0, mintedBase: 0, burnedBase: 0, kesInCents: 0, kesOutCents: 0,
    feesBase: 0, feesPaidBase: 0, bankMintedBase: 0,
  };
  return {
    recorded: true,
    lifetime: { ...window, ...(over.lifetime || {}) },
    month: { ...window, ...(over.month || {}) },
    day: { ...window, ...(over.day || {}) },
    monthIndex: over.monthIndex ?? 0,
    dayIndex: over.dayIndex ?? 0,
    windowResets: { month: 0, day: 0 },
  };
}

/**
 * A whole chain-state read, in base units. Anything not named is zero, so a
 * test that cares about one figure cannot be disturbed by another.
 */
function stateFixture(over = {}) {
  const {
    baselineCaptured = true,
    baselineCirculatingBase = 0,
    circulatingBase = 0,
    totalSupplyBase = 670_000_000 * BASE,
    categories = {},
    totals = {},
    populated = true,
    available = true,
    unavailableReason = null,
  } = over;

  const positions = {};
  for (const name of ['buy', 'sell', 'transfer', 'mint', 'convert', 'burn', 'fee', 'stake', 'unstake', 'reward', 'other']) {
    positions[name] = categories[name] ? category(categories[name]) : { ...category({ recorded: false }), recorded: false };
  }

  const window = {
    count: 0, mlcnBase: 0, mintedBase: 0, burnedBase: 0, kesInCents: 0, kesOutCents: 0,
    feesBase: 0, feesPaidBase: 0, bankMintedBase: 0, ...totals,
  };

  return {
    available,
    unavailableReason,
    height: 1234,
    fetchedAt: new Date().toISOString(),
    positions: {
      available, populated, reason: unavailableReason, unknown: [],
      positions,
      totals: { lifetime: window, month: { ...window }, day: { ...window } },
    },
    supplyBaseline: { available: true, captured: baselineCaptured, circulatingBase: baselineCirculatingBase, totalSupplyBase },
    conversionWindow: { available: true, published: true, badgeWindowOpen: false, allUsersWindowOpen: false },
    intervals: { available: true, intervals: null },
    emission: {
      available,
      circulatingBase: available ? circulatingBase : undefined,
      totalSupplyBase: available ? totalSupplyBase : undefined,
      circulating: available ? circulatingBase / BASE : undefined,
      totalSupply: available ? totalSupplyBase / BASE : undefined,
      emittedTotal: 0, burnedTotal: 0, monthlyCap: 0, dailyLimit: 0,
      currentMonth: 11, currentDay: 17, burnRateBps: 50,
    },
    fees: { available: true, transactionFeesBase: 0, sellFeeReserveBase: 0 },
  };
}

function ledgerFixture(over = {}) {
  return {
    creditedPurchases: { mlcns: 0, kes: 0, count: 0 },
    mallpointsPurchases: { kes: 0, count: 0 },
    settledWithdrawals: { mlcns: 0, kes: 0, count: 0 },
    pendingPayouts: { kes: 0, count: 0 },
    completedSales: { mlcns: 0, count: 0 },
    burnExecuted: { mlcns: 0, count: 0 },
    burnOutstanding: { mlcns: 0, count: 0 },
    mallpointsConversions: { mlcns: 0, count: 0 },
    p2pTransfers: { mlcns: 0, count: 0 },
    rewardGrants: { mlcns: 0, count: 0 },
    ...over,
  };
}

const comparisonOf = (comparisons, fragment) => comparisons.find((c) => c.label.includes(fragment));

beforeEach(() => {
  jest.clearAllMocks();
  // The Mongo aggregates are consulted by flow, so the default answers are
  // "nothing recorded" and each test overrides what it cares about.
  for (const model of [MallcoinPurchase, WithdrawalRequest, MallcoinSale, LiquidityPoolActivity]) {
    model.aggregate.mockResolvedValue([mockEmptyAgg]);
  }
  require('../services/poolReserveService').getPoolReserveState.mockResolvedValue({
    inflowKes: 1_000_000, outflowKes: 300_000, committedKes: 50_000,
    availableKes: 650_000, drawableKes: 520_000, reserveFloorPct: 20, percent: 65,
  });
});

describe('check 1 — the chain\'s own supply identity, recomputed', () => {
  test('supply that matches Σminted − Σburned − Σsold is balanced', () => {
    // 100 MLCNS minted, 10 burned, 20 sold away → the chain may have moved
    // exactly 70 MLCNS into circulation and no more.
    const state = stateFixture({
      totals: { mintedBase: 100 * BASE, burnedBase: 10 * BASE, count: 40 },
      categories: { sell: { lifetime: { mlcnBase: 20 * BASE } } },
      circulatingBase: 70 * BASE,
    });

    const report = parity._verifyChainIdentity(state);
    expect(report).toMatchObject({
      mintedBase: 100 * BASE,
      burnedBase: 10 * BASE,
      soldBase: 20 * BASE,
      settlements: 40,
      expectedDeltaBase: 70 * BASE,
      actualDeltaBase: 70 * BASE,
      unexplainedBase: 0,
      allowanceBase: 40,
      verdict: 'balanced',
    });
  });

  test('movement inside the one-unit-per-settlement rounding allowance stays balanced', () => {
    const state = stateFixture({
      totals: { mintedBase: 100 * BASE, count: 30 },
      circulatingBase: 100 * BASE + 30,
    });
    const report = parity._verifyChainIdentity(state);
    expect(report.unexplainedBase).toBe(30);
    expect(report.allowanceBase).toBe(30);
    expect(report.verdict).toBe('balanced');
  });

  test('movement beyond the allowance is an imbalance, stated in base units and MLCNS', () => {
    const state = stateFixture({
      totals: { mintedBase: 100 * BASE, count: 5 },
      circulatingBase: 100 * BASE + 5_000_000,   // 5 MLCNS with no recorded activity
    });

    const report = parity._verifyChainIdentity(state);
    expect(report.verdict).toBe('imbalanced');
    expect(report.unexplainedBase).toBe(5_000_000);
    expect(report.unexplainedBps).toBeGreaterThan(0);
    expect(report.findings.join(' ')).toMatch(/5000000 base units \(5 MLCNS\) of supply moved with no recorded activity/);
  });

  test('no baseline recorded is unverified, not "balanced from zero"', () => {
    const report = parity._verifyChainIdentity(stateFixture({ baselineCaptured: false, circulatingBase: 999 * BASE }));
    expect(report.verdict).toBe('unverified');
    expect(report.actualDeltaBase).toBeUndefined();
    expect(report.findings.join(' ')).toMatch(/no supply baseline captured/);
  });

  test('an unreadable EmissionState is unverified rather than a zero comparison', () => {
    const state = stateFixture({ baselineCaptured: true });
    // The figure is absent, not zero: that is what a chain whose EmissionState
    // could not be read looks like from chainPositionService.
    delete state.emission.circulatingBase;
    const report = parity._verifyChainIdentity(state);
    expect(report.circulatingBase).toBeNull();
    expect(report.verdict).toBe('unverified');
    expect(report.findings.join(' ')).toMatch(/EmissionState is unreadable/);
  });

  test('the fiat side is checked: the chain may not record more out than in', () => {
    const state = stateFixture({
      totals: { kesInCents: 100_000, kesOutCents: 150_000 },   // KES 1000 in, 1500 out
    });
    const report = parity._verifyChainIdentity(state);
    expect(report.fiatNetCents).toBe(-50_000);
    expect(report.verdict).toBe('imbalanced');
    expect(report.findings.join(' ')).toMatch(/500 KES more fiat out than in/);
  });

  test('circulating supply above total supply is an imbalance', () => {
    const report = parity._verifyChainIdentity(stateFixture({
      circulatingBase: 700_000_000 * BASE,
      totalSupplyBase: 670_000_000 * BASE,
    }));
    expect(report.verdict).toBe('imbalanced');
    expect(report.findings.join(' ')).toMatch(/circulating 700000000 exceeds total supply 670000000/);
  });

  test('sold coins that were never burned are named, so they cannot read as drift', () => {
    const report = parity._verifyChainIdentity(stateFixture({
      totals: { mintedBase: 100 * BASE },
      categories: { sell: { lifetime: { mlcnBase: 20 * BASE } } },
      circulatingBase: 80 * BASE,
    }));
    expect(report.verdict).toBe('balanced');
    expect(report.findings.join(' ')).toMatch(/20 MLCNS left circulation through sells with no burn record/);
  });
});

describe('check 2 — chain ↔ Mongo, DIRECT vs ADVISORY', () => {
  const emptyLedger = () => ledgerFixture();

  test('a matching sell, burn and conversion all read as matches', () => {
    const state = stateFixture({
      categories: {
        sell: { lifetime: { mlcnBase: 30 * BASE } },
        burn: { lifetime: { burnedBase: 3 * BASE } },
        convert: { lifetime: { mlcnBase: 7 * BASE } },
      },
    });
    const ledger = emptyLedger();
    ledger.completedSales = { mlcns: 30, count: 2 };
    ledger.burnExecuted = { mlcns: 3, count: 2 };
    ledger.mallpointsConversions = { mlcns: 7, count: 5 };

    const { comparisons, gaps, missingBuckets } = parity._compareChainWithLedger(state, ledger);

    expect(gaps).toEqual([]);
    expect(comparisonOf(comparisons, 'Sell volume').status).toBe('match');
    expect(comparisonOf(comparisons, 'Cash-out burns').status).toBe('match');
    expect(comparisonOf(comparisons, 'Conversion volume').status).toBe('match');
    // The buckets this fixture never wrote are still named, so an empty chain
    // side reads as "not recorded" rather than "recorded as zero".
    expect(missingBuckets).toEqual(['buy', 'transfer']);
  });

  test('a DIRECT row that diverges by more than the tolerance is a gap', () => {
    const state = stateFixture({ categories: { sell: { lifetime: { mlcnBase: 100 * BASE } } } });
    const ledger = emptyLedger();
    ledger.completedSales = { mlcns: 40, count: 1 };   // MsgSellMallcoin has no Mongo twin

    const { comparisons, gaps } = parity._compareChainWithLedger(state, ledger);
    const sellRow = comparisonOf(comparisons, 'Sell volume');
    expect(sellRow.kind).toBe('direct');
    expect(sellRow).toMatchObject({ chain: 100, ledger: 40, delta: 60 });
    expect(sellRow.divergenceBps).toBe(6000);
    expect(gaps.map((g) => g.label)).toContain('Sell volume: chain `sell` vs completed MallcoinSale documents');
  });

  test('a DIRECT row inside the display-rounding tolerance is not a gap', () => {
    const state = stateFixture({ categories: { sell: { lifetime: { mlcnBase: 100 * BASE } } } });
    const ledger = emptyLedger();
    ledger.completedSales = { mlcns: 99.9, count: 1 };   // 10 bps of float drift in Mongo's display units

    const sellRow = comparisonOf(parity._compareChainWithLedger(state, ledger).comparisons, 'Sell volume');
    expect(sellRow.divergenceBps).toBe(10);
    expect(sellRow.status).toBe('match');
    expect(parity.DIRECT_TOLERANCE_BPS).toBeGreaterThanOrEqual(sellRow.divergenceBps);
  });

  test('the purchase asymmetry is ADVISORY, so a treasury-funded buy is not an imbalance', () => {
    // The production shape: a fiat buy credits MLCNS by MsgTransferMallcoin
    // from a treasury wallet, so the chain's buy bucket is empty, its transfer
    // bucket holds the volume, and Mongo has the purchase. A naive DIRECT
    // comparison here would report a gap on every single purchase.
    const state = stateFixture({
      totals: { mintedBase: 100 * BASE, count: 10 },
      categories: {
        buy: { lifetime: { mlcnBase: 0, kesInCents: 0 } },
        transfer: { lifetime: { mlcnBase: 100 * BASE } },
      },
    });
    const ledger = emptyLedger();
    ledger.creditedPurchases = { mlcns: 100, kes: 620, count: 10 };   // KES major units, as MallcoinPurchase stores them

    const { comparisons, gaps } = parity._compareChainWithLedger(state, ledger);

    const buyKes = comparisonOf(comparisons, 'Fiat into the pool');
    expect(buyKes).toMatchObject({ kind: 'advisory', chain: 0, ledger: 620 });
    expect(buyKes.status).toBe('advisory');
    expect(buyKes.note).toMatch(/MsgTransferMallcoin from a treasury wallet/);

    const buyVolume = comparisonOf(comparisons, 'Buy volume');
    expect(buyVolume.kind).toBe('advisory');
    expect(buyVolume.status).toBe('advisory');

    // …and the transfer row is the superset, so it too is advisory: purchase
    // credits land in it alongside peer sends.
    const transferRow = comparisonOf(comparisons, 'Transfer volume');
    expect(transferRow.kind).toBe('advisory');
    expect(transferRow).toMatchObject({ chain: 100, ledger: 100 });

    expect(gaps).toEqual([]);
  });

  test('an ADVISORY row never becomes a verdict, and a DIRECT row always can', () => {
    const state = stateFixture({ categories: { burn: { lifetime: { burnedBase: 50 * BASE } } } });
    const ledger = emptyLedger();
    ledger.burnExecuted = { mlcns: 0, count: 0 };   // 50 MLCNS destroyed on-chain, no sale claims it

    const { comparisons, gaps } = parity._compareChainWithLedger(state, ledger);
    expect(comparisonOf(comparisons, 'Cash-out burns').kind).toBe('direct');
    expect(gaps).toHaveLength(1);
    expect(gaps[0].label).toMatch(/Cash-out burns/);
  });

  test('a chain KES figure above the paid figure is backlog, not a leak', () => {
    const state = stateFixture({ categories: { sell: { lifetime: { mlcnBase: 10 * BASE, kesOutCents: 500_00 } } } });
    const ledger = emptyLedger();
    ledger.settledWithdrawals = { mlcns: 10, kes: 200, count: 2 };   // only part has been paid out

    const sellKes = comparisonOf(parity._compareChainWithLedger(state, ledger).comparisons, 'Sell KES');
    expect(sellKes).toMatchObject({ kind: 'advisory', chain: 500, ledger: 200 });
    expect(sellKes.status).toBe('advisory');
    expect(sellKes.note).toMatch(/credits an on-chain KES balance at sell time/);
  });

  test('buckets the chain has never written are listed, not shown as zeroes', () => {
    const state = stateFixture({ categories: { sell: { lifetime: { mlcnBase: 1 * BASE } } } });
    const { missingBuckets } = parity._compareChainWithLedger(state, emptyLedger());
    expect(missingBuckets).toEqual(['buy', 'convert', 'burn', 'transfer']);
  });

  test('the burn decomposition separates cash-out burns from mint auto-burns', () => {
    const state = stateFixture({
      totals: { burnedBase: 12 * BASE },
      categories: { burn: { lifetime: { burnedBase: 4 * BASE } } },
    });
    const { decomposition } = parity._compareChainWithLedger(state, emptyLedger());
    expect(decomposition).toEqual({ cashOutBurnMlcns: 4, autoBurnFromMintsMlcns: 8, totalBurnedMlcns: 12 });
  });

  test('a total below the burn bucket cannot produce a negative auto-burn', () => {
    const state = stateFixture({
      totals: { burnedBase: 2 * BASE },
      categories: { burn: { lifetime: { burnedBase: 9 * BASE } } },
    });
    const { decomposition } = parity._compareChainWithLedger(state, emptyLedger());
    expect(decomposition.autoBurnFromMintsMlcns).toBe(0);
    expect(decomposition.cashOutBurnMlcns).toBe(9);
  });
});

describe('runParityCheck — the verdict, the findings and the snapshot', () => {
  test('a balanced chain with agreeing journals reports balanced and stores the run', async () => {
    chainPositions.getChainState.mockResolvedValue(stateFixture({
      // 10 MLCNS minted, of which 1 was destroyed and 2 sold out of
      // circulation → 7 in circulation, which is exactly what the chain shows.
      totals: { mintedBase: 10 * BASE, burnedBase: 1 * BASE, count: 3 },
      categories: { sell: { lifetime: { mlcnBase: 2 * BASE } }, burn: { lifetime: { burnedBase: 1 * BASE } } },
      circulatingBase: 7 * BASE,
    }));
    // MallcoinSale is aggregated three times: completed sells, executed burns,
    // and the failed/pending backlog. Each answer is stated separately so this
    // test proves the DIRECT rows agree rather than that a mock was lazy.
    MallcoinSale.aggregate
      .mockResolvedValueOnce([{ mlcns: 2, kes: 0, count: 1 }])
      .mockResolvedValueOnce([{ mlcns: 1, kes: 0, count: 1 }])
      .mockResolvedValueOnce([]);

    const report = await parity.runParityCheck({ persist: true, triggeredBy: 'admin:test' });

    expect(report.verdict).toBe('balanced');
    expect(report.triggeredBy).toBe('admin:test');
    expect(report.toleranceBps).toBe(parity.DIRECT_TOLERANCE_BPS);
    expect(report.chain.height).toBe(1234);
    expect(report.chain.ledgerPopulated).toBe(true);
    expect(report.chain.byActivity.sell.lifetime.mlcnBase).toBe(2 * BASE);
    expect(report.chain.byActivity.buy.recorded).toBe(false);
    expect(report.pool).toMatchObject({ inflowKes: 1_000_000, percent: 65, reserveFloorPct: 20 });
    expect(ChainBalanceParity.replaceLatest).toHaveBeenCalledTimes(1);
    expect(ChainBalanceParity.replaceLatest.mock.calls[0][0].verdict).toBe('balanced');
  });

  test('forceChainRefresh asks the mirror for a re-read', async () => {
    chainPositions.getChainState.mockResolvedValue(stateFixture({}));
    await parity.runParityCheck({ persist: false, forceChainRefresh: true });
    expect(chainPositions.getChainState).toHaveBeenCalledWith({ force: true });
    await parity.runParityCheck({ persist: false });
    expect(chainPositions.getChainState).toHaveBeenCalledWith({ force: false });
  });

  test('a read-only screen pass writes nothing', async () => {
    chainPositions.getChainState.mockResolvedValue(stateFixture({}));
    await parity.runParityCheck({ persist: false });
    expect(ChainBalanceParity.replaceLatest).not.toHaveBeenCalled();
  });

  test('an unverified chain stays unverified, and says why', async () => {
    const state = stateFixture({ available: false, unavailableReason: 'rpc_unreachable: connect ECONNREFUSED', populated: false });
    chainPositions.getChainState.mockRejectedValue(Object.assign(new Error('rpc_unreachable: connect ECONNREFUSED'), { state }));

    const report = await parity.runParityCheck({ persist: false });

    expect(report.verdict).toBe('unverified');
    expect(report.identity.verdict).toBe('unverified');
    expect(report.chain).toMatchObject({ available: false, reason: 'rpc_unreachable: connect ECONNREFUSED' });
    expect(report.comparisons).toEqual([]);
    expect(report.findings.join(' ')).toMatch(/could not be read, so nothing here is verified against the chain/);
  });

  test('an empty position ledger over a busy journal names the pre-ledger binary', async () => {
    // This is the deployed reality until the swap: the chain records nothing per
    // activity while Mongo holds real settlements. 'balanced' would be a lie.
    chainPositions.getChainState.mockResolvedValue(stateFixture({
      baselineCaptured: false, populated: false, circulatingBase: 120_000_000 * BASE,
    }));
    MallcoinPurchase.aggregate.mockResolvedValue([{ mlcns: 1000, kes: 620_000, count: 40 }]);
    MallcoinSale.aggregate.mockResolvedValue([{ mlcns: 500, kes: 0, count: 12 }]);

    const report = await parity.runParityCheck({ persist: false });

    expect(report.verdict).toBe('unverified');
    expect(report.findings.join(' ')).toMatch(/position ledger is present but empty/);
    expect(report.findings.join(' ')).toMatch(/40 credited purchases and 12 completed sales/);
    expect(report.findings.join(' ')).toMatch(/running a binary from before the position ledger/);
  });

  test('a DIRECT gap escalates the verdict to needs_attention and is spelled out', async () => {
    chainPositions.getChainState.mockResolvedValue(stateFixture({
      // Internally consistent — 10 MLCNS minted and 10 sold out of
      // circulation, leaving none — so the only thing wrong is that the
      // backend has no record of the sells the chain made.
      totals: { mintedBase: 10 * BASE, count: 2 },
      categories: { sell: { lifetime: { mlcnBase: 10 * BASE } } },
      circulatingBase: 0,
    }));
    // No completed sales behind a chain that recorded 10 MLCNS of sells.
    const report = await parity.runParityCheck({ persist: false });

    expect(report.verdict).toBe('needs_attention');
    expect(report.comparisons.filter((c) => c.status === 'gap')).toHaveLength(1);
    expect(report.findings.join(' ')).toMatch(/Sell volume: chain `sell` vs completed MallcoinSale documents: chain 10 vs ledger 0 \(delta 10, 10000 bps\)/);
  });

  test('an identity imbalance outranks a journal gap', async () => {
    chainPositions.getChainState.mockResolvedValue(stateFixture({
      totals: { mintedBase: 10 * BASE, count: 1 },
      categories: { sell: { lifetime: { mlcnBase: 5 * BASE } } },
      circulatingBase: 100 * BASE,      // 95 MLCNS with no recorded activity
    }));
    const report = await parity.runParityCheck({ persist: false });
    expect(report.verdict).toBe('imbalanced');
    expect(report.identity.verdict).toBe('imbalanced');
  });

  test('burns the backend computed but never broadcast are reported as one side ahead', async () => {
    chainPositions.getChainState.mockResolvedValue(stateFixture({}));
    MallcoinSale.aggregate
      .mockResolvedValueOnce([mockEmptyAgg])                    // completed sales
      .mockResolvedValueOnce([mockEmptyAgg])                    // burn executed
      .mockResolvedValueOnce([{ mlcns: 12.5, count: 3 }]);  // burn failed/pending

    const report = await parity.runParityCheck({ persist: false });
    expect(report.ledger.burnOutstanding).toEqual({ mlcns: 12.5, count: 3 });
    expect(report.findings.join(' ')).toMatch(/3 sale\(s\) computed a burn of 12.5 MLCNS that has not landed on-chain/);
    // Not an on-chain imbalance: nothing was asked to be destroyed.
    expect(report.verdict).not.toBe('imbalanced');
  });

  test('an unreadable Mongo side stops the comparison but not the report', async () => {
    chainPositions.getChainState.mockResolvedValue(stateFixture({
      totals: { mintedBase: 10 * BASE, count: 1 },
      circulatingBase: 10 * BASE,
    }));
    MallcoinPurchase.aggregate.mockRejectedValue(new Error('mongo down'));

    const report = await parity.runParityCheck({ persist: false });

    expect(report.ledger).toBeNull();
    expect(report.comparisons).toEqual([]);
    expect(report.findings.join(' ')).toMatch(/backend ledger aggregates could not be read, so chain↔ledger parity was not attempted/);
    // The chain identity was still recomputed, so it is not 'unverified'.
    expect(report.identity.verdict).toBe('balanced');
    expect(report.verdict).toBe('balanced');
  });

  test('a snapshot that cannot be stored does not invalidate the answer', async () => {
    chainPositions.getChainState.mockResolvedValue(stateFixture({}));
    ChainBalanceParity.replaceLatest.mockRejectedValueOnce(new Error('replica primary stepping down'));

    const report = await parity.runParityCheck({ persist: true });
    expect(report.verdict).toBe('balanced');
    expect(report).toMatchObject({ snapshotPersisted: false, snapshotError: 'replica primary stepping down' });
  });

  test('the ledger figures are read by flow, not by guessing from a single collection', async () => {
    chainPositions.getChainState.mockResolvedValue(stateFixture({}));
    const flowOf = (calls) => calls.map(([pipeline]) => pipeline[0].$match.flow);

    MallcoinPurchase.aggregate.mockResolvedValue([{ mlcns: 500, kes: 310_000, count: 8 }]);
    WithdrawalRequest.aggregate
      .mockResolvedValueOnce([{ mlcns: 40, kes: 25_000, count: 2 }])
      .mockResolvedValueOnce([{ kes: 6_000, count: 1 }]);
    LiquidityPoolActivity.aggregate.mockImplementation(async (pipeline) => {
      const flow = pipeline[0].$match.flow;
      if (flow === 'mallpoints_purchase') return [{ kes: 40_000, count: 4 }];
      if (flow === 'mallpoints_convert') return [{ mlcns: 6, count: 6 }];
      if (flow === 'transfer') return [{ mlcns: 500, count: 8 }];
      if (flow === 'reward') return [{ mlcns: 2, count: 3 }];
      return [];
    });

    const ledger = await parity._readLedgerFigures();
    expect(flowOf(LiquidityPoolActivity.aggregate.mock.calls).sort())
      .toEqual(['mallpoints_convert', 'mallpoints_purchase', 'reward', 'transfer']);
    expect(ledger).toMatchObject({
      creditedPurchases: { mlcns: 500, kes: 310_000, count: 8 },
      mallpointsPurchases: { kes: 40_000, count: 4 },
      settledWithdrawals: { mlcns: 40, kes: 25_000, count: 2 },
      pendingPayouts: { kes: 6_000, count: 1 },
      mallpointsConversions: { mlcns: 6, count: 6 },
      p2pTransfers: { mlcns: 500, count: 8 },
      rewardGrants: { mlcns: 2, count: 3 },
    });
    // Only credited purchases count as money in; a badge or reward credit does
    // not, which is why the pool figure and this one can differ legitimately.
    expect(ledger.mallpointsPurchases.mlcns).toBeUndefined();
  });

  test('an aggregate row missing a field reads as zero rather than NaN', async () => {
    chainPositions.getChainState.mockResolvedValue(stateFixture({}));
    MallcoinPurchase.aggregate.mockResolvedValue([{ mlcns: undefined, kes: null, count: '3' }]);
    const ledger = await parity._readLedgerFigures();
    expect(ledger.creditedPurchases).toEqual({ mlcns: 0, kes: 0, count: 3 });
  });

  test('a stored snapshot reads back as stale-by-default evidence', async () => {
    ChainBalanceParity.findLatest.mockResolvedValue({ verdict: 'balanced', computedAt: '2026-11-16T10:00:00.000Z' });
    await expect(parity.getLatestParity()).resolves.toMatchObject({ verdict: 'balanced', fresh: false });

    ChainBalanceParity.findLatest.mockResolvedValue(null);
    await expect(parity.getLatestParity()).resolves.toBeNull();

    ChainBalanceParity.findLatest.mockRejectedValue(new Error('mongo down'));
    await expect(parity.getLatestParity()).resolves.toBeNull();
  });
});

describe('the tolerance is one stated number, applied from one place', () => {
  test('the boundary is inclusive, and the report carries the figure it used', () => {
    const state = (ledgerMlcns) => parity._compareChainWithLedger(
      stateFixture({ categories: { sell: { lifetime: { mlcnBase: 10_000 * BASE } } } }),
      { ...ledgerFixture(), completedSales: { mlcns: ledgerMlcns, count: 1 } },
    );

    // Exactly the tolerance still matches; one unit past it does not. Both
    // sides of that line come from the same DIRECT_TOLERANCE_BPS the report
    // publishes, so a screen cannot show a different threshold from the job.
    const atTolerance = state(10_000 - parity.DIRECT_TOLERANCE_BPS);
    expect(comparisonOf(atTolerance.comparisons, 'Sell volume').status).toBe('match');

    const justPast = state(10_000 - parity.DIRECT_TOLERANCE_BPS - 1);
    const row = comparisonOf(justPast.comparisons, 'Sell volume');
    expect(row.status).toBe('gap');
    expect(row.divergenceBps).toBe(parity.DIRECT_TOLERANCE_BPS + 1);
    expect(justPast.gaps).toHaveLength(1);

    expect(parity.DIRECT_TOLERANCE_BPS).toBeGreaterThan(0);
  });
});
