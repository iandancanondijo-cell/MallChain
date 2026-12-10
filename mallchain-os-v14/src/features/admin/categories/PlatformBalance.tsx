/**
 * The Platform window's "Balance & flow sync" section.
 *
 * WHY THIS EXISTS AT ALL
 * ----------------------
 * Two questions decide whether a discrepancy between the economics screens and
 * the chain is real: *does the chain agree with this backend* (balance parity,
 * backend/src/services/balanceParityService.js) and *did every component hear
 * about the movements that produced the numbers* (flow sync,
 * backend/src/services/flowSyncService.js). Both answers existed only as JSON on
 * an admin route nobody opened, which in practice means nobody acted on them.
 * This is that surface.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 * --------------------------------
 *   • Poll the node. `GET /balance-parity` returns the STORED report. A fresh
 *     pass costs seven chain reads, so it happens on the hourly cron
 *     (jobs/chainParityMonitor.js) or when an operator presses the button — never
 *     on a page load or a poll tick.
 *   • Move money. Nothing here can. Both services are read-only over the node and
 *     over Mongo, and a re-sync replays cache invalidations and socket pushes over
 *     rows the journal already settled — so a missed component is re-told rather
 *     than re-settled.
 *   • Present an unreadable chain as a clean one. `unverified` renders as its own
 *     state with its reason. Reporting "balanced" while the position ledger is
 *     missing would be the exact dishonesty the checker exists to prevent.
 */
import { useState } from 'react';
import { adminApi } from '../../../services/adminApi';
import type {
  BalanceParityView,
  FlowSyncHealth,
  ParityVerdict,
} from '../../../services/adminApi';
import { fmtNum, toast } from '../../../components/ui';
import { AdminErrorBanner, collectErrors, useAdminPoller } from '../adminShared';

/** 1 MLCNS = 1e6 base units — the denomination every chain amount is stored in. */
const BASE_UNITS_PER_MLCNS = 1_000_000;
/** On-chain KES is kept in cents. */
const CENTS_PER_KES = 100;

const VERDICT_CHIP: Record<ParityVerdict, string> = {
  balanced: 'green',
  needs_attention: 'gold',
  imbalanced: 'red',
  unverified: 'grey',
};

