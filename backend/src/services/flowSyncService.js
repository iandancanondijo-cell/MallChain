/* eslint-env node */
/* global require, module, process */
/**
 * The single component-sync path for every value movement.
 *
 * WHY THIS EXISTS
 * ---------------
 * "Whenever there is an inflow, every component must be updated; same for an
 * outflow" is only true if there is ONE place that knows what the components
 * are. Before this file, the updates were inlined at the bottom of
 * liquidityActivityService.recordLiquidityActivity: the pool cache was dropped
 * there, the market feed was published there, the wallet room was pushed there,
 * and everything else either re-implemented its own invalidation at its own
 * call site (routes/withdraw.js's status mirror, routes/adminPanel.js's resolve
 * endpoint) or was never told at all (buyGateService.invalidateCache had been
 * exported and unused since the day it was written).
 *
 * That shape fails in the quiet direction: a NEW component does not get told
 * about flows until somebody remembers, and a component that throws leaves no
 * trace beyond a log line nobody reads. Both are the same bug — the system
 * cannot answer "did every part of it hear about this purchase?".
 *
 * This service is the registry and the executor. A movement produces one
 * FlowEvent, the event runs through every registered component, each component's
 * outcome is recorded, and a component that fails is written down as an
 * incident rather than swallowed. Adding a component is now a registration, not
 * a hunt through call sites.
 *
 * HOW IT IS CALLED
 * ----------------
 * services/liquidityActivityService.js is the choke point every settled
 * movement already passes through, so it owns the call. That is deliberate:
 * writing the journal row and syncing the components cannot then drift apart,
 * and a new flow gets component sync for free the moment it writes its row.
 * Movements that settle WITHOUT a journal row (an admin recording that a failed
 * payout was settled by hand) call syncFlow directly — see announceExternalFlow.
 *
 * IT MUST NEVER AFFECT THE MONEY
 * ------------------------------
 * Nothing here throws and nothing here is awaited for a financial outcome. By
 * the time a flow is synced the value has already moved; a component that is
 * down costs a stale screen, never a rolled-back purchase. Every handler runs
 * inside a try/catch, and a synchronous or asynchronous failure becomes an
 * incident record.
 */
const mongoose = require('mongoose');
const logger = require('../utils/logger');
const { flowSyncTotal } = require('../utils/metrics');

// --- flow taxonomy ----------------------------------------------------------

// Which side of the economy each journaled flow sits on. This is stated once,
// here, so a screen that says "inflow" cannot mean something different from a
// screen that says "outflow".
const FLOW_DIRECTIONS = {
  buy: 'in',                    // fiat in, MLCNS to the buyer
  mallpoints_purchase: 'in',    // fiat in, MLPTS to the buyer
  mallpoints_convert: 'in',     // MLPTS out, MLCNS in
  mlcns_swap_to_points: 'out',  // MLCNS out (custodied at the swap pool), MLPTS in
  withdraw: 'out',              // fiat out, MLCNS destroyed/held
  refund: 'neutral',            // returns value the pool never paid out
  reward: 'in',                 // MLCNS/MLPTS credited, no fiat
  transfer: 'neutral',          // custody moves, nothing enters or leaves
  faucet: 'in',                 // dev/test MLCNS grant, no fiat
  reconciliation: 'neutral',    // settles bookkeeping for an earlier movement
  // Never journaled — the LiquidityPoolActivity flow enum has no such value.
  // This is the label an admin-settled payment carries when it is announced
  // through announceExternalFlow, so the direction a screen shows is still
  // derived from the same table instead of a per-route guess.
  admin_settlement: 'out',      // settled outside the automated payout path
};

function directionOf(flow) {
  return FLOW_DIRECTIONS[flow] || 'neutral';
}

// --- component registry -----------------------------------------------------

// Some components own state that only exists in a process that has loaded the
// module they invalidate (the buy gate's cache, the chain position mirror). In a
// process that never loaded it there is nothing to invalidate, and requiring it
// from here just to find that out is not free: those modules pull the @cosmjs
// signing graph and the chain HTTP client, which a unit process cannot load at
// all. So participation is decided by whether the module is resident, and the
// outcome is recorded as `skipped` with a reason — an honest non-participation
// rather than a failure the process could not act on either way.
//
// In the running API every one of these is resident from startup (index.js
// mounts routes/buy.js and the admin panel before it can serve a single flow),
// so this predicate can only ever be false outside production.
function moduleLoaded(request) {
  try {
    return Boolean(require.cache[require.resolve(request)]);
  } catch {
    return false;
  }
}

