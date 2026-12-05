/* eslint-env node */
/* global require, module, describe, test, expect, beforeEach, afterEach, jest */
/**
 * The component-sync registry (services/flowSyncService.js).
 *
 * These cases are the executable version of the two claims the file exists to
 * make: that EVERY component hears about a value movement, and that a
 * component which does not hear about it is written down rather than lost.
 * Both directions are covered — a flow that must reach everything, and a
 * component that must NOT be reached by a flow that does not concern it.
 *
 * The dependent modules are mocked, which is also how the residency gate gets
 * exercised: neither buyGateService nor chainPositionService is loaded in this
 * process, so those two components must report honest non-participation
 * (`skipped`, reason `not_resident`) instead of failing on an import they could
 * not survive.
 */
jest.mock('../utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../utils/metrics', () => ({
  flowSyncTotal: { inc: jest.fn() },
}));

jest.mock('../services/poolReserveService', () => ({
  invalidatePoolReserveCache: jest.fn(),
  getPoolReserveState: jest.fn().mockResolvedValue({}),
}));

jest.mock('../services/marketActivityFeed', () => ({
  publishMarketEvent: jest.fn(),
  // The real toTradeEvent returns null for a row with no MLCNS volume; the
  // mock keeps that rule so the skip path is tested against the same contract.
  toTradeEvent: jest.fn((row) => (row && row.amountMlcns > 0 ? { id: row._id, flow: row.flow } : null)),
  TRADE_FLOWS: ['buy', 'withdraw', 'mallpoints_purchase', 'mallpoints_convert'],
}));

jest.mock('../services/walletSync', () => ({
  publish: jest.fn().mockResolvedValue(null),
}));

const flowSync = require('../services/flowSyncService');
const logger = require('../utils/logger');
const { flowSyncTotal } = require('../utils/metrics');
const poolReserve = require('../services/poolReserveService');
const marketFeed = require('../services/marketActivityFeed');
const walletSync = require('../services/walletSync');

const EXPECTED_COMPONENTS = ['pool-ledger', 'buy-gate', 'market-feed', 'wallet-sync', 'chain-position'];

/** The result entry for one component out of a sync run. */
function outcomeOf(result, id) {
  return result.components.find((entry) => entry.component === id);
}

beforeEach(() => {
  jest.clearAllMocks();
  flowSync._resetFlowSyncState();
});

describe('the flow taxonomy', () => {
  test('inflow and outflow are stated once, and every journaled flow has a direction', () => {
    expect(flowSync.directionOf('buy')).toBe('in');
    expect(flowSync.directionOf('mallpoints_purchase')).toBe('in');
    expect(flowSync.directionOf('mallpoints_convert')).toBe('in');
    // The reverse leg: Mallcoin leaves the holder and Mallpoints are created, so
    // it drains the MLCNS side rather than adding to it.
    expect(flowSync.directionOf('mlcns_swap_to_points')).toBe('out');
    expect(flowSync.directionOf('reward')).toBe('in');
    expect(flowSync.directionOf('withdraw')).toBe('out');
    expect(flowSync.directionOf('admin_settlement')).toBe('out');
    expect(flowSync.directionOf('refund')).toBe('neutral');
    expect(flowSync.directionOf('transfer')).toBe('neutral');
    expect(flowSync.directionOf('reconciliation')).toBe('neutral');
    // An unlisted flow is neutral rather than a crash: the taxonomy is a
    // reporting figure, and a new flow must not take the money path down.
    expect(flowSync.directionOf('something_new')).toBe('neutral');
    // The screen and the registry read the same table.
    expect(flowSync.FLOW_DIRECTIONS.admin_settlement).toBe('out');
  });
});

