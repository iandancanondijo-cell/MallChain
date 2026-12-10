import { useCallback, useEffect, useState } from 'react';
import { useStoreVersion, fmtNum, fmtExact, fmtMoney, BarChart, GroupedBarChart, StackedBarChart, MultiLineChart } from '../../components/ui';
import {
  minesApi,
  sourceColor,
  sourceLabel,
  type EarningsSummary,
  type LeaderAnalyticsFeed,
  type MinesMonthlyFeed,
  type MinesSubmission,
} from '../../services/minesApi';

/** "Dec 5, 14:00" from a snapshot hour key like "2026-12-05T14". */
const hourLabel = (h: string) =>
  new Date(`${h}:00:00Z`).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** The same instant short enough to sit under an hourly column: "12/5 14h". */
const hourTick = (h: string) => `${Number(h.slice(5, 7))}/${Number(h.slice(8, 10))} ${h.slice(11, 13)}h`;

/**
 * Analytics — GET /api/mines/earnings/summary plus the submission list.
 *
 * The "Lifetime MLPTS" and "Avg reward/task" figures used to be computed by
 * summing every wallet credit, while the denominator came only from approved
 * submissions — so a referral bonus inflated the average, and any reward paid
 * before the ledger's 100-row window silently dropped out. Both now come from
 * the same settled-submission aggregation, and the window it covers is stated.
 *
 * What is added here is the flow itself. A mining week has four stages — a task
 * is offered, its link is opened, a proof is sent, a panel approves it — and
 * only the last one pays, so the number that matters is not a stage but where
 * the tasks stop moving. The stages are drawn on one scale and from one window
 * (the same 7 UTC days the summary's `activity` rows cover), and a stage that
 * exceeds an earlier one is reported as a measurement gap rather than turned
 * into a rate. A server that does not record offers yet says so plainly,
 * instead of drawing a funnel with an empty top and calling the drop 100%.
 *
 * Two platform-level sections are appended, because a ranking and a payout
 * total are both now-shaped and neither answers "did anything change":
 * GET /analytics/leaders plots the hour-by-hour record the leaderboard is
 * built from — who held the lifetime lead, who topped a single hour, and which
 * hours were never snapshotted at all — and GET /monthly sets the Mallpoints
 * created each month against the on-chain monthly ceiling, with what was
 * converted back out beside it.
 */