const components = [];
const health = new Map(); // id -> { calls, successes, failures, skipped, lastAt, lastDurationMs, lastError, lastSuccessAt }
const recentFailures = []; // newest first, bounded
const RECENT_FAILURES_CAP = 50;

/**
 * Register a component that must hear about every flow.
 *
 * `applies(event)` decides participation — a component that only matters when
 * reserves moved says so, and then a skipped run is recorded as skipped rather
 * than as a silent no-op. `run(event)` may return a promise.
 *
 * `resident()` optionally narrows that further: a component whose target state
 * is not even present in this process reports itself unavailable, which the
 * health view surfaces instead of leaving a reader to interpret zero calls as
 * an all-clear.
 */
function registerComponent({ id, name, description, applies, run, resident = null }) {
  if (!id || typeof run !== 'function') throw new Error('a flow-sync component needs an id and a run function');
  if (components.some((c) => c.id === id)) throw new Error(`flow-sync component ${id} is already registered`);
  components.push({ id, name: name || id, description: description || '', applies, run, resident });
  health.set(id, { id, name: name || id, calls: 0, successes: 0, failures: 0, skipped: 0, lastAt: null, lastDurationMs: null, lastError: null, lastSuccessAt: null });
  return () => {
    const index = components.findIndex((c) => c.id === id);
    if (index >= 0) components.splice(index, 1);
  };
}

function recordFailure(component, event, error, durationMs) {
  const entry = {
    at: new Date().toISOString(),
    component: component.id,
    componentName: component.name,
    flow: event.flow,
    stage: event.stage,
    direction: event.direction,
    walletAddress: event.walletAddress || null,
    amountMlcns: event.amountMlcns ?? null,
    fiatAmount: event.fiatAmount ?? null,
    reference: event.creditTxHash || event.withdrawalId || event.quoteId || event.paymentId || event.saleId || null,
    error: error?.message || String(error),
    durationMs,
  };
  recentFailures.unshift(entry);
  if (recentFailures.length > RECENT_FAILURES_CAP) recentFailures.length = RECENT_FAILURES_CAP;

  // logger.error's signature is (context, message, error, data) — the error
  // goes in third so its message/stack survive, and the movement it failed on
  // goes in fourth.
  logger.error('flowSync', 'component failed to sync after a value movement', error, {
    component: entry.component,
    componentName: entry.componentName,
    flow: entry.flow,
    stage: entry.stage,
    direction: entry.direction,
    reference: entry.reference,
    durationMs,
  });

  // Persisted only when a database is actually attached, and never awaited by
  // the money path — an incident log that can itself fail the flow would be
  // worse than no incident log.
  if (mongoose.connection && mongoose.connection.readyState === 1) {
    try {
      // Required lazily so merely loading this service in a unit test does not
      // touch the model registry.
      const FlowSyncIncident = require('../models/FlowSyncIncident');
      FlowSyncIncident.create(entry).catch(() => {});
    } catch {
      /* no model registered in this process (unit test) — the log line stands */
    }
  }

  return entry;
}

/**
 * Run every component for one movement.
 *
 * Never rejects. Returns the per-component outcome so a caller that DOES care
 * (the admin "resync" button, a test) can assert on it, while a caller that
 * doesn't (every money path) can ignore it entirely.
 */