describe('the registry', () => {
  test('the five components that must hear about every movement are registered', () => {
    expect(flowSync.getFlowSyncHealth().registered.sort()).toEqual([...EXPECTED_COMPONENTS].sort());
  });

  test('a duplicate registration is refused rather than silently double-counted', () => {
    expect(() => flowSync.registerComponent({ id: 'pool-ledger', run: () => true }))
      .toThrow(/already registered/);
    expect(() => flowSync.registerComponent({ id: 'no-run-fn' })).toThrow(/needs an id and a run function/);
  });

  test('a component can be unregistered, and then it stops hearing about flows', async () => {
    const runs = [];
    const unregister = flowSync.registerComponent({ id: 'probe-temp', run: () => runs.push(1) });
    await flowSync.syncFlow({ flow: 'buy', affectsReserves: true });
    unregister();
    await flowSync.syncFlow({ flow: 'buy', affectsReserves: true });
    expect(runs).toHaveLength(1);
    expect(flowSync.getFlowSyncHealth().registered).not.toContain('probe-temp');
  });
});

describe('syncFlow reaches the components a movement concerns', () => {
  test('a settled buy drops the pool cache and publishes to the market feed', async () => {
    const result = await flowSync.syncFlow({
      flow: 'buy',
      stage: 'mpesa_credit',
      status: 'success',
      affectsReserves: true,
      amountMlcns: 100,
      fiatAmount: 6200,
      walletAddress: 'mall1buyer',
      row: { _id: 'lpa1', flow: 'buy', amountMlcns: 100 },
    });

    expect(result.healthy).toBe(true);
    expect(result.failed).toBe(0);
    expect(result.direction).toBe('in');
    expect(poolReserve.invalidatePoolReserveCache).toHaveBeenCalledTimes(1);
    expect(marketFeed.publishMarketEvent).toHaveBeenCalledTimes(1);
    expect(walletSync.publish).toHaveBeenCalledWith('mall1buyer');
    expect(outcomeOf(result, 'pool-ledger')).toMatchObject({ status: 'ok', outcome: true });
    expect(outcomeOf(result, 'market-feed')).toMatchObject({ status: 'ok', outcome: true });
    expect(outcomeOf(result, 'wallet-sync')).toMatchObject({ status: 'ok' });
  });

  test('the pool cache is dropped in the CALLER\'S synchronous prefix, before the promise resolves', async () => {
    // This is what lets recordLiquidityActivity return without waiting for the
    // socket/market work, while the pool figure is already stale. If syncFlow
    // ever stops starting its handlers in its own synchronous prefix, a
    // purchase could be answered from a pool figure taken from before it.
    const promise = flowSync.syncFlow({ flow: 'buy', affectsReserves: true, status: 'success' });
    expect(poolReserve.invalidatePoolReserveCache).toHaveBeenCalledTimes(1);
    await promise;
  });

  test('a movement that does not touch reserves leaves the pool ledger alone', async () => {
    const result = await flowSync.syncFlow({
      flow: 'transfer',
      stage: 'p2p_send',
      status: 'success',
      affectsReserves: false,
      amountMlcns: 5,
      walletAddress: 'mall1peer',
    });

    expect(poolReserve.invalidatePoolReserveCache).not.toHaveBeenCalled();
    expect(outcomeOf(result, 'pool-ledger')).toEqual({ component: 'pool-ledger', status: 'skipped' });
    // …and a P2P send is not one of TRADE_FLOWS, so the feed is reached and
    // finds nothing to publish (an honest no-op, not a skip), while the owner's
    // wallet room still gets pushed.
    expect(outcomeOf(result, 'market-feed')).toMatchObject({ status: 'ok', outcome: false });
    expect(marketFeed.publishMarketEvent).not.toHaveBeenCalled();
    expect(walletSync.publish).toHaveBeenCalledWith('mall1peer');
  });

  test('a movement with no wallet address leaves the wallet room alone', async () => {
    const result = await flowSync.syncFlow({
      flow: 'withdraw', stage: 'b2c_settled', status: 'success', affectsReserves: true, amountMlcns: 8,
    });

    expect(outcomeOf(result, 'wallet-sync')).toMatchObject({ status: 'skipped' });
    expect(walletSync.publish).not.toHaveBeenCalled();
  });

  test('a pending or failed row does not reach the market feed or a wallet room', async () => {
    const result = await flowSync.syncFlow({
      flow: 'withdraw',
      stage: 'payout_initiated',
      status: 'pending',
      affectsReserves: true,
      walletAddress: 'mall1seller',
      row: { _id: 'lpa2', flow: 'withdraw', amountMlcns: 10 },
    });

    // The pool figure DID change — money is committed — so the ledger runs.
    expect(poolReserve.invalidatePoolReserveCache).toHaveBeenCalledTimes(1);
    expect(outcomeOf(result, 'market-feed')).toMatchObject({ status: 'skipped' });
    expect(outcomeOf(result, 'wallet-sync')).toMatchObject({ status: 'skipped' });
    expect(marketFeed.publishMarketEvent).not.toHaveBeenCalled();
    expect(walletSync.publish).not.toHaveBeenCalled();
  });

  test('a row with no MLCNS volume has no trade to publish, and says so', async () => {
    const result = await flowSync.syncFlow({
      flow: 'mallpoints_purchase',
      stage: 'mpesa_credit',
      status: 'success',
      affectsReserves: true,
      fiatAmount: 20000,
      row: { _id: 'lpa3', flow: 'mallpoints_purchase', amountMlcns: 0 },
    });

    expect(outcomeOf(result, 'market-feed')).toMatchObject({ status: 'ok', outcome: false });
    expect(marketFeed.publishMarketEvent).not.toHaveBeenCalled();
  });

  test('a settlement pass is never shown as market activity', async () => {
    const result = await flowSync.syncFlow({
      flow: 'reconciliation',
      stage: 'reconciliation_settled',
      status: 'success',
      affectsReserves: true,
      row: { _id: 'lpa4', flow: 'reconciliation', amountMlcns: 40 },
    });

    expect(outcomeOf(result, 'market-feed')).toMatchObject({ status: 'ok', outcome: false });
    expect(marketFeed.publishMarketEvent).not.toHaveBeenCalled();
    expect(walletSync.publish).not.toHaveBeenCalled();
  });

  test('an unsettled movement still re-reads the pool, and publishes nothing', async () => {
    const result = await flowSync.syncFlow({
      flow: 'buy',
      status: 'success',
      affectsReserves: true,
      settled: false,
      row: { _id: 'lpa5', flow: 'buy', amountMlcns: 10 },
    });

    expect(poolReserve.invalidatePoolReserveCache).toHaveBeenCalledTimes(1);
    expect(outcomeOf(result, 'market-feed')).toMatchObject({ status: 'skipped' });
    expect(outcomeOf(result, 'wallet-sync')).toMatchObject({ status: 'skipped' });
  });

  test('the components that cannot participate in this process report why', async () => {
    // Neither module is loaded in a unit process (buyGateService pulls the
    // @cosmjs signing graph, chainPositionService the chain HTTP client), so
    // there is no state here to invalidate. Skipped, with a reason, and not a
    // failure — this is the difference between "not applicable" and "broken".
    const result = await flowSync.syncFlow({ flow: 'buy', affectsReserves: true, status: 'success' });

    expect(outcomeOf(result, 'buy-gate')).toEqual({ component: 'buy-gate', status: 'skipped', reason: 'not_resident' });
    expect(outcomeOf(result, 'chain-position')).toEqual({ component: 'chain-position', status: 'skipped', reason: 'not_resident' });
    expect(result.failed).toBe(0);
    const gate = flowSync.getFlowSyncHealth().components.find((c) => c.id === 'buy-gate');
    expect(gate).toMatchObject({ resident: false, failures: 0, skipped: 1, calls: 0 });
    // …while a resident component is reported as resident, so zero calls on the
    // health screen cannot be misread as an all-clear.
    expect(flowSync.getFlowSyncHealth().components.find((c) => c.id === 'pool-ledger').resident).toBe(true);
  });

  test('every component gets the enriched event: derived direction, boolean reserves, default settled', async () => {
    let seen = null;
    const unregister = flowSync.registerComponent({
      id: 'probe-enrich',
      name: 'Probe',
      run: (event) => { seen = event; return true; },
    });
    const result = await flowSync.syncFlow({ flow: 'withdraw', amountMlcns: 3, affectsReserves: 1 });
    unregister();

    expect(seen.direction).toBe('out');            // derived from the taxonomy
    expect(seen.affectsReserves).toBe(true);        // coerced to a boolean
    expect(seen.settled).toBe(true);                // absent means settled
    expect(seen.flow).toBe('withdraw');
    expect(result.synced).toBeGreaterThanOrEqual(1);
  });
});

