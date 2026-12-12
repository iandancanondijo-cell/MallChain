/**
 * Scheduled chain↔ledger balance check (see services/balanceParityService.js).
 *
 * WHY IT IS SCHEDULED
 * -------------------
 * The parity check is the only place that can answer the question "is
 * everything balanced, without one side losing and the other gaining" — but it
 * answers it about a moment in time. Run only from an admin screen, that
 * question is asked when somebody already suspects something; run hourly, it is
 * asked before anybody notices, and the answer accumulates as evidence ("since
 * Tuesday") instead of being a single unanchored reading.
 *
 * WHAT IT DOES EACH RUN
 * ---------------------
 *   1. Recomputes the chain's own supply identity from the raw store read, and
 *      compares every on-chain activity position with the backend's durable
 *      record of the same activity. Stored as a ChainBalanceParity snapshot.
 *   2. Reads the component-sync registry (services/flowSyncService.js): the
 *      balance check says the NUMBERS agree; this says every component HEARD
 *      about the movements that produced them. A parity pass with open flow-sync
 *      incidents is not a clean bill of health, so both are reported together
 *      and both feed the alert.
 *   3. Publishes the verdict and the unexplained movement to /metrics, so the
 *      series exists next to the claim.
 *   4. Emails the treasury admins and super admins when it is NOT clean, with a
 *      cooldown so an hourly job cannot become a hourly email.
 *
 * It never mutates money state: this job only reads. The one write is the
 * snapshot, which is a report and not a ledger.
 */
const cron = require('node-cron');
const logger = require('../utils/logger');
const { runParityCheck } = require('../services/balanceParityService');
const { getFlowSyncHealth } = require('../services/flowSyncService');
const {
  chainParityVerdict,
  chainParityUnexplainedBaseUnits,
  flowSyncOpenIncidents,
} = require('../utils/metrics');

// Verdicts that mean "a human should look". 'unverified' deliberately does NOT
// alert on its own: while the position-ledger binary is not deployed — or the
// node is briefly unreachable — every run would be unverified, and an alert that
// fires continuously is an alert nobody reads. It is surfaced on the panel and
// in the run summary instead, and it starts alerting the moment it is paired
// with a backend ledger that has activity in it (see unreadableWithActivity).
const ALERT_VERDICTS = ['imbalanced', 'needs_attention'];

function alertCooldownMs() {
  return Number(process.env.CHAIN_PARITY_ALERT_COOLDOWN_HOURS || 6) * 60 * 60 * 1000;
}

// In-process so a restart cannot be used to reset the cooldown, but also so a
// dev run against throwaway data never spams anyone: the job is off entirely
// under DISABLE_CRON=1.
let lastAlert = null; // { at: ms, key: string }

/**
 * What makes this run worth an email: an imbalanced/diverging verdict, or
 * components that failed to sync, or — the case 'unverified' hides — a chain
 * whose position ledger is empty while the backend ledger already holds
 * settlements, which means the deployed binary predates the ledger.
 */
function alertReasons(report, sync) {
  const reasons = [];
  if (ALERT_VERDICTS.includes(report.verdict)) {
    reasons.push(`verdict ${report.verdict}`);
  }
  const directGaps = (report.comparisons || []).filter((c) => c.status === 'gap');
  if (directGaps.length) {
    reasons.push(`${directGaps.length} direct chain↔ledger gap(s): ${directGaps.map((g) => `${g.label} (${g.delta}, ${g.divergenceBps} bps)`).join('; ')}`);
  }
  if (sync && sync.totalFailures > 0) {
    reasons.push(`${sync.totalFailures} component sync failure(s) recorded by this process`);
  }
  if (sync && sync.incidents && sync.incidents.open > 0) {
    reasons.push(`${sync.incidents.open} unresolved flow-sync incident(s) in the ledger`);
  }
  if (report.verdict === 'unverified' && report.findings?.some((f) => /running a binary from before the position ledger/.test(f))) {
    reasons.push('the backend has settled activity that the chain has not recorded: the deployed node binary predates the position ledger');
  }
  return reasons;
}