async function syncFlow(event = {}) {
  const enriched = {
    ...event,
    direction: event.direction || directionOf(event.flow),
    affectsReserves: Boolean(event.affectsReserves),
    settled: event.settled !== false,
  };

  const results = [];
  const label = (outcome) => ({
    component: '', flow: enriched.flow || 'unknown', direction: enriched.direction, outcome,
  });
  await Promise.all(components.map(async (component) => {
    const state = health.get(component.id);
    // A component whose target is not present in this process is skipped, and
    // says so — it has not "synchronised", and it has not failed either.
    if (component.resident && !component.resident()) {
      state.skipped += 1;
      flowSyncTotal.inc({ ...label('skipped'), component: component.id });
      results.push({ component: component.id, status: 'skipped', reason: 'not_resident' });
      return;
    }
    if (component.applies && !component.applies(enriched)) {
      state.skipped += 1;
      flowSyncTotal.inc({ ...label('skipped'), component: component.id });
      results.push({ component: component.id, status: 'skipped' });
      return;
    }
    const started = Date.now();
    state.calls += 1;
    state.lastAt = new Date().toISOString();
    try {
      const outcome = await component.run(enriched);
      state.successes += 1;
      state.lastSuccessAt = state.lastAt;
      state.lastError = null;
      flowSyncTotal.inc({ ...label('success'), component: component.id });
      results.push({ component: component.id, status: 'ok', outcome: outcome === undefined ? null : outcome });
    } catch (err) {
      state.failures += 1;
      state.lastError = err?.message || String(err);
      flowSyncTotal.inc({ ...label('failure'), component: component.id });
      recordFailure(component, enriched, err, Date.now() - started);
      results.push({ component: component.id, status: 'failed', error: state.lastError });
    } finally {
      state.lastDurationMs = Date.now() - started;
    }
  }));

  const failed = results.filter((r) => r.status === 'failed');
  return {
    flow: enriched.flow,
    stage: enriched.stage,
    direction: enriched.direction,
    components: results,
    synced: results.length - failed.length,
    failed: failed.length,
    healthy: failed.length === 0,
  };
}

/**
 * Sync a movement that has no journal row of its own.
 *
 * There are exactly two of these today (routes/withdraw.js's payout-status
 * mirror and the admin resolve endpoint), and both are places where money has
 * demonstrably moved on someone else's authority. They used to hand-call
 * invalidatePoolReserveCache, which is how a second, partial version of "update
 * every component" gets written. This is the same door, with the logging.
 */
async function announceExternalFlow(event = {}) {
  return syncFlow({ settled: true, ...event, source: event.source || 'external' });
}

// --- the components themselves ---------------------------------------------

// 1. The pool's net-margin ledger. The single most consequential consumer: a
//    pool that has not heard about an inflow will refuse a cash-out it can
//    afford, and a pool that has not heard about an outflow will authorise one
//    it cannot pay.
registerComponent({
  id: 'pool-ledger',
  name: 'Liquidity pool net-margin ledger',
  description: 'Drops the cached pool reserve state so the next gate check re-reads inflow, outflow and committed payouts.',
  applies: (event) => event.affectsReserves,
  run: () => {
    // Required at call time, not at load: poolReserveService is already the
    // dependency of liquidityActivityService, and keeping the graph one-way
    // here is what stops a require cycle in the suites that mock either side.
    const { invalidatePoolReserveCache } = require('./poolReserveService');
    invalidatePoolReserveCache();
    return true;
  },
});

// 2. The direct-buy gate. It caches a 3-second view of the pool figure that
//    decides whether fiat buying is open; `invalidateCache` had been exported,
//    documented as "called by every flow that moves money", and never called by
//    anything. A buy that crossed the lock threshold therefore kept other
//    workers buying for up to a TTL longer than the rule allows.
registerComponent({
  id: 'buy-gate',
  name: 'Direct-buy gate',
  description: 'Re-evaluates the pool-size threshold that permanently locks direct fiat buying.',
  applies: (event) => event.affectsReserves,
  resident: () => moduleLoaded('./buyGateService'),
  run: () => {
    require('./buyGateService').invalidateCache();
    return true;
  },
});

// 3. The public market feed. Only settled trades, and only the flows that are
//    genuinely trades (services/marketActivityFeed.js's TRADE_FLOWS) — a
//    reconciliation settlement must not appear as market activity.
registerComponent({
  id: 'market-feed',
  name: 'Realtime market feed',
  description: 'Publishes the settled trade to the public market panel.',
  applies: (event) => event.settled && event.status === 'success',
  run: (event) => {
    const { publishMarketEvent, toTradeEvent, TRADE_FLOWS } = require('./marketActivityFeed');
    if (!event.row || !TRADE_FLOWS.includes(event.flow)) return false;
    // toTradeEvent returns null for a row with no MLCNS volume (a pure fiat
    // leg, such as a Mallpoints purchase) — there is no trade to publish, and
    // that is a skip rather than a failure.
    const trade = toTradeEvent(event.row);
    if (!trade) return false;
    publishMarketEvent(trade);
    return true;
  },
});