export default function MinesAnalytics() {
  useStoreVersion();

  const [summary, setSummary] = useState<EarningsSummary | null>(null);
  const [submissions, setSubmissions] = useState<MinesSubmission[]>([]);
  // The two platform-level reads, kept apart from `error` on purpose: a missing
  // snapshot job or an unreadable cap must not read as "your week could not be
  // loaded", and vice versa.
  const [leaders, setLeaders] = useState<LeaderAnalyticsFeed | null>(null);
  const [leadersError, setLeadersError] = useState<string | null>(null);
  const [monthly, setMonthly] = useState<MinesMonthlyFeed | null>(null);
  const [monthlyError, setMonthlyError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setLeadersError(null);
    setMonthlyError(null);
    const [summaryResult, subResult, leadersResult, monthlyResult] = await Promise.all([
      minesApi.getEarningsSummary(),
      minesApi.mySubmissions(200),
      minesApi.leaderAnalytics(72),
      minesApi.monthlyPoints(12),
    ]);
    if (summaryResult.ok && summaryResult.data) setSummary(summaryResult.data);
    else setError(summaryResult.error || 'Failed to load analytics');
    if (subResult.ok && subResult.data) setSubmissions(subResult.data);
    if (leadersResult.ok && leadersResult.data) setLeaders(leadersResult.data);
    else setLeadersError(leadersResult.error || 'The hourly board record could not be read.');
    if (monthlyResult.ok && monthlyResult.data) setMonthly(monthlyResult.data);
    else setMonthlyError(monthlyResult.error || 'The monthly issuance record could not be read.');
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const approved = summary?.approvedCount ?? 0;
  const rejected = summary?.rejectedCount ?? 0;
  const decided = approved + rejected;
  const acc = decided ? (approved / decided) * 100 : 0;

  const labels = (summary?.daily || []).map((d) =>
    new Date(`${d.date}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
  const paidData = (summary?.daily || []).map((d) => d.mlpts);

  const activity = summary?.activity || [];
  const dayLabels = activity.map((r) =>
    new Date(`${r.date}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
  const sum = (key: 'shown' | 'opened' | 'done' | 'paid_count') => activity.reduce((t, r) => t + (r[key] || 0), 0);
  const offered = sum('shown');
  const opened = sum('opened');
  const proofs = sum('done');
  const settled = sum('paid_count');
  // Offers are counted only from the day the server began recording them, so a
  // window that predates that has no top to its funnel.
  const offersMeasured = (summary?.impressions_since ?? null) !== null;
  const sinceLabel = summary?.impressions_since
    ? new Date(`${summary.impressions_since}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    : null;

  /** The stage that loses the most tasks — or the reason there is no answer. */
  const dropOff = (() => {
    if (!offersMeasured) return 'This server does not record what it offered you, so the flow starts at the first thing you did.';
    const steps = [
      { from: 'offered', to: 'opened', lost: offered - opened, detail: `${fmtNum(offered)} offered, ${fmtNum(opened)} opened` },
      { from: 'opened', to: 'proof sent', lost: opened - proofs, detail: `${fmtNum(opened)} opened, ${fmtNum(proofs)} proofs sent` },
      { from: 'proof sent', to: 'approved', lost: proofs - settled, detail: `${fmtNum(proofs)} sent, ${fmtNum(settled)} approved` },
    ];
    if (steps.some((s) => s.lost < 0)) {
      return `More proofs than recorded offers fall in this window — the offer counter began ${sinceLabel}, later than part of this history, so these stages are not comparable yet.`;
    }
    const worst = steps.reduce((a, b) => (b.lost > a.lost ? b : a), steps[0]);
    if (worst.lost <= 0) return 'Nothing dropped out: every task that reached a stage went on to the next one.';
    return `Most tasks are lost between ${worst.from} and ${worst.to} — ${worst.detail}, a gap of ${fmtNum(worst.lost)}.`;
  })();

  const stages = [
    ...(offersMeasured ? [{ label: 'Offered', value: offered }] : []),
    { label: 'Opened', value: opened },
    { label: 'Proof sent', value: proofs },
    { label: 'Approved', value: settled },
  ];

  /* --- The board as it was recorded, hour by hour. --- */
  // Only hours whose snapshot could read the ranking are plotted. A null leader
  // there means the board read failed, not that nobody led, and drawing it at
  // zero would invent a collapse in the lead that never happened.
  const readableHours = (leaders?.series || []).flatMap((p) =>
    p.board_available && p.all_time_leader
      ? [{
        hour: p.hour,
        lead: p.all_time_leader,
        hourLeader: p.hourly_leader,
        hourTotal: p.hour_total_mlpts ?? 0,
        earners: p.hour_earners ?? 0,
        hidden: p.hour_hidden ?? 0,
        unaccounted: p.hour_unaccounted_mlpts ?? 0,
      }]
      : [],
  );
  const failedHours = (leaders?.series.length || 0) - readableHours.length;
  // The server already says why an hour has no board; repeating it once keeps
  // the exclusion from reading as missing data rather than a failed read.
  const unreadableReason = (leaders?.series || []).find((p) => !p.board_available)?.board_reason || null;
  const leadHolders = (() => {
    const m = new Map<string, number>();
    for (const r of readableHours) m.set(r.lead.name, (m.get(r.lead.name) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  })();
  const busiest = readableHours.reduce<(typeof readableHours)[number] | null>(
    (a, r) => (!a || r.hourTotal > a.hourTotal ? r : a),
    null,
  );
  // Hours the lead actually moved, counted from the record rather than inferred
  // from two page loads a reader happens to remember.
  const leadChanges = readableHours.reduce((t, r, i) => t + (i > 0 && r.lead.name !== readableHours[i - 1].lead.name ? 1 : 0), 0);
  // At most ~10 hour labels fit under the plot; the rest stay as columns.
  const hourStride = Math.max(1, Math.ceil(readableHours.length / 10));
  const coverage = leaders?.coverage;
  // Stated as a sentence rather than a percentage, because the honest version of
  // "the chart is complete" here is a list of the hours nothing was written for.
  const coverageText = (() => {
    if (!coverage) return 'The record did not report its own coverage.';
    const gaps = coverage.missing_hours;
    const gapText = !gaps.length
      ? 'no gaps'
      : gaps[gaps.length - 1] === '…'
        ? 'many gaps'
        : `${gaps.length} gap${gaps.length === 1 ? '' : 's'}`;
    return `Recorded out of the hours the window covers, with ${gapText}. The recorder began ${coverage.first_capture ? hourLabel(coverage.first_capture) : '—'}; nothing earlier is knowable from this table.`;
  })();

  /* --- Mallpoints created per month, against the monthly ceiling. --- */
  const monthRows = monthly?.months || [];
  const monthLabels = monthRows.map((m) =>
    new Date(`${m.month}-01T12:00:00`).toLocaleDateString(undefined, { month: 'short', year: '2-digit' }));
  // A group is charted only if it paid something inside the window, so the
  // legend names what the bars actually hold instead of showing swatches for
  // sources this platform has never used.
  const monthSourceKeys = (() => {
    const totals = new Map<string, number>();
    for (const m of monthRows) for (const [k, v] of Object.entries(m.created)) totals.set(k, (totals.get(k) ?? 0) + v);
    return [...totals.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([k]) => k);
  })();
  const monthSeries = monthSourceKeys.map((k) => ({
    name: sourceLabel(k),
    color: sourceColor(k),
    data: monthRows.map((m) => m.created[k] ?? 0),
  }));
  const cap = monthly?.cap.mlpts ?? 0;
  const windowCreated = monthRows.reduce((t, m) => t + m.created_total, 0);
  const windowConverted = monthRows.reduce((t, m) => t + m.converted.mlpts, 0);
  const windowConversions = monthRows.reduce((t, m) => t + m.converted.count, 0);
  const estimatedMonths = monthRows.filter((m) => m.converted.estimated).length;
  const thisMonth = monthRows.length ? monthRows[monthRows.length - 1] : null;
  /** The cap stated as a ratio, because a percent this small rounds to zero. */
  const oneIn = (n: number) => (n > 0 && cap > 0 ? `1 point in ${fmtNum(Math.round(cap / n))}` : 'nothing yet against it');

  return (
    <div>
      <div className="view-head"><h1 className="text-gradient">Your Mining Performance</h1><span className="sub">Lifetime stats as a Campaign Participant</span></div>

      {error && (
        <div className="card" style={{ backgroundColor: 'var(--red-dark)', borderColor: 'var(--red)', padding: 16, marginBottom: 16 }}>
          <div style={{ color: 'var(--red)', fontSize: 13 }}>
            ⚠ {error}{' '}
            <button onClick={load} style={{ cursor: 'pointer', color: 'var(--cyan)', textDecoration: 'underline', background: 'none', border: 'none', padding: 0 }}>[Retry]</button>
          </div>
        </div>
      )}

      {loading && !summary && <div className="tiny">Loading…</div>}

      {summary && (
        <>
          <div className="sec-title"><h2>How your tasks move</h2></div>
          <div className="earn-grid stagger">
            <div className="card earn-card">
              <div className="lbl">Offered on your window</div>
              <div className="num">{offersMeasured ? fmtNum(offered) : '—'}</div>
              <div className="def">
                {offersMeasured
                  ? 'Distinct tasks Discover put in front of you in the last 7 days. You cannot complete one it never showed you.'
                  : 'This server does not record what it showed you, so the flow below starts at your first action.'}
              </div>
              <div className="src">{offersMeasured ? `campaign_impressions · since ${sinceLabel}` : 'campaign_impressions · not recorded'}</div>
            </div>
            <div className="card earn-card">
              <div className="lbl">Links opened</div>
              <div className="num">{fmtNum(opened)}</div>
              <div className="def">An open is the attempt that buys the reward: once spent, that link cannot be opened again.</div>
              <div className="src">campaign_opens · opened_at, 7 UTC days</div>
            </div>
            <div className="card earn-card">
              <div className="lbl">Proofs sent</div>
              <div className="num">{fmtNum(proofs)}</div>
              <div className="def">Screenshots you submitted. Only these can be approved, and only an approval pays.</div>
              <div className="src">task_submissions · created_at, 7 UTC days</div>
            </div>
            <div className="card earn-card">
              <div className="lbl">Approved and paid</div>
              <div className="num">{fmtNum(settled)}</div>
              <div className="def">
                {settled
                  ? `Settled inside the same 7 days, worth ${fmtNum(summary.thisWeekMlpts)} MLPTS between them.`
                  : 'Nothing settled in this window yet. Anything you sent is still with reviewers.'}
              </div>
              <div className="src">task_submissions · completed_at, 7 UTC days</div>
            </div>
          </div>

          <div className="card card-glow bg-gradient-card mb">
            <div className="sec-title"><h2>Your flow of task completion</h2><span className="tiny">last 7 days · one scale</span></div>
            <GroupedBarChart
              series={[{ name: offersMeasured ? 'Tasks at each stage' : 'Your actions at each stage', color: 'var(--cyan)', data: stages.map((s) => s.value) }]}
              labels={stages.map((s) => s.label)}
              height={150}
            />
            <div className="tiny" style={{ padding: '10px 16px 2px', color: 'var(--txt-3)' }}>{dropOff}</div>
          </div>

          <div className="sec-title"><h2>Decided by reviewers</h2></div>
          <div className="earn-grid">
            <div className="card earn-card">
              <div className="lbl">Campaign MLPTS earned</div>
              <div className="num">{fmtNum(summary.approvedMlpts)}</div>
              <div className="def">Every reward a panel approved you, since your first completed task.</div>
              <div className="src">task_submissions · approved rows</div>
            </div>
            <div className="card earn-card">
              <div className="lbl">Submissions</div>
              <div className="num">{fmtNum(approved + rejected + summary.pendingCount)}</div>
              <div className="def">{`${approved} approved, ${rejected} refused, ${summary.pendingCount} still awaiting a vote.`}</div>
              <div className="src">task_submissions · all statuses</div>
            </div>
            <div className="card earn-card">
              <div className="lbl">Approval rate</div>
              <div className="num">{decided ? `${acc.toFixed(1)}%` : '—'}</div>
              <div className="def">
                {decided
                  ? `A panel decided ${decided} submission${decided === 1 ? '' : 's'} and approved ${approved} of them. Open submissions count neither way.`
                  : 'Needs at least one decided submission — nothing has been approved or refused yet.'}
              </div>
              <div className="src">derived · approved ÷ decided</div>
            </div>
            <div className="card earn-card">
              <div className="lbl">Avg reward per task</div>
              <div className="num">{fmtNum(summary.avgRewardMlpts)} <span className="unit" style={{ fontSize: 11 }}>MLPTS</span></div>
              <div className="def">What a panel actually paid you per approved task, not the rate a campaign advertised.</div>
              <div className="src">derived · approvedMlpts ÷ approvedCount</div>
            </div>
          </div>

          <div className="grid-2">
            <div className="card card-glow bg-gradient-card">
              <div className="sec-title"><h2>Proofs sent against rewards paid</h2><span className="tiny">lines · the review lag</span></div>
              {activity.length === 0 ? (
                <div className="tiny" style={{ padding: 16 }}>This server returns no daily activity for the window, so there is nothing to plot.</div>
              ) : (
                <MultiLineChart
                  series={[
                    { name: 'Proofs you sent', color: 'var(--gold)', data: activity.map((r) => r.done || 0) },
                    { name: 'Approved and paid by a panel', color: 'var(--green)', data: activity.map((r) => r.paid_count || 0) },
                  ]}
                  labels={dayLabels}
                  height={150}
                />
              )}
              <div className="tiny" style={{ padding: '10px 16px 2px', color: 'var(--txt-3)' }}>
                A proof only reaches the second line once a panel votes. Work sitting below it is waiting, not lost.
              </div>
            </div>
            <div className="card card-glow bg-gradient-card">
              <div className="sec-title"><h2>Reviewer outcome</h2></div>
              {decided === 0 ? <div className="tiny" style={{ padding: 16 }}>No reviewed submissions yet</div> : <BarChart data={[acc, 100 - acc]} labels={['Approved %', 'Rejected %']} height={150} color="var(--gold)" />}
              {decided > 0 && <div className="tiny" style={{ padding: '0 16px 12px', color: 'var(--txt-3)' }}>From {decided} decided submission{decided === 1 ? '' : 's'}{submissions.length > decided ? `, ${submissions.length - decided} still open` : ''}.</div>}
            </div>
          </div>

          <div className="card card-glow bg-gradient-card mt">
            <div className="sec-title"><h2>Rewards paid, last 7 days</h2><span className="tiny">the same window the flow above uses</span></div>
            {paidData.length === 0 ? <div className="tiny" style={{ padding: 16 }}>No campaign rewards were paid this week.</div> : <BarChart data={paidData} labels={labels} height={150} />}
          </div>
        </>
      )}

      {(leaders || leadersError) && (
        <div className="card card-glow bg-gradient-card mt">
          <div className="sec-title">
            <h2>The board, hour by hour</h2>
            <span className="tiny">{coverage ? `${coverage.recorded_hours} recorded hour${coverage.recorded_hours === 1 ? '' : 's'} · platform-wide` : 'not read'}</span>
          </div>

          {leadersError && (
            <div className="tiny" style={{ color: 'var(--red)', paddingBottom: 10 }}>
              ⚠ {leadersError}{' '}
              <button onClick={load} style={{ cursor: 'pointer', color: 'var(--cyan)', textDecoration: 'underline', background: 'none', border: 'none', padding: 0 }}>[Retry]</button>
            </div>
          )}

          {readableHours.length === 0 ? (
            !leadersError && (
              <div className="tiny" style={{ padding: 16 }}>
                {leaders
                  ? `The recorder has written ${leaders.series.length} hour${leaders.series.length === 1 ? '' : 's'}, and in ${failedHours} of them the ranking behind the snapshot could not be read${leaders.series[0]?.board_reason ? ` (${leaders.series[0].board_reason})` : ''}. There is no lead to plot yet.`
                  : 'The hourly record was not read.'}
              </div>
            )
          ) : (
            <>
              <MultiLineChart
                series={[
                  { name: 'Lifetime lead (top of the board)', color: 'var(--gold)', data: readableHours.map((r) => r.lead.earned) },
                  { name: "That hour's top earner", color: 'var(--cyan)', data: readableHours.map((r) => r.hourLeader?.earned ?? 0) },
                ]}
                labels={readableHours.map((r, i) => (i % hourStride === 0 ? hourTick(r.hour) : ''))}
                height={170}
              />
              <div className="earn-grid" style={{ marginTop: 12 }}>
                <div className="card earn-card">
                  <div className="lbl">Who holds the lead</div>
                  <div className="num" style={{ fontSize: 15 }}>{leadHolders[0][0]}</div>
                  <div className="def">
                    {leadHolders.length === 1
                      ? `The same account led in every one of the ${readableHours.length} recorded hour${readableHours.length === 1 ? '' : 's'}.`
                      : `Led in ${leadHolders[0][1]} of ${readableHours.length} recorded hours; ${leadChanges} time${leadChanges === 1 ? '' : 's'} the lead passed to somebody else. ${leadHolders.slice(1).map(([n, h]) => `${n} led ${h}`).join(', ')}.`}
                  </div>
                  <div className="src">participation_snapshots · all_time</div>
                </div>
                <div className="card earn-card">
                  <div className="lbl">Busiest recorded hour</div>
                  <div className="num">{fmtNum(busiest?.hourTotal ?? 0)} <span className="unit" style={{ fontSize: 11 }}>MLPTS</span></div>
                  <div className="def">
                    {busiest
                      ? `${hourLabel(busiest.hour)}: ${fmtNum(busiest.earners)} account${busiest.earners === 1 ? '' : 's'} paid${busiest.hourLeader ? `, topped by ${busiest.hourLeader.name} with ${fmtNum(busiest.hourLeader.earned)}` : ''}.${busiest.hidden ? ` ${fmtNum(busiest.hidden)} of those earners hid their activity and were not listed.` : ''}`
                      : 'No hour in the record carries a measured total.'}
                  </div>
                  <div className="src">participation_snapshots · hourly</div>
                </div>
                <div className="card earn-card">
                  <div className="lbl">How complete the record is</div>
                  <div className="num">{coverage ? `${fmtNum(coverage.recorded_hours)} / ${fmtNum(coverage.span_hours)}` : '—'}</div>
                  <div className="def">{coverageText}</div>
                  <div className="src">participation_snapshots · coverage</div>
                </div>
              </div>
              <div className="tiny" style={{ padding: '10px 16px 2px', color: 'var(--txt-3)' }}>
                The gold line is the whole-history board read at each hour, so it can only ever stay flat or rise; the teal line is what one participant earned inside that single hour.
                {failedHours > 0 ? ` ${fmtNum(failedHours)} recorded hour${failedHours === 1 ? '' : 's'} could not read the board${unreadableReason ? ` (${unreadableReason})` : ''} and ${failedHours === 1 ? 'is' : 'are'} left out of both lines rather than drawn as zero.` : ''}
                {readableHours.some((r) => r.unaccounted > 0) ? ' Some hours paid points to accounts the board cannot name; those credits are counted in the hourly total but have no leader row.' : ''}
              </div>
            </>
          )}
        </div>
      )}

      {(monthly || monthlyError) && (
        <div className="card card-glow bg-gradient-card mt">
          <div className="sec-title">
            <h2>Mallpoints issued per month</h2>
            <span className="tiny">{monthly ? `${monthly.window_months} months · every account, not only yours` : 'not read'}</span>
          </div>

          {monthlyError && (
            <div className="tiny" style={{ color: 'var(--red)', paddingBottom: 10 }}>
              ⚠ {monthlyError}{' '}
              <button onClick={load} style={{ cursor: 'pointer', color: 'var(--cyan)', textDecoration: 'underline', background: 'none', border: 'none', padding: 0 }}>[Retry]</button>
            </div>
          )}

          {monthly && monthRows.length > 0 && (
            <>
              <StackedBarChart
                series={monthSeries}
                labels={monthLabels}
                height={200}
                formatValue={(v) => `${fmtNum(v)} MLPTS`}
              />
              <div className="earn-grid" style={{ marginTop: 14 }}>
                <div className="card earn-card">
                  <div className="lbl">Monthly ceiling</div>
                  <div className="num">{fmtExact(cap)} <span className="unit" style={{ fontSize: 11 }}>MLPTS</span></div>
                  <div className="def">
                    What the chain allows to be awarded in one calendar month, platform-wide. {monthly.cap.observed_from_chain
                      ? 'Read from the chain.'
                      : `This build cannot read the on-chain counter (${monthly.cap.issued_on_chain.reason}), so the figure is the compiled constant ${monthly.cap.source}, not an observation.`}
                  </div>
                  <div className="src">{monthly.cap.source}</div>
                </div>
                <div className="card earn-card">
                  <div className="lbl">Issued in this window</div>
                  <div className="num">{fmtExact(windowCreated)} <span className="unit" style={{ fontSize: 11 }}>MLPTS</span></div>
                  <div className="def">
                    {`Every point credited across ${monthRows.length} months, worth ≈ ${fmtMoney(monthRows.reduce((t, m) => t + m.created_kes, 0), 'KES')} at ${monthly.price_kes} each. That is ${oneIn(windowCreated)} of one month's ceiling.`}
                  </div>
                  <div className="src">liquidity ledger · credits{monthly.price_source === 'default' ? ' · deployment default rate' : ''}</div>
                </div>
                <div className="card earn-card">
                  <div className="lbl">Converted back out</div>
                  <div className="num">{fmtExact(windowConverted)} <span className="unit" style={{ fontSize: 11 }}>MLPTS</span></div>
                  <div className="def">
                    {windowConversions
                      ? <>Taken in {fmtNum(windowConversions)} exchange{windowConversions === 1 ? '' : 's'} for {fmtNum(monthRows.reduce((t, m) => t + m.converted.mlcns, 0))} MLCNS, with ≈ {fmtMoney(monthRows.reduce((t, m) => t + m.converted.kes, 0), 'KES')} paid out in cash.{estimatedMonths ? ` ${estimatedMonths} month${estimatedMonths === 1 ? '' : 's'} of those point figures are derived from today's rate, because the rows did not store them.` : ''}</>
                      : 'Nobody has exchanged points for Mallcoin in this window, so nothing has left the points economy this way.'}
                  </div>
                  <div className="src">liquidity ledger · mallpoints_convert</div>
                </div>
                <div className="card earn-card">
                  <div className="lbl">Ceiling left this month</div>
                  <div className="num">{fmtExact(thisMonth?.remaining_mlpts ?? cap)} <span className="unit" style={{ fontSize: 11 }}>MLPTS</span></div>
                  <div className="def">
                    {thisMonth
                      ? <>Of the {fmtExact(thisMonth.cap_mlpts)} this month allows, {fmtNum(thisMonth.created_total)} has been issued, so {fmtExact(thisMonth.remaining_mlpts)} is still unclaimed. {oneIn(thisMonth.created_total)}.</>
                      : 'The current month was not returned.'}
                  </div>
                  <div className="src">{thisMonth?.month} · cap − issued</div>
                </div>
              </div>

              <div className="sec-title" style={{ marginTop: 16 }}>
                <h2>Issued against redeemed</h2>
                <span className="tiny">the same months · one scale</span>
              </div>
              <GroupedBarChart
                series={[
                  { name: 'Points issued to accounts', color: 'var(--gold)', data: monthRows.map((m) => m.created_total) },
                  { name: 'Points redeemed for Mallcoin', color: 'var(--purple)', data: monthRows.map((m) => m.converted.mlpts) },
                ]}
                labels={monthLabels}
                height={170}
                unit="MLPTS"
              />
              <div className="tiny" style={{ padding: '10px 16px 2px', color: 'var(--txt-3)' }}>
                Issuance is counted from the ledger of credits; redemption from the conversion rows, which store the cash taken and the Mallcoin issued and not the points handed over.
                {monthRows.some((m) => m.swapped_back.count) ? ' A holder buying points back with Mallcoin is the reverse leg and is kept out of both bars.' : ''}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