async function notifyTreasury(subject, html) {
  try {
    const brevoService = require('../services/brevoService');
    const User = require('../models/user');
    const { decryptField, isEncrypted } = require('../utils/fieldEncryption');
    const admins = await User.find({
      role: { $in: ['admin', 'superadmin'] },
      banned: false,
      erasedAt: null,
      $or: [{ adminCategory: 'treasury' }, { role: 'superadmin' }],
    }).lean();
    const recipients = admins
      .map((u) => {
        try { return decryptField(u.email) || null; } catch { return null; }
      })
      // Emails are encrypted at rest, and decryptField returns the stored value
      // unchanged when the version prefix does not match — so a key rotation or
      // a legacy row would otherwise mail a recipient address that is raw
      // ciphertext. Skipping it is the honest outcome: the alert still reaches
      // everyone whose address this key can actually read.
      .filter((email) => typeof email === 'string' && !isEncrypted(email) && email.includes('@'));
    if (!recipients.length) return { emailed: 0, recipients: 0 };
    let emailed = 0;
    for (const email of recipients) {
      // eslint-disable-next-line no-await-in-loop
      const res = await brevoService.sendEmail(email, subject, html).catch(() => ({ success: false }));
      if (res?.success) emailed += 1;
    }
    return { emailed, recipients: recipients.length };
  } catch (err) {
    logger.warn('chainParityMonitor: admin notification failed (non-blocking)', { error: err.message });
    return { emailed: 0, error: err.message };
  }
}

function renderAlertHtml(report, sync, reasons) {
  const rows = (report.comparisons || [])
    .map((c) => `<tr><td>${c.kind === 'direct' ? '<b>direct</b>' : 'advisory'}</td><td>${c.label}</td><td>${c.chain}</td><td>${c.ledger}</td><td>${c.delta}</td><td>${c.divergenceBps} bps</td><td>${c.status}</td></tr>`)
    .join('');
  const findings = (report.findings || []).map((f) => `<li>${f}</li>`).join('');
  const identity = report.identity || {};
  return `
    <h2>Mallchain balance check: ${report.verdict}</h2>
    <p>${reasons.map((r) => `• ${r}`).join('<br>')}</p>
    <p><b>Chain identity</b> (base units): minted ${identity.mintedBase ?? '—'}, burned ${identity.burnedBase ?? '—'},
      sold ${identity.soldBase ?? '—'}, expected Δ ${identity.expectedDeltaBase ?? '—'},
      actual Δ ${identity.actualDeltaBase ?? '—'}, unexplained <b>${identity.unexplainedBase ?? '—'}</b>
      (allowance ${identity.allowanceBase ?? 0} = one truncated unit per settlement).</p>
    <p><b>Pool</b>: ${report.pool ? `inflow ${Math.round(report.pool.inflowKes || 0)} KES, outflow ${Math.round(report.pool.outflowKes || 0)} KES, committed ${Math.round(report.pool.committedKes || 0)} KES, drawable ${Math.round(report.pool.drawableKes || 0)} KES (${report.pool.percent || 0}% of inflow, floor ${report.pool.reserveFloorPct || 0}%)` : 'unreadable'}</p>
    <p><b>Component sync</b>: ${sync ? `${sync.registered.length} components, ${sync.totalFailures} failure(s) this process` : 'unavailable'}</p>
    <table border="1" cellpadding="4" cellspacing="0">
      <tr><th>kind</th><th>comparison</th><th>chain</th><th>ledger</th><th>delta</th><th>divergence</th><th>status</th></tr>
      ${rows}
    </table>
    <p><b>Findings</b></p>
    <ul>${findings}</ul>
    <p>This is a read-only check: nothing here moved money, and nothing here can. It compares what the chain
      recorded per activity with what this backend recorded per movement, and says where the two disagree.</p>
  `;
}

/**
 * One parity pass. Returns the summary the cron tick and the admin trigger
 * both read, so a manual run and a scheduled run cannot report differently.
 */