function timeAgo(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/**
 * Base units → a display MLCNS string. Never `fmtNum` of the raw figure: a
 * reader comparing this card against `/chain/position` must see the same number
 * the chain holds, divided, not a rounded guess.
 */
function microMlcns(baseUnits: number | null | undefined): string {
  if (baseUnits === null || baseUnits === undefined || !Number.isFinite(baseUnits)) return '—';
  return fmtNum(Number((baseUnits / BASE_UNITS_PER_MLCNS).toFixed(6)));
}

export default function BalanceSection() {
  const [view, setView] = useState<BalanceParityView | null>(null);
  const [sync, setSync] = useState<FlowSyncHealth | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<'check' | 'monitor' | 'resync' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [errors, setErrors] = useState<ReturnType<typeof collectErrors>>([]);

  const load = async () => {
    if (!view && !sync) setLoading(true);
    const [parity, health] = await Promise.all([
      adminApi.getBalanceParity(),
      adminApi.getFlowSyncHealth(),
    ]);
    if (parity.ok && parity.data) setView(parity.data);
    // The registry has its own endpoint because it answers a different question
    // from the stored report: the report is chain-vs-Mongo state, this is whether
    // this process kept up with it. One failing does not invalidate the other,
    // but both failures must remain visible at the same time.
    if (health.ok && health.data) setSync(health.data);
    setErrors(collectErrors([
      ['balance parity', parity],
      ['flow-sync health', health],
    ]));
    setLoading(false);
  };

  // No separate mount fetch: useAdminPoller already performs the initial load,
  // and calling load() from an effect as well made every mount cost two parity
  // reads and two health reads instead of one.
  useAdminPoller(() => void load(), 120000);

  const runCheck = async (viaMonitor: boolean) => {
    setBusy(viaMonitor ? 'monitor' : 'check');
    setNotice(null);
    const r = await adminApi.refreshBalanceParity(viaMonitor);
    setBusy(null);
    if (r.ok && r.data) {
      const { report } = r.data;
      const message = viaMonitor
        ? `Ran through the monitor: verdict ${report.verdict}`
          + `${report.findings.length ? ` · ${report.findings.length} finding(s)` : ''}`
          // `alerted:false` with reasons present is the cooldown or an unreadable
          // roster, not a silent pass — saying which is the difference between an
          // operator trusting the alert path and guessing at it.
          + `${r.data.alerted ? ' · treasury mailed' : r.data.alertReasons.length ? ' · reasons present, nobody mailed (cooldown or no readable recipient)' : ''}`
        : `Check run: verdict ${report.verdict} · ${report.comparisons.length} comparison(s) in ${report.durationMs}ms`;
      if (r.data.flowSync) setSync(r.data.flowSync);
      // Awaited rather than fired-and-forgotten: a check that repaints the cards
      // after the notice appears leaves a floating state update that outlives the
      // call, so a reader sees the verdict text before the panel it describes.
      await load();
      setNotice(message);
    } else {
      toast(r.error || 'The balance check could not be completed', false);
    }
  };

  const resync = async () => {
    setBusy('resync');
    const r = await adminApi.resyncFlows({ hours: 24 });
    setBusy(null);
    if (r.ok && r.data) {
      const message = `Re-told ${r.data.replayed} reserve-moving row(s) from the last 24h · ${r.data.failed} component failure(s). Caches and sockets only — nothing was settled twice.`;
      await load();
      setNotice(message);
    } else {
      toast(r.error || 'Resync could not run', false);
    }
  };

  const report = view?.latest ?? null;
  const identity = report?.identity ?? null;
  const unexplained = identity?.unexplainedBase ?? null;
  const allowance = identity?.allowanceBase ?? 0;
  const beyondAllowance = typeof unexplained === 'number' && Math.abs(unexplained) > allowance;
  const comparisons = report?.comparisons ?? [];
  // Direct rows gate the verdict; advisory rows explain a relationship. Showing
  // them sorted by kind rather than mixed keeps "this must agree" apart from
  // "these measure different things" — the distinction the whole layer rests on.
  const direct = comparisons.filter((c) => c.kind === 'direct');
  const advisory = comparisons.filter((c) => c.kind === 'advisory');
  const gaps = comparisons.filter((c) => c.status === 'gap');
  const openIncidents = sync?.incidents?.open ?? null;
  const fiatNetKes = identity ? (identity.kesInCents - identity.kesOutCents) / CENTS_PER_KES : null;

  return (
    <div className="card mt" data-testid="balance-section">
      <div className="sec-title">
        <h2>Balance &amp; flow sync</h2>
        <span className="sub">
          does the chain agree with this backend, and did every component hear about the movements
        </span>
        <button className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={() => void load()}>Refresh</button>
      </div>
      <AdminErrorBanner errors={errors} />

      <div className="stat-grid" style={{ marginBottom: 12 }}>
        <div className="card" data-testid="stat-verdict">
          <div className="card-label">Verdict</div>
          <div style={{ marginTop: 4 }}>
            <span className={`chip ${report ? VERDICT_CHIP[report.verdict] : 'grey'}`}>
              {report ? report.verdict : 'never run'}
            </span>
          </div>
          <div className="card-sub">
            {report
              ? `${timeAgo(report.computedAt)} · ${report.triggeredBy}${report.fresh === false ? ' · stored report, not a live read' : ''}`
              : 'no parity snapshot stored yet — run a check below'}
          </div>
        </div>
        <div className="card" data-testid="stat-unexplained">
          <div className="card-label">Unexplained supply movement</div>
          <div className="card-value" style={{ color: beyondAllowance ? 'var(--red)' : undefined }}>
            {identity ? `${microMlcns(unexplained)} MLCNS` : '—'}
          </div>
          <div className="card-sub">
            {identity
              ? `allowance ${fmtNum(allowance)} base units (one truncated unit per settlement)`
              : 'the chain half could not be measured'}
          </div>
        </div>
        <div className="card" data-testid="stat-gaps">
          <div className="card-label">Direct chain↔ledger gaps</div>
          <div className="card-value" style={{ color: gaps.length ? 'var(--red)' : undefined }}>
            {report ? fmtNum(gaps.length) : '—'}
          </div>
          <div className="card-sub">
            {report ? `of ${direct.length} direct comparison(s), tolerance ${report.toleranceBps} bps` : 'no comparison on record'}
          </div>
        </div>
        <div className="card" data-testid="stat-incidents">
          <div className="card-label">Open flow-sync incidents</div>
          <div className="card-value" style={{ color: openIncidents ? 'var(--red)' : undefined }}>
            {/* 'unknown' rather than 0: an incident count that could not be read
                is not an all-clear. */}
            {openIncidents === null ? 'unknown' : fmtNum(openIncidents)}
          </div>
          <div className="card-sub">
            {sync
              ? `${sync.components.length} components · ${fmtNum(sync.totalFailures)} failure(s) this process`
              : 'registry unreadable'}
          </div>
        </div>
      </div>

      {report && report.chain.available === false && (
        <div className="tiny" style={{ color: 'var(--txt-3)', marginBottom: 10 }}>
          Chain state unreadable ({report.chain.reason || 'no reason given'}) — the verdict is
          deliberately <b>unverified</b> rather than balanced.
        </div>
      )}
      {report && report.verdict === 'unverified' && report.chain.available !== false && (
        <div className="tiny" style={{ color: 'var(--txt-3)', marginBottom: 10 }}>
          The on-chain position ledger is {report.chain.ledgerPopulated ? 'present but incomplete' : 'empty on this node'}:
          the running binary predates it, so there is nothing on-chain to compare this backend&apos;s ledger
          against. That is neither an all-clear nor an alarm — it is an undeployed check.
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => void runCheck(false)}>
          {busy === 'check' ? 'Checking…' : 'Run balance check now'}
        </button>
        <button className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => void runCheck(true)}>
          {busy === 'monitor' ? 'Running (with alert)…' : 'Run as the hourly job would'}
        </button>
        <button className="btn btn-ghost btn-sm" disabled={busy !== null} onClick={() => void resync()}>
          {busy === 'resync' ? 'Re-syncing…' : 'Re-tell components (last 24h)'}
        </button>
        <span className="tiny" style={{ color: 'var(--txt-3)' }}>
          read-only — none of these can move money, and the only write is the snapshot
        </span>
      </div>
      {notice && <div className="tiny" style={{ marginTop: 10, color: 'var(--txt-2)' }}>{notice}</div>}

      {identity && (
        <div className="tiny" style={{ marginTop: 12, color: 'var(--txt-3)' }}>
          Chain identity (MLCNS): minted {microMlcns(identity.mintedBase)} · burned {microMlcns(identity.burnedBase)}
          {' '}· sold {microMlcns(identity.soldBase)} · expected Δ {microMlcns(identity.expectedDeltaBase)}
          {' '}· actual Δ {microMlcns(identity.actualDeltaBase)} · unexplained <b>{microMlcns(identity.unexplainedBase)}</b>
          {fiatNetKes !== null && <> · fiat net {fmtNum(Number(fiatNetKes.toFixed(2)))} KES</>}
        </div>
      )}

      {comparisons.length > 0 && (
        <table className="tbl" style={{ marginTop: 12 }}>
          <thead>
            <tr><th>kind</th><th>comparison</th><th>chain</th><th>ledger</th><th>Δ</th><th>divergence</th><th>status</th></tr>
          </thead>
          <tbody>
            {[...direct, ...advisory].map((row) => (
              <tr key={row.label}>
                <td className="tiny">{row.kind === 'direct' ? <b>direct</b> : 'advisory'}</td>
                <td className="tiny" style={{ maxWidth: 360 }} title={row.note}>{row.label}</td>
                <td className="num">{fmtNum(row.chain)}</td>
                <td className="num">{fmtNum(row.ledger)}</td>
                <td className="num">{fmtNum(row.delta)}</td>
                <td className="num">{row.divergenceBps} bps</td>
                <td><span className={`chip ${row.status === 'gap' ? 'red' : row.status === 'match' ? 'green' : 'grey'}`}>{row.status}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {sync && (
        <table className="tbl" style={{ marginTop: 12 }}>
          <thead>
            <tr><th>component</th><th>calls</th><th>ok</th><th>skipped</th><th>failed</th><th>resident here</th><th>last error</th></tr>
          </thead>
          <tbody>
            {sync.components.map((c) => (
              <tr key={c.id}>
                <td className="tiny">{c.name}</td>
                <td className="num">{fmtNum(c.calls)}</td>
                <td className="num">{fmtNum(c.successes)}</td>
                <td className="num">{fmtNum(c.skipped)}</td>
                <td className="num" style={{ color: c.failures ? 'var(--red)' : undefined }}>{fmtNum(c.failures)}</td>
                <td className="tiny">{c.resident ? 'yes' : 'no — target not loaded in this process'}</td>
                <td className="tiny" style={{ maxWidth: 300 }}>{c.lastError || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {report && report.findings.length > 0 && (
        <details style={{ marginTop: 12 }}>
          <summary className="tiny" style={{ color: 'var(--txt-2)' }}>
            {report.findings.length} finding(s) from the last check
          </summary>
          <ul style={{ marginTop: 8 }}>
            {report.findings.map((f) => (
              <li key={f} className="tiny" style={{ color: 'var(--txt-3)' }}>{f}</li>
            ))}
          </ul>
        </details>
      )}

      {view && view.history.length > 0 && (
        <div style={{ marginTop: 14 }}>
          <div className="card-label" style={{ marginBottom: 6 }}>Recent checks</div>
          <table className="tbl">
            <thead>
              <tr><th>when</th><th>verdict</th><th>height</th><th>unexplained (base)</th><th>findings</th><th>by</th></tr>
            </thead>
            <tbody>
              {view.history.map((row) => (
                <tr key={`${row.computedAt}-${row.verdict}-${row.height}`}>
                  <td className="tiny">{timeAgo(row.computedAt)}</td>
                  <td><span className={`chip ${VERDICT_CHIP[row.verdict]}`}>{row.verdict}</span></td>
                  <td className="num">{row.height ?? '—'}</td>
                  <td className="num">{row.unexplainedBase === null ? '—' : fmtNum(row.unexplainedBase)}</td>
                  <td className="num">{row.findings}</td>
                  <td className="tiny">{row.triggeredBy}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {loading && !view && !sync && (
        <div className="admin-state admin-state--loading" role="status">
          <span className="admin-state__mark" aria-hidden="true" />
          <strong>Loading balance and flow-sync state…</strong>
        </div>
      )}

      {!loading && view && !report && errors.length === 0 && (
        <div className="empty" style={{ color: 'var(--txt-3)', padding: 20 }}>
          No parity snapshot on record. Press <b>Run balance check now</b> to produce one — until
          then this panel can honestly say nothing about whether the two sides agree.
        </div>
      )}
    </div>
  );
}
