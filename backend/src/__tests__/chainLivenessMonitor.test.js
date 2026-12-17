/**
 * Sub-minute chain liveness rules.
 *
 * The monitor runs every minute from cron, so its state machine must not page
 * on a single slow block or one timed-out RPC call, must fire once when block
 * production actually stalls, must stay quiet while the stall persists, and
 * must announce recovery when height advances again.
 */

const { evaluateSample } = require('../../scripts/chain-liveness-monitor');

const T0 = Date.parse('2026-12-15T06:00:00.000Z');
const SEC = 1000;
const MIN = 60 * SEC;

function sample(state, height, now, options = {}) {
  return evaluateSample(state, { height, reason: null }, {
    now,
    stallMs: 3 * MIN,
    repeatMs: 60 * MIN,
    ...options,
  });
}

test('first sample records the baseline without alerting', () => {
  const result = sample({}, 500, T0);
  expect(result.status).toBe('healthy');
  expect(result.alert).toBe(false);
  expect(result.recovery).toBe(false);
  expect(result.state.lastHeight).toBe(500);
  expect(result.state.lastProgressAt).toBe(new Date(T0).toISOString());
});

test('height advancing keeps the chain healthy and clears any stall timer', () => {
  let state = sample({}, 500, T0).state;
  const result = sample(state, 511, T0 + MIN);
  expect(result.status).toBe('healthy');
  expect(result.alert).toBe(false);
  expect(result.state.unchangedSamples).toBe(0);
  expect(result.state.lastHeight).toBe(511);
  expect(result.state.stalledSince).toBeNull();
});

test('one unchanged sample inside the grace window is not a stall', () => {
  let state = sample({}, 500, T0).state;
  const result = sample(state, 500, T0 + 30 * SEC);
  expect(result.status).toBe('healthy');
  expect(result.alert).toBe(false);
  expect(result.state.unchangedSamples).toBe(1);
});

test('height unchanged across consecutive samples past the threshold alerts', () => {
  let state = sample({}, 500, T0).state;
  state = sample(state, 500, T0 + MIN).state;
  const result = sample(state, 500, T0 + 3 * MIN + 5 * SEC);
  expect(result.status).toBe('stalled');
  expect(result.alert).toBe(true);
  expect(result.recovery).toBe(false);
  expect(result.detail).toMatch(/STALL at height 500/);
  expect(result.state.stalledSince).toBe(new Date(T0 + 3 * MIN + 5 * SEC).toISOString());
});

test('a persistent stall does not re-alert every minute and repeats on the window', () => {
  const stalled = {
    lastHeight: 500,
    lastProgressAt: new Date(T0).toISOString(),
    unchangedSamples: 4,
    status: 'stalled',
    stalledSince: new Date(T0 + 3 * MIN).toISOString(),
    lastAlertAt: new Date(T0 + 3 * MIN).toISOString(),
  };

  expect(sample(stalled, 500, T0 + 30 * MIN).alert).toBe(false);
  expect(sample(stalled, 500, T0 + 64 * MIN).alert).toBe(true);
});

test('height advancing after a stall announces recovery exactly once', () => {
  const stalled = {
    lastHeight: 500,
    lastProgressAt: new Date(T0).toISOString(),
    unchangedSamples: 5,
    status: 'stalled',
    stalledSince: new Date(T0 + 3 * MIN).toISOString(),
    lastAlertAt: new Date(T0 + 3 * MIN).toISOString(),
  };

  const recovered = sample(stalled, 501, T0 + 10 * MIN);
  expect(recovered.status).toBe('healthy');
  expect(recovered.recovery).toBe(true);
  expect(recovered.alert).toBe(false);

  const healthyAgain = sample(recovered.state, 502, T0 + 11 * MIN);
  expect(healthyAgain.recovery).toBe(false);
});

test('a single RPC failure is tolerated; two consecutive failures alert as rpc-down', () => {
  const baseline = sample({}, 500, T0).state;
  const first = evaluateSample(baseline, { height: null, reason: 'ECONNREFUSED' }, { now: T0 + MIN });
  expect(first.status).toBe('healthy');
  expect(first.alert).toBe(false);

  const second = evaluateSample(first.state, { height: null, reason: 'ECONNREFUSED' }, { now: T0 + 2 * MIN });
  expect(second.status).toBe('rpc-down');
  expect(second.alert).toBe(true);
  expect(second.detail).toMatch(/consecutive samples/);
});

test('an RPC failure while stalled holds the stalled status and recovers on height progress', () => {
  const stalled = {
    lastHeight: 500,
    lastProgressAt: new Date(T0).toISOString(),
    unchangedSamples: 5,
    status: 'stalled',
    stalledSince: new Date(T0 + 3 * MIN).toISOString(),
    lastAlertAt: new Date(T0 + 3 * MIN).toISOString(),
  };
  const blip = evaluateSample(stalled, { height: null, reason: 'timeout' }, { now: T0 + 10 * MIN });
  expect(blip.status).toBe('stalled');
  expect(blip.recovery).toBe(false);

  const recovered = sample(blip.state, 501, T0 + 11 * MIN);
  expect(recovered.status).toBe('healthy');
  expect(recovered.recovery).toBe(true);
});

test('height moving backwards is treated as a stall immediately', () => {
  let state = sample({}, 500, T0).state;
  const result = sample(state, 480, T0 + MIN);
  expect(result.status).toBe('stalled');
  expect(result.alert).toBe(true);
  expect(result.detail).toMatch(/moved backwards: 500 → 480/);
});