describe('a component that fails is an incident, not a rolled-back payment', () => {
  test('a synchronous throw is recorded and syncFlow still resolves', async () => {
    const boom = new Error('pool ledger unreadable');
    poolReserve.invalidatePoolReserveCache.mockImplementationOnce(() => { throw boom; });

    const result = await flowSync.syncFlow({
      flow: 'buy', stage: 'mpesa_credit', status: 'success', affectsReserves: true, amountMlcns: 12,
    });

    expect(result.failed).toBe(1);
    expect(result.healthy).toBe(false);
    expect(outcomeOf(result, 'pool-ledger')).toMatchObject({ status: 'failed', error: 'pool ledger unreadable' });
    expect(flowSync.getFlowSyncHealth().complete).toBe(false);
    expect(flowSync.getFlowSyncHealth().totalFailures).toBe(1);
  });

  test('a rejected handler is recorded too, and the other components still run', async () => {
    walletSync.publish.mockRejectedValueOnce(new Error('socket room missing'));

    const result = await flowSync.syncFlow({
      flow: 'buy', status: 'success', affectsReserves: true, walletAddress: 'mall1buyer', row: { _id: 'x', flow: 'buy', amountMlcns: 1 },
    });

    expect(outcomeOf(result, 'wallet-sync')).toMatchObject({ status: 'failed', error: 'socket room missing' });
    // The pool ledger and the market feed were reached despite it.
    expect(poolReserve.invalidatePoolReserveCache).toHaveBeenCalledTimes(1);
    expect(marketFeed.publishMarketEvent).toHaveBeenCalledTimes(1);
    expect(result.failed).toBe(1);
  });

  test('the incident log keeps the error as an error, and the movement as metadata', async () => {
    poolReserve.invalidatePoolReserveCache.mockImplementationOnce(() => { throw new Error('cache drop failed'); });
    await flowSync.syncFlow({
      flow: 'withdraw', stage: 'b2c_settled', status: 'success', affectsReserves: true,
      amountMlcns: 40, withdrawalId: 'wd123',
    });

    // logger.error's signature is (context, message, error, data). Passing the
    // metadata third logged "[object Object]" and dropped every detail.
    expect(logger.error).toHaveBeenCalledTimes(1);
    const [context, message, error, data] = logger.error.mock.calls[0];
    expect(context).toBe('flowSync');
    expect(message).toMatch(/component failed to sync/);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('cache drop failed');
    expect(data).toMatchObject({
      component: 'pool-ledger',
      flow: 'withdraw',
      stage: 'b2c_settled',
      direction: 'out',
      reference: 'wd123',
    });
    // …and the reference falls back through the identifiers a reader would
    // search by, rather than to the row id.
    expect(flowSync.getFlowSyncHealth().recentFailures[0]).toMatchObject({
      component: 'pool-ledger',
      error: 'cache drop failed',
      amountMlcns: 40,
      reference: 'wd123',
    });
  });

  test('recent failures are newest-first, and the health view is bounded', async () => {
    for (let i = 0; i < 55; i += 1) {
      poolReserve.invalidatePoolReserveCache.mockImplementationOnce(() => { throw new Error(`failure ${i}`); });
      // eslint-disable-next-line no-await-in-loop
      await flowSync.syncFlow({ flow: 'buy', affectsReserves: true, status: 'success' });
    }
    // The store holds the last 50 (RECENT_FAILURES_CAP); the screen shows the
    // last 20. Either way the newest is first, so the top of the list is the
    // thing that just broke.
    const recent = flowSync.getFlowSyncHealth().recentFailures;
    expect(recent).toHaveLength(20);
    expect(recent[0].error).toBe('failure 54');
    expect(recent[19].error).toBe('failure 35');
    expect(flowSync.getFlowSyncHealth().totalFailures).toBe(55);
  });

  test('the failure counters survive being read, and a reset clears them', async () => {
    poolReserve.invalidatePoolReserveCache.mockImplementationOnce(() => { throw new Error('boom'); });
    await flowSync.syncFlow({ flow: 'buy', affectsReserves: true });
    expect(flowSync.getFlowSyncHealth().totalFailures).toBe(1);
    flowSync._resetFlowSyncState();
    const health = flowSync.getFlowSyncHealth();
    expect(health.totalFailures).toBe(0);
    expect(health.recentFailures).toEqual([]);
    expect(health.components.find((c) => c.id === 'pool-ledger')).toMatchObject({ calls: 0, failures: 0, skipped: 0 });
  });
});