// 4. The owner's wallet room. Pushes a freshly-read balance rather than a
//    delta, and only when there is an address to push to.
registerComponent({
  id: 'wallet-sync',
  name: 'Wallet realtime balance',
  description: 'Re-reads the wallet and pushes the new balance to its socket room.',
  applies: (event) => event.settled && event.status === 'success' && Boolean(event.walletAddress),
  run: (event) => {
    const { publish } = require('./walletSync');
    return publish(event.walletAddress);
  },
});

// 5. The on-chain position mirror. Every component above is Mongo or socket
//    state; this one is the chain's view of the same movement, which the
//    economics screens and the parity check read. Dropping the mirror is free
//    and immediate. Re-reading it is only scheduled once this process has
//    successfully read the chain at least once — i.e. something is actually
//    consuming the mirror — so a backend nobody is watching never polls a node.
let refreshScheduled = false;
const REFRESH_DEBOUNCE_MS = Number(process.env.CHAIN_POSITION_REFRESH_DEBOUNCE_MS || 5000);

registerComponent({
  id: 'chain-position',
  name: 'On-chain activity position ledger',
  description: 'Invalidates the cached read of x/mlcoin\'s per-activity position, and re-reads it shortly after when a consumer is using it.',
  applies: (event) => event.settled && (event.affectsReserves || Number(event.amountMlcns) > 0),
  resident: () => moduleLoaded('./chainPositionService'),
  run: () => {
    const chainPosition = require('./chainPositionService');
    chainPosition.invalidateChainState();
    const consuming = Boolean(chainPosition.getChainStateStatus().lastSuccessAt);
    if (!consuming || refreshScheduled) return 'invalidated';
    refreshScheduled = true;
    const timer = setTimeout(() => {
      refreshScheduled = false;
      chainPosition.getChainState({ force: true }).catch(() => {
        // A failed chain read is reported by chainPosition's own status and by
        // the parity verdict; it is not a flow-sync failure, because the flow
        // itself never touched the chain.
      });
    }, REFRESH_DEBOUNCE_MS);
    if (typeof timer.unref === 'function') timer.unref();
    return 'invalidated_and_scheduled';
  },
});

// --- health view -----------------------------------------------------------

function getFlowSyncHealth() {
  // `resident` is reported alongside the counters because zero calls has two
  // very different meanings: nothing moved, or the component's target is not
  // part of this process at all. A reader of this screen must be able to tell.
  const byComponent = components.map((component) => ({
    ...health.get(component.id),
    resident: component.resident ? Boolean(component.resident()) : true,
  }));
  const failures = byComponent.reduce((sum, entry) => sum + entry.failures, 0);
  return {
    // The question the whole registry exists to answer.
    complete: byComponent.length > 0 && failures === 0,
    components: byComponent,
    registered: components.map((c) => c.id),
    totalFailures: failures,
    recentFailures: recentFailures.slice(0, 20),
    directions: FLOW_DIRECTIONS,
    // Lazily read, and only when the mirror is actually loaded in this
    // process: the health screen answers "what did the sync layer see", and an
    // unavailable chain-mirror status is an honest null rather than a crash.
    chainPosition: moduleLoaded('./chainPositionService')
      ? require('./chainPositionService').getChainStateStatus()
      : null,
    checkedAt: new Date().toISOString(),
  };
}

// Test hook: forget counters and incidents between cases so one suite cannot
// inherit another's failure history.
function _resetFlowSyncState() {
  for (const entry of health.values()) {
    entry.calls = 0;
    entry.successes = 0;
    entry.failures = 0;
    entry.skipped = 0;
    entry.lastAt = null;
    entry.lastDurationMs = null;
    entry.lastError = null;
    entry.lastSuccessAt = null;
  }
  recentFailures.length = 0;
  refreshScheduled = false;
}

module.exports = {
  FLOW_DIRECTIONS,
  directionOf,
  registerComponent,
  syncFlow,
  announceExternalFlow,
  getFlowSyncHealth,
  _resetFlowSyncState,
};
