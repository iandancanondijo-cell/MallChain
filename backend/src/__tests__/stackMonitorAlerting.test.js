/**
 * The stack monitor's only judgement is "is this run worth an email".
 *
 * Two ways to get that wrong, and the stack has already produced both: the
 * auto-healing guard ran every few minutes and restarted services during a
 * chain replay (2026-11-09), and after it was paused nothing reported the
 * hosting suspension at all until someone found it by hand. So the rule is
 * tested in isolation: mail on a transition, stay quiet while the picture is
 * unchanged, repeat on a bounded cadence if the outage persists, and say so
 * when surfaces come back.
 */

const { decideNotifications } = require('../../scripts/stack-monitor');

const T0 = Date.parse('2026-11-14T06:00:00.000Z');
const HOUR = 3600_000;

function decide(overrides) {
  return decideNotifications({
    previousFailures: {},
    currentFailures: {},
    lastAlertAt: null,
    now: T0,
    repeatMs: 6 * HOUR,
    ...overrides,
  });
}

test('the first failing run alerts and names what broke', () => {
  const result = decide({ currentFailures: { 'frontend:public': '302 → suspendedpage.cgi' } });

  expect(result.alert).toBe(true);
  expect(result.newlyFailed).toEqual(['frontend:public']);
  expect(result.notifyRecovery).toBe(false);
});

test('a healthy run with nothing in the history is silent', () => {
  const result = decide();

  expect(result).toMatchObject({ alert: false, notifyRecovery: false, newlyFailed: [], recovered: [] });
});

test('the same outage does not re-alert on every cron pass', () => {
  // Left to run every 10 minutes, a per-run rule would produce 144 emails a day
  // for one incident, which is how a monitor stops being read.
  const failures = { 'frontend:public': '302 → suspendedpage.cgi' };
  const result = decide({
    previousFailures: failures,
    currentFailures: failures,
    lastAlertAt: new Date(T0 - 20 * 60_000).toISOString(),
  });

  expect(result.alert).toBe(false);
  expect(result.notifyRecovery).toBe(false);
});

test('a persistent outage repeats once the repeat window has passed', () => {
  const failures = { 'frontend:public': '302 → suspendedpage.cgi' };

  expect(decide({
    previousFailures: failures,
    currentFailures: failures,
    lastAlertAt: new Date(T0 - 5.9 * HOUR).toISOString(),
  }).alert).toBe(false);

  expect(decide({
    previousFailures: failures,
    currentFailures: failures,
    lastAlertAt: new Date(T0 - 6.1 * HOUR).toISOString(),
  }).alert).toBe(true);
});

test('a change in which surfaces are down alerts even when the count is the same', () => {
  // The API going dark while the frontend recovers is a different incident and
  // must not be swallowed by a "still down, still two failures" comparison.
  const result = decide({
    previousFailures: { 'frontend:public': 'suspended', 'redis': 'refused' },
    currentFailures: { 'frontend:public': 'suspended', 'api:public': 'HTTP 502' },
    lastAlertAt: new Date(T0 - 3 * HOUR).toISOString(),
  });

  expect(result.alert).toBe(true);
  expect(result.newlyFailed).toEqual(['api:public']);
  expect(result.recovered).toEqual(['redis']);
  // Partial recovery while something is still down is not a recovery notice.
  expect(result.notifyRecovery).toBe(false);
});

test('the run that finds everything healthy again sends the recovery notice', () => {
  const result = decide({
    previousFailures: { 'frontend:public': 'suspended', 'backend:local': 'ECONNREFUSED' },
    currentFailures: {},
    lastAlertAt: new Date(T0 - HOUR).toISOString(),
  });

  expect(result.notifyRecovery).toBe(true);
  expect(result.alert).toBe(false);
  expect(result.recovered.sort()).toEqual(['backend:local', 'frontend:public']);
});

test('a recovery notice is not repeated once the stack has been clear', () => {
  expect(decide({ previousFailures: {}, currentFailures: {} }).notifyRecovery).toBe(false);
});

test('probes that could not decide are not failures', () => {
  // main() only puts ok:false checks into currentFailures, so an UNKNOWN
  // (chain RPC unresponsive to one sample, mongoose missing) degrades the
  // printed status without ever mailing. Empty failures => no alert.
  const result = decide({ previousFailures: {}, currentFailures: {}, lastAlertAt: null });
  expect(result.alert).toBe(false);
});

test('defaults: a bare call neither alerts nor claims recovery', () => {
  expect(decideNotifications({})).toMatchObject({ alert: false, notifyRecovery: false });
});
