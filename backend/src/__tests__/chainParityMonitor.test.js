/* eslint-env node */
/* global require, module, describe, test, expect, beforeEach, afterEach, jest */
/**
 * The scheduled balance check (jobs/chainParityMonitor.js).
 *
 * What is asserted here is the alerting decision, because that is the part
 * with a side effect: the parity report itself is tested in
 * balanceParityService.test.js, and this job's whole job is to notice a dirty
 * run, say why, and get it in front of a human exactly once per problem.
 *
 * Two behaviours are deliberately pinned because they are the two ways an
 * hourly alerting job becomes useless:
 *   - 'unverified' alone must NOT email. While the position-ledger binary is
 *     not deployed every run is unverified, and an alert that fires every hour
 *     is an alert nobody reads.
 *   - the cooldown is keyed by the reason set, so a NEW kind of problem is
 *     never silenced by an older, already-reported one.
 */
const mockSets = { verdicts: new Map(), unexplained: null, openIncidents: null };

jest.mock('../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

jest.mock('../utils/metrics', () => ({
  chainParityVerdict: {
    labels: jest.fn((verdict) => ({ set: (value) => { mockSets.verdicts.set(verdict, value); } })),
  },
  chainParityUnexplainedBaseUnits: { set: (value) => { mockSets.unexplained = value; } },
  flowSyncOpenIncidents: { set: (value) => { mockSets.openIncidents = value; } },
}));

jest.mock('../services/balanceParityService', () => ({ runParityCheck: jest.fn() }));
jest.mock('../services/flowSyncService', () => ({ getFlowSyncHealth: jest.fn() }));

jest.mock('../models/FlowSyncIncident', () => ({
  countOpen: jest.fn().mockResolvedValue(0),
  summarise: jest.fn().mockResolvedValue([]),
}));

jest.mock('../services/brevoService', () => ({ sendEmail: jest.fn().mockResolvedValue({ success: true }) }));
jest.mock('../models/user', () => ({ find: jest.fn() }));
jest.mock('../utils/fieldEncryption', () => ({
  decryptField: jest.fn((value) => value),
  isEncrypted: jest.fn(() => false),
}));

jest.mock('node-cron', () => ({ schedule: jest.fn() }));

// Every mock is re-required after jest.resetModules(), because the job's
// alert cooldown is module state: a suite that shares one instance would see
// the previous case's cooldown and read suppression that is not there.
let cron, logger, brevoService, User, fieldEncryption, FlowSyncIncident;
let runParityCheck, getFlowSyncHealth, monitor, alertReasons;

const PRE_LEDGER_FINDING = '…yet the backend ledger already holds 40 credited purchases'
  + ' and 12 completed sales: this chain is running a binary from before the position ledger';

// User.find(...) is a query, and notifyTreasury reads it with .lean(), so the
// mock has to be chainable rather than a bare promise.
function mockAdminRoster(admins) {
  User.find.mockReturnValue({ lean: () => Promise.resolve(admins) });
}

function mockUnreadableRoster(error) {
  User.find.mockReturnValue({ lean: () => Promise.reject(new Error(error)) });
}

function cleanSync(over = {}) {
  return {
    registered: ['pool-ledger', 'buy-gate', 'market-feed', 'wallet-sync', 'chain-position'],
    totalFailures: 0,
    components: [],
    incidents: { open: 0, openKnown: true, byComponent: [] },
    ...over,
  };
}

function cleanReport(over = {}) {
  return {
    verdict: 'balanced',
    comparisons: [],
    findings: [],
    identity: { mintedBase: 10_000_000, burnedBase: 0, soldBase: 0, expectedDeltaBase: 10_000_000, actualDeltaBase: 10_000_000, unexplainedBase: 0, allowanceBase: 12 },
    chain: { height: 1234, ledgerPopulated: true },
    pool: { inflowKes: 100000, outflowKes: 30000, committedKes: 5000, drawableKes: 55000, percent: 65, reserveFloorPct: 20 },
    durationMs: 250,
    ...over,
  };
}

const originalEnv = { ...process.env };

beforeEach(() => {
  jest.resetModules();
  cron = require('node-cron');
  logger = require('../utils/logger');
  brevoService = require('../services/brevoService');
  User = require('../models/user');
  fieldEncryption = require('../utils/fieldEncryption');
  FlowSyncIncident = require('../models/FlowSyncIncident');
  ({ runParityCheck } = require('../services/balanceParityService'));
  ({ getFlowSyncHealth } = require('../services/flowSyncService'));
  monitor = require('../jobs/chainParityMonitor');
  ({ alertReasons } = monitor._internals);
  mockSets.verdicts.clear();
  mockSets.unexplained = null;
  mockSets.openIncidents = null;
  runParityCheck.mockResolvedValue(cleanReport());
  getFlowSyncHealth.mockReturnValue(cleanSync());
  FlowSyncIncident.countOpen.mockResolvedValue(0);
  FlowSyncIncident.summarise.mockResolvedValue([]);
  mockAdminRoster([{ email: 'treasury@mallchain.network' }]);
  brevoService.sendEmail.mockResolvedValue({ success: true });
  fieldEncryption.decryptField.mockImplementation((value) => value);
  fieldEncryption.isEncrypted.mockImplementation(() => false);
  process.env = { ...originalEnv };
  delete process.env.CHAIN_PARITY_ALERT_COOLDOWN_HOURS;
});

afterEach(() => {
  process.env = { ...originalEnv };
});

describe('what makes a run worth an email', () => {
  test('a clean run has no reason to wake anyone', () => {
    expect(alertReasons(cleanReport(), cleanSync())).toEqual([]);
  });

  test('the alerting verdicts are the ones a human must look at', () => {
    expect(monitor.ALERT_VERDICTS).toEqual(['imbalanced', 'needs_attention']);
    expect(alertReasons(cleanReport({ verdict: 'imbalanced' }), cleanSync())).toEqual(['verdict imbalanced']);
    expect(alertReasons(cleanReport({ verdict: 'needs_attention' }), cleanSync())).toEqual(['verdict needs_attention']);
  });

  test('unverified alone does NOT alert — but unverified with unsettled backend activity does', () => {
    // Every hour, for as long as the deployed binary predates the position
    // ledger, the verdict is 'unverified'. Emailing on that would be noise
    // that hides the one case that is not noise.
    expect(alertReasons(cleanReport({ verdict: 'unverified' }), cleanSync())).toEqual([]);

    const reasons = alertReasons(
      cleanReport({ verdict: 'unverified', findings: ['the position ledger is present but empty', PRE_LEDGER_FINDING] }),
      cleanSync(),
    );
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(/deployed node binary predates the position ledger/);
  });

  test('a direct chain↔ledger gap is quoted with its delta and bps', () => {
    const report = cleanReport({
      verdict: 'needs_attention',
      comparisons: [
        { label: 'Sell volume', status: 'gap', delta: 10, divergenceBps: 10000, kind: 'direct' },
        { label: 'Fiat into the pool', status: 'advisory', delta: 620, divergenceBps: 10000, kind: 'advisory' },
      ],
    });
    const reasons = alertReasons(report, cleanSync());
    expect(reasons).toHaveLength(2);
    expect(reasons[1]).toMatch(/^1 direct chain↔ledger gap\(s\): Sell volume \(10, 10000 bps\)$/);
  });

  test('sync failures and open incidents are both reasons', () => {
    expect(alertReasons(cleanReport(), cleanSync({ totalFailures: 3 })))
      .toEqual(['3 component sync failure(s) recorded by this process']);
    expect(alertReasons(cleanReport(), cleanSync({ incidents: { open: 2, openKnown: true, byComponent: [] } })))
      .toEqual(['2 unresolved flow-sync incident(s) in the ledger']);
    // An incident count that could not be taken is not an incident count of 2.
    expect(alertReasons(cleanReport(), cleanSync({ incidents: { open: null, openKnown: false, byComponent: [] } })))
      .toEqual([]);
  });

  test('it survives a run with no sync view at all', () => {
    expect(alertReasons(cleanReport({ verdict: 'imbalanced' }), null)).toEqual(['verdict imbalanced']);
  });
});

describe('one parity run', () => {
  test('it re-reads the chain, persists the snapshot and publishes the verdict', async () => {
    runParityCheck.mockResolvedValue(cleanReport({ identity: { ...cleanReport().identity, unexplainedBase: 0 } }));
    const { report, sync, alertReasons, alerted } = await monitor.runChainParityMonitor({ triggeredBy: 'admin:iandcanondijo@example.com' });

    expect(runParityCheck).toHaveBeenCalledWith({
      persist: true, forceChainRefresh: true, triggeredBy: 'admin:iandcanondijo@example.com',
    });
    expect(report.verdict).toBe('balanced');
    expect(alertReasons).toEqual([]);
    expect(alerted).toBe(false);
    expect(brevoService.sendEmail).not.toHaveBeenCalled();

    // Exactly one verdict label is 1, so an alert rule can compare numbers.
    expect(mockSets.verdicts.get('balanced')).toBe(1);
    expect(mockSets.verdicts.get('imbalanced')).toBe(0);
    expect(mockSets.verdicts.get('needs_attention')).toBe(0);
    expect(mockSets.verdicts.get('unverified')).toBe(0);
    expect(mockSets.unexplained).toBe(0);
    expect(sync.incidents).toEqual({ open: 0, openKnown: true, byComponent: [] });
    expect(mockSets.openIncidents).toBe(0);
  });

  test('the per-component incident summary is reshaped for the panel', async () => {
    FlowSyncIncident.countOpen.mockResolvedValue(4);
    FlowSyncIncident.summarise.mockResolvedValue([
      { _id: 'market-feed', incidents: 3, open: 2, lastAt: new Date('2026-11-17T09:00:00Z'), lastError: 'socket room missing' },
      { _id: 'pool-ledger', incidents: 1, open: 2, lastAt: new Date('2026-11-16T09:00:00Z'), lastError: 'cache drop failed' },
    ]);

    const { sync } = await monitor.runChainParityMonitor();
    expect(sync.incidents.open).toBe(4);
    expect(sync.incidents.byComponent).toEqual([
      { component: 'market-feed', incidents: 3, open: 2, lastAt: new Date('2026-11-17T09:00:00Z'), lastError: 'socket room missing' },
      { component: 'pool-ledger', incidents: 1, open: 2, lastAt: new Date('2026-11-16T09:00:00Z'), lastError: 'cache drop failed' },
    ]);
    expect(mockSets.openIncidents).toBe(4);
  });

  test('an incident collection that cannot be read is unknown, not zero', async () => {
    FlowSyncIncident.countOpen.mockRejectedValue(new Error('mongo down'));
    FlowSyncIncident.summarise.mockRejectedValue(new Error('mongo down'));

    const { sync } = await monitor.runChainParityMonitor();
    expect(sync.incidents).toEqual({ open: null, openKnown: false, byComponent: [] });
    expect(mockSets.openIncidents).toBe(0);   // Number(null) || 0 — the gauge reports no counted incidents
  });

  test('a flow-sync view that cannot be taken does not stop the balance answer', async () => {
    getFlowSyncHealth.mockImplementation(() => { throw new Error('registry unavailable'); });
    const { sync, report } = await monitor.runChainParityMonitor();
    expect(sync).toBeNull();
    expect(report.verdict).toBe('balanced');
    expect(logger.warn).toHaveBeenCalledWith('chainParityMonitor: flow-sync health unreadable', { error: 'registry unavailable' });
  });
});

describe('notifying the humans who can act', () => {
  test('an imbalanced run emails the treasury, with the numbers in the body', async () => {
    runParityCheck.mockResolvedValue(cleanReport({
      verdict: 'imbalanced',
      comparisons: [{ label: 'Cash-out burns', kind: 'direct', chain: 50, ledger: 0, delta: 50, divergenceBps: 10000, status: 'gap' }],
      findings: ['50000000 base units of supply moved with no recorded activity'],
      identity: { mintedBase: 100_000_000, burnedBase: 10_000_000, soldBase: 5_000_000, expectedDeltaBase: 85_000_000, actualDeltaBase: 100_000_000, unexplainedBase: 15_000_000, allowanceBase: 12 },
    }));

    const { alerted, alertReasons } = await monitor.runChainParityMonitor({ triggeredBy: 'cron' });

    expect(alerted).toBe(true);
    expect(alertReasons[0]).toBe('verdict imbalanced');
    expect(User.find).toHaveBeenCalledWith(expect.objectContaining({
      role: { $in: ['admin', 'superadmin'] },
      banned: false,
      erasedAt: null,
    }));
    expect(brevoService.sendEmail).toHaveBeenCalledTimes(1);
    const [to, subject, html] = brevoService.sendEmail.mock.calls[0];
    expect(to).toBe('treasury@mallchain.network');
    expect(subject).toBe('[Mallchain] balance check: imbalanced');
    expect(html).toMatch(/Mallchain balance check: imbalanced/);
    expect(html).toMatch(/unexplained <b>15000000<\/b>/);
    expect(html).toMatch(/allowance 12 = one truncated unit per settlement/);
    expect(html).toMatch(/Cash-out burns/);
    expect(html).toMatch(/5 components, 0 failure\(s\) this process/);
    expect(html).toMatch(/This is a read-only check/);
    // …and the run is logged as a warning, not buried as info.
    expect(logger.warn).toHaveBeenCalledWith('chainParityMonitor: balance check is not clean', expect.objectContaining({
      verdict: 'imbalanced', height: 1234, emailed: 1,
    }));
  });

  test('a recipient whose address this key cannot read is skipped, not mailed ciphertext', async () => {
    // decryptField hands back the stored value when the version prefix does
    // not match, so without this filter a key rotation would produce an
    // envelope addressed to raw ciphertext — and a recipient that does not
    // exist. The alert still reaches everyone this key CAN read.
    fieldEncryption.isEncrypted.mockImplementation((value) => String(value).startsWith('v1:'));
    fieldEncryption.decryptField.mockImplementation((value) => {
      if (String(value).startsWith('boom')) throw new Error('unreadable');
      return value;
    });
    mockAdminRoster([
      { email: 'v1:9kQ2encryptedX' },
      { email: 'boom:cannot-decrypt' },
      { email: 'super@mallchain.network' },
    ]);
    runParityCheck.mockResolvedValue(cleanReport({ verdict: 'imbalanced' }));

    const { alerted } = await monitor.runChainParityMonitor({ triggeredBy: 'cron' });

    expect(alerted).toBe(true);
    expect(brevoService.sendEmail).toHaveBeenCalledTimes(1);
    expect(brevoService.sendEmail.mock.calls[0][0]).toBe('super@mallchain.network');
  });

  test('the cooldown is keyed by the reason set, so a new problem still gets through', async () => {
    process.env.CHAIN_PARITY_ALERT_COOLDOWN_HOURS = '6';
    runParityCheck.mockResolvedValue(cleanReport({ verdict: 'imbalanced' }));

    await monitor.runChainParityMonitor();
    await monitor.runChainParityMonitor();
    expect(brevoService.sendEmail).toHaveBeenCalledTimes(1);

    // Same verdict, more reasons: a different problem, so it is not silenced
    // by the one already reported.
    runParityCheck.mockResolvedValue(cleanReport({
      verdict: 'imbalanced',
      comparisons: [{ label: 'Sell volume', kind: 'direct', chain: 10, ledger: 0, delta: 10, divergenceBps: 10000, status: 'gap' }],
    }));
    await monitor.runChainParityMonitor();
    expect(brevoService.sendEmail).toHaveBeenCalledTimes(2);

    // …and repeating THAT shape is what the cooldown suppresses.
    await monitor.runChainParityMonitor();
    expect(brevoService.sendEmail).toHaveBeenCalledTimes(2);
  });

  test('a zero-hour cooldown restores hourly mail, which is what the env is for', async () => {
    process.env.CHAIN_PARITY_ALERT_COOLDOWN_HOURS = '0';
    runParityCheck.mockResolvedValue(cleanReport({ verdict: 'imbalanced' }));
    await monitor.runChainParityMonitor();
    await monitor.runChainParityMonitor();
    expect(brevoService.sendEmail).toHaveBeenCalledTimes(2);
  });

  test('no recipients means no mail, and no crash', async () => {
    mockAdminRoster([]);
    runParityCheck.mockResolvedValue(cleanReport({ verdict: 'imbalanced' }));
    const { alerted } = await monitor.runChainParityMonitor();
    expect(alerted).toBe(false);
    expect(brevoService.sendEmail).not.toHaveBeenCalled();
  });

  test('a mail failure is reported and never fails the run', async () => {
    runParityCheck.mockResolvedValue(cleanReport({ verdict: 'imbalanced' }));
    brevoService.sendEmail.mockRejectedValue(new Error('brevo 530'));
    const { alerted } = await monitor.runChainParityMonitor();
    expect(alerted).toBe(false);   // nothing reached anybody
  });

  test('an unreadable admin roster degrades to no mail, with the reason logged', async () => {
    runParityCheck.mockResolvedValue(cleanReport({ verdict: 'imbalanced' }));
    mockUnreadableRoster('mongo down');
    const { alerted } = await monitor.runChainParityMonitor();
    expect(alerted).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith('chainParityMonitor: admin notification failed (non-blocking)', { error: 'mongo down' });
  });
});

describe('scheduling', () => {
  // The file's own beforeEach restores the ambient environment, so a suite run
  // with DISABLE_CRON=1 exported (the usual way this project is tested) used to
  // leave `process.env.DISABLE_CRON === '1'` in place for the override test
  // below — and it then asserted a schedule that `start()` correctly refused to
  // install. Each scheduling case states the environment it means.
  beforeEach(() => {
    delete process.env.DISABLE_CRON;
    delete process.env.CHAIN_PARITY_CRON;
  });

  test('DISABLE_CRON=1 keeps the balance check off entirely', () => {
    process.env.DISABLE_CRON = '1';
    monitor.start();
    expect(cron.schedule).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith('chainParityMonitor', 'DISABLE_CRON=1 — balance check not scheduled');
  });

  test('it runs half past the hour by default, away from the reconciliation cron', () => {
    monitor.start();
    expect(cron.schedule).toHaveBeenCalledWith('30 * * * *', expect.any(Function));
    expect(logger.info).toHaveBeenCalledWith('chainParityMonitor', 'started', { schedule: '30 * * * *' });
  });

  test('a per-job override is honoured, and a tick that throws is caught', async () => {
    process.env.CHAIN_PARITY_CRON = '15 * * * *';
    monitor.start();
    expect(cron.schedule).toHaveBeenCalledWith('15 * * * *', expect.any(Function));

    runParityCheck.mockRejectedValue(new Error('node unreachable'));
    const [, tick] = cron.schedule.mock.calls[0];
    tick();
    // The cron wrapper swallows the rejection so one bad hour cannot kill the
    // schedule — which is exactly why it has to be logged when it happens.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(logger.error).toHaveBeenCalledWith('chainParityMonitor', 'balance check threw', expect.any(Error));
  });
});