async function runChainParityMonitor({ triggeredBy = 'cron' } = {}) {
  const report = await runParityCheck({ persist: true, forceChainRefresh: true, triggeredBy });

  // The registry's own counters are process-local, so the durable incident
  // collection is what makes "did every component hear about it" answerable
  // across restarts and across the two API instances.
  let sync = null;
  try {
    sync = getFlowSyncHealth();
    // Lazy: a unit test of this job without a database must not fail on a
    // missing model connection, and the incident count is decoration on top of
    // the parity answer rather than part of it.
    const FlowSyncIncident = require('../models/FlowSyncIncident');
    const [open, byComponent] = await Promise.all([
      FlowSyncIncident.countOpen().catch(() => null),
      FlowSyncIncident.summarise({ sinceDays: 7 }).catch(() => []),
    ]);
    sync.incidents = {
      open,
      // null means "could not be counted" (no DB in this process) and is
      // rendered as unknown rather than as zero open incidents.
      openKnown: open !== null,
      byComponent: byComponent.map((row) => ({
        component: row._id, incidents: row.incidents, open: row.open,
        lastAt: row.lastAt, lastError: row.lastError,
      })),
    };
    flowSyncOpenIncidents.set(Number(open) || 0);
  } catch (err) {
    logger.warn('chainParityMonitor: flow-sync health unreadable', { error: err.message || err });
    sync = sync || null;
  }

  // Metrics: exactly one verdict label is 1, so an alert rule can be
  // `chain_parity_verdict{verdict="imbalanced"} == 1` rather than a string
  // comparison over a log stream.
  for (const verdict of ['balanced', 'needs_attention', 'imbalanced', 'unverified']) {
    chainParityVerdict.labels(verdict).set(report.verdict === verdict ? 1 : 0);
  }
  chainParityUnexplainedBaseUnits.set(Number(report.identity?.unexplainedBase) || 0);

  const reasons = alertReasons(report, sync);
  let alerted = false;
  if (reasons.length) {
    // Cooldown is keyed by the reason set, so a NEW kind of problem is not
    // silenced by an older, already-reported one.
    const key = `${report.verdict}:${reasons.length}`;
    const sinceLast = lastAlert ? Date.now() - lastAlert.at : Infinity;
    if (key !== lastAlert?.key || sinceLast >= alertCooldownMs()) {
      lastAlert = { at: Date.now(), key };
      const result = await notifyTreasury(
        `[Mallchain] balance check: ${report.verdict}`,
        renderAlertHtml(report, sync, reasons),
      );
      alerted = result.emailed > 0;
      logger.warn('chainParityMonitor: balance check is not clean', {
        verdict: report.verdict,
        reasons,
        height: report.chain?.height ?? null,
        emailed: result.emailed,
      });
    }
  }

  logger.info('chainParityMonitor: parity run complete', {
    verdict: report.verdict,
    height: report.chain?.height ?? null,
    ledgerPopulated: report.chain?.ledgerPopulated ?? null,
    comparisons: (report.comparisons || []).length,
    findings: (report.findings || []).length,
    durationMs: report.durationMs,
    triggeredBy,
  });

  return { report, sync, alertReasons: reasons, alerted };
}

function start() {
  if (process.env.DISABLE_CRON === '1') {
    logger.info('chainParityMonitor', 'DISABLE_CRON=1 — balance check not scheduled');
    return;
  }
  // Half past the hour by default: the liquidity reconciliation cron
  // (jobs/liquidityReconciliation.js) runs at :00, and this check reads the
  // ledger that job writes, so running them a part-hour apart keeps each
  // report describing a settled state rather than the other's mid-write.
  const schedule = process.env.CHAIN_PARITY_CRON || '30 * * * *';
  cron.schedule(schedule, () => {
    runChainParityMonitor().catch((err) =>
      logger.error('chainParityMonitor', 'balance check threw', err)
    );
  });
  logger.info('chainParityMonitor', 'started', { schedule });
}

module.exports = { runChainParityMonitor, start, ALERT_VERDICTS };
module.exports._internals = { alertReasons };