describe('the metric series behind the claims', () => {
  test('success, skip and failure are three different outcomes on the counter', async () => {
    poolReserve.invalidatePoolReserveCache.mockImplementationOnce(() => { throw new Error('boom'); });
    await flowSync.syncFlow({ flow: 'buy', affectsReserves: true, status: 'success' });
    await flowSync.syncFlow({ flow: 'transfer', affectsReserves: false });

    const labels = flowSyncTotal.inc.mock.calls.map(([labels]) => labels);
    expect(labels).toContainEqual({ component: 'pool-ledger', flow: 'buy', direction: 'in', outcome: 'failure' });
    expect(labels).toContainEqual({ component: 'market-feed', flow: 'buy', direction: 'in', outcome: 'success' });
    expect(labels).toContainEqual({ component: 'pool-ledger', flow: 'transfer', direction: 'neutral', outcome: 'skipped' });
    expect(labels).toContainEqual({ component: 'chain-position', flow: 'buy', direction: 'in', outcome: 'skipped' });
  });
});

describe('announceExternalFlow — a movement with no journal row', () => {
  test('it syncs the same components, marked settled and externally sourced', async () => {
    const result = await flowSync.announceExternalFlow({
      flow: 'withdraw',
      stage: 'withdrawal_resolved_completed',
      status: 'success',
      affectsReserves: true,
      amountMlcns: 250,
      walletAddress: 'mall1seller',
    });

    expect(result.direction).toBe('out');
    expect(poolReserve.invalidatePoolReserveCache).toHaveBeenCalledTimes(1);
    const seen = flowSync.getFlowSyncHealth();
    expect(seen.totalFailures).toBe(0);
    // No row means nothing for the market feed to publish, and an announcement
    // without a row must not fabricate a trade.
    expect(outcomeOf(result, 'market-feed')).toMatchObject({ status: 'ok', outcome: false });
    expect(marketFeed.publishMarketEvent).not.toHaveBeenCalled();
    expect(walletSync.publish).toHaveBeenCalledWith('mall1seller');
  });

  test('an informational announcement re-reads the pool without touching the feeds', async () => {
    const result = await flowSync.announceExternalFlow({
      flow: 'withdraw',
      stage: 'withdrawal_sla_extended',
      status: 'info',
      affectsReserves: true,
      walletAddress: 'mall1seller',
    });

    expect(poolReserve.invalidatePoolReserveCache).toHaveBeenCalledTimes(1);
    expect(outcomeOf(result, 'market-feed')).toMatchObject({ status: 'skipped' });
    expect(outcomeOf(result, 'wallet-sync')).toMatchObject({ status: 'skipped' });
  });

  test('it never rejects, even with nothing to sync', async () => {
    await expect(flowSync.syncFlow()).resolves.toMatchObject({ healthy: expect.any(Boolean) });
    await expect(flowSync.announceExternalFlow({ flow: 'nonexistent_flow' })).resolves.toMatchObject({ direction: 'neutral' });
  });
});
