import { useCallback, useEffect, useState } from 'react';
import { useStoreVersion, StatusChip, fmtNum, fmtMoney, toastKind } from '../../components/ui';
import { minesApi, type AvailableTasksProjection, type MinesSubmission, type PendingOpen } from '../../services/minesApi';
import { resolveContentLink, resolveProofLink } from '../../services/proofLink';
import MinesTaskDetailModal from './MinesTaskDetail';
import { submissionChipToken, submissionState } from './submissionStatus';

/**
 * What the reviewer is actually looking at, opened only if it is safe to open. */
function ProofRow({ value }: { value?: string }) {
  const proof = resolveProofLink(value);
  if (proof.kind === 'none') {
    return (
      <div className="tiny mt" style={{ color: proof.display ? 'var(--red-2)' : 'var(--txt-3)' }}>
        {proof.display ? `⛔ Proof is not an uploaded screenshot or http(s) link: ${proof.display}` : '⚠ No proof was attached to this submission.'}
      </div>
    );
  }
  return (
    <div className="tiny mt">
      <a className="mc-link-open" href={proof.href} target="_blank" rel="noopener noreferrer nofollow">
        {proof.kind === 'upload' ? `🖼 Your screenshot${proof.label ? ` · ${proof.label}` : ''}` : `🔗 Your proof link · ${proof.label}`} <span aria-hidden>↗</span>
      </a>
    </div>
  );
}

/**
 * The server's own phase for a submission (routes/mines.js participationPhase),
 * worded for the person waiting on it. It is read rather than re-derived here:
 * this list is the one place the votes are swept for expiry, so a second
 * interpretation in the browser could disagree with the number it is printed
 * beside — "0 votes" next to "in review" when the window closed and the sweep
 * settled it is exactly the confusion this vocabulary exists to remove.
 */
const PHASE_TEXT: Record<string, string> = {
  awarded: 'Approved — the reward is yours',
  refused: 'Refused by the panel',
  with_admin: 'Voting finished — waiting on an admin decision',
  voting: 'Reviewers are voting on it now',
  waiting_first_vote: 'Handed to reviewers, nobody has voted yet',
  queued: 'Not handed to reviewers yet',
};

/** 'closes in 4h 12m' / 'voting window closed' — a verdict has a clock on it. */
function deadlineText(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const at = new Date(iso).getTime();
  if (!Number.isFinite(at)) return null;
  const diff = at - Date.now();
  if (diff <= 0) return 'the voting window has closed';
  const mins = Math.round(diff / 60000);
  if (mins < 60) return `voting closes in ${mins} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `voting closes in ${hours}h ${mins % 60}m`;
  return `voting closes in ${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/**
 * The running tally. `quorum` is the 2/3 of the assigned panel that must cast a
 * vote before a verdict is possible at all, so "1 of 6" is not a 17% approval —
 * it is a proof nobody has had a say on yet.
 */
function VoteTally({ s }: { s: MinesSubmission }) {
  const v = s.votes;
  if (!v || (!v.assigned && !v.cast)) return null;
  const decided = v.yes + v.no;
  const pct = decided ? Math.round((v.yes / decided) * 100) : 0;
  const needed = v.quorum || v.required;
  return (
    <div className="vt">
      <div className="vt-row">
        <span className="vt-num yes">{v.yes}</span>
        <span className="vt-bar" aria-hidden>
          <i className="yes" style={{ width: `${decided ? pct : 0}%` }} />
          <i className="no" style={{ width: `${decided ? 100 - pct : 0}%` }} />
        </span>
        <span className="vt-num no">{v.no}</span>
      </div>
      <div className="tiny" style={{ color: 'var(--txt-3)' }}>
        {decided} of {needed || v.assigned || '—'} votes cast ({v.yes} yes · {v.no} no)
        {needed
          ? decided >= needed
            ? ` — quorum reached, so the panel can decide${v.required > needed ? ` (of ${v.required} assigned)` : ''}.`
            : ` — ${needed - decided} more vote${needed - decided === 1 ? '' : 's'} needed before a verdict is possible.`
          : ' — this server has not reported a panel size.'}
      </div>
    </div>
  );
}

/**
 * Participation — everything this account has already met: link opens still
 * waiting for their screenshot (GET /opens/pending) and the submissions that
 * follow them (GET /submissions/me), including the ones sitting with
 * reviewers. Discover deliberately does not show any of it; a task crosses
 * this screen once, and from then on this is where its outcome is awaited.
 */
export default function MinesParticipation({ navigate }: { navigate: (p: string) => void }) {
  useStoreVersion();

  const [submissions, setSubmissions] = useState<MinesSubmission[] | null>(null);
  const [opens, setOpens] = useState<PendingOpen[]>([]);
  // Kept apart from `error` on purpose: the projection is a different question
  // ("what is left to do") and its failure must not read as "your submissions
  // could not be loaded".
  const [proj, setProj] = useState<AvailableTasksProjection | null>(null);
  const [projError, setProjError] = useState<string | null>(null);
  const [openTaskId, setOpenTaskId] = useState<string | null>(null);
  const [forfeitBusy, setForfeitBusy] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [result, opensResult, projResult] = await Promise.all([
      minesApi.mySubmissions(),
      minesApi.pendingOpens(),
      minesApi.availableTasksProjection(),
    ]);
    if (result.ok && result.data) {
      setSubmissions(result.data);
    } else {
      setError(result.error || 'Failed to load your submissions');
    }
    // A failed opens list is shown as its own row rather than hiding the
    // section: an empty "nothing outstanding" would be the wrong reassurance
    // when an attempt may still be waiting for its screenshot.
    if (opensResult.ok && opensResult.data) setOpens(opensResult.data);
    else setError(opensResult.error || 'Failed to load your open tasks');
    if (projResult.ok && projResult.data) setProj(projResult.data);
    else setProjError(projResult.error || 'The open task pool could not be counted.');
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  /**
   * Closing an open is one-way and pays nothing — say so before doing it, not
   * after. The attempt was already spent when the link opened; this retires
   * the row so the page stops asking for a screenshot that is never coming
   * (or, when the campaign is out of budget, one that would be refused).
   */
  const forfeitOpen = async (o: PendingOpen) => {
    if (!window.confirm(
      'Close this open without a screenshot?\n\nThe attempt is already spent, so nothing is returned and no Mallpoints are paid for it. This only retires the row.'
    )) return;
    setForfeitBusy(o.open_id);
    const result = await minesApi.forfeitOpen(o.open_id);
    setForfeitBusy(null);
    if (!result.ok) {
      setError(result.error || 'Could not close that open');
      return;
    }
    toastKind('Open closed — no reward was paid for it', 'info');
    load();
  };

  return (
    <div>
      <div className="view-head">
        <h1 className="text-gradient">My Participation</h1>
        <span className="sub">
          {opens.length} waiting on a screenshot · {submissions?.length ?? 0} submissions
          {proj !== null && <> · {proj.available_tasks} still open to you</>}
        </span>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={load}
          disabled={loading}
          style={{ marginLeft: 'auto' }}
          title="Votes arrive as reviewers cast them; this list is as of the last read."
        >
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {error && (
        <div className="card" style={{ backgroundColor: 'var(--red-dark)', borderColor: 'var(--red)', padding: 16, marginBottom: 16 }}>
          <div style={{ color: 'var(--red)', fontSize: 13 }}>
            ⚠ {error}{' '}
            <button onClick={load} style={{ cursor: 'pointer', color: 'var(--cyan)', textDecoration: 'underline', background: 'none', border: 'none', padding: 0 }}>[Retry]</button>
          </div>
        </div>
      )}

      {opens.length > 0 && (
        <div className="card card-glow bg-gradient-card mb" style={{ borderColor: 'var(--amber)' }}>
          <div className="sec-title"><h2>Awaiting your screenshot</h2></div>
          <div className="tiny" style={{ color: 'var(--txt-2)' }}>
            You opened these and the attempt is already spent. Finish them here —
            the task is gone from Discover, and an open with no screenshot earns nothing.
            An open you are not going to finish can be closed instead.
          </div>
          {opens.map((o) => {
            const link = resolveContentLink(o.content_link);
            const busy = forfeitBusy === o.open_id;
            // `campaign_fundable` is only absent from a response that predates
            // the field; a missing value must not be painted as "out of
            // budget", so absence reads as fundable and the screenshot path
            // stays available.
            const fundable = o.campaign_fundable !== false;
            return (
              <div key={o.open_id} className="row" style={{ alignItems: 'flex-start', gap: 10, marginTop: 12 }}>
                <div className="grow">
                  <b>{o.title || `Task ${o.campaign_id}`}</b>
                  <div className="tiny" style={{ color: 'var(--txt-3)' }}>
                    opened {o.opened_at ? new Date(o.opened_at).toLocaleString() : 'earlier'} · attempt {o.slot}
                    {o.rate_per_task != null && <> · pays {fmtNum(o.rate_per_task)} MLPTS when reviewers approve</>}
                    {o.campaign_status !== 'active' && <> · campaign is {o.campaign_status}</>}
                  </div>
                  {!fundable && (
                    <div className="tiny" style={{ color: 'var(--amber)' }}>
                      ⚠ This campaign can no longer pay
                      {o.campaign_status !== 'active'
                        ? ` — it is ${o.campaign_status}.`
                        : `: the remaining budget (${fmtNum(o.budget_remaining ?? 0)} MLPTS) is under one ${fmtNum(o.rate_per_task ?? 0)} MLPTS reward.`}
                      {' '}A screenshot filed now would be refused, so close the open.
                    </div>
                  )}
                  {link.kind === 'external' ? (
                    <a className="mc-link-open" href={link.href} target="_blank" rel="noopener noreferrer nofollow">
                      🔗 The task you opened{link.label ? ` · ${link.label}` : ''} <span aria-hidden>↗</span>
                    </a>
                  ) : (
                    <div className="tiny" style={{ color: 'var(--txt-3)' }}>The address for this task is no longer openable — the screenshot still counts.</div>
                  )}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6, flexShrink: 0 }}>
                  {fundable ? (
                    <>
                      <button className="btn btn-primary btn-sm" onClick={() => setOpenTaskId(o.campaign_id)}>Finish the proof →</button>
                      <button className="btn btn-ghost btn-sm" onClick={() => forfeitOpen(o)} disabled={busy}>
                        {busy ? 'Closing…' : 'Close instead'}
                      </button>
                    </>
                  ) : (
                    <button className="btn btn-ghost btn-sm" onClick={() => forfeitOpen(o)} disabled={busy}>
                      {busy ? 'Closing…' : 'Close this open'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {!loading && opens.length === 0 && submissions?.length === 0 && (
        <div className="empty-state"><div className="es-ico">🎯</div><div className="es-t">Nothing outstanding</div><div className="es-m">No open task waiting on a screenshot and no submission waiting on a verdict. Discover campaigns and start earning Mallpoints.</div>
          <button className="btn btn-primary" onClick={() => navigate('/mines/discover')}>Discover campaigns →</button>
        </div>
      )}

      {(submissions || []).length > 0 && (
        <div className="sec-title"><h2>Tasks you have done</h2><span className="tiny">named by campaign, with the publisher and the votes counted so far</span></div>
      )}

      {(submissions || []).map((s) => {
        const state = submissionState(s);
        const name = s.campaign_title || s.title || `Task ${s.campaign_id || s._id}`;
        const deadline = s.phase === 'voting' || s.phase === 'waiting_first_vote' || s.phase === 'with_admin'
          ? deadlineText(s.voting_deadline)
          : null;
        return (
        <div key={s._id} className="card card-glow bg-gradient-card mb">
          <div className="row">
            <div className="grow">
              <b>{name}</b> <span className="muted">· {new Date(s.created_at).toLocaleString()}</span>
              <div className="tiny" style={{ color: 'var(--txt-3)', marginTop: 2 }}>
                {s.publisher
                  ? <>published by <b style={{ color: 'var(--txt-2)' }}>{s.publisher}</b></>
                  : 'publisher not named'}
                {s.rate_per_task != null && <> · pays {fmtNum(s.rate_per_task)} MLPTS per completion</>}
                {s.campaign_status && s.campaign_status !== 'active' && <> · campaign {s.campaign_status}</>}
              </div>
            </div>
            <StatusChip status={submissionChipToken(s)} />
            {state === 'paid' && <b className="gold">+{s.reward_amount} {s.reward_currency || 'MLPTS'}</b>}
          </div>
          {s.description && <div className="tiny" style={{ marginTop: 4, color: 'var(--txt-2)' }}>{s.description}</div>}
          <ProofRow value={s.proof_url} />

          {/* One sentence from the server's own phase, so the tally under it
              cannot be read as a second opinion about the same row. */}
          {s.phase && (
            <div className="tiny mt" style={{ color: state === 'paid' ? 'var(--green)' : state === 'rejected' ? 'var(--red-2)' : 'var(--txt-2)' }}>
              {PHASE_TEXT[s.phase] || s.phase}
              {deadline && <> — {deadline}</>}
            </div>
          )}
          {(state === 'reviewing' || state === 'queued') && <VoteTally s={s} />}

          {state === 'rejected' && (
            <div style={{ fontSize: 11, color: 'var(--red-2)', marginTop: 6 }}>
              ⚠ {s.rejection_note || 'Not approved by reviewers'} — that attempt is closed. A submitted task does not return to Discover, and no MLPTS moved.
            </div>
          )}
        </div>
        );
      })}

      <div className="sec-title"><h2>Tasks still open to you</h2><span className="tiny">campaigns you have never opened or submitted to</span></div>

      {projError && (
        <div className="card mb" style={{ borderColor: 'var(--red)', padding: 14 }}>
          <div className="tiny" style={{ color: 'var(--red)' }}>
            ⚠ {projError}{' '}
            <button onClick={load} style={{ cursor: 'pointer', color: 'var(--cyan)', textDecoration: 'underline', background: 'none', border: 'none', padding: 0 }}>[Retry]</button>
          </div>
        </div>
      )}

      {loading && !proj && <div className="tiny">Counting the campaigns still available to you…</div>}

      {proj && proj.available_tasks === 0 && (
        <div className="card card-glow bg-gradient-card mb">
          <div className="num" style={{ fontSize: 22, fontWeight: 800 }}>0 tasks</div>
          <div className="tiny" style={{ color: 'var(--txt-2)', marginTop: 4 }}>
            Nothing is left for you to attempt right now.{' '}
            {proj.excluded.already_touched > 0
              ? `You have already opened or submitted to ${proj.excluded.already_touched} of the ${proj.fundable_campaigns} campaigns that can still pay, and a task is one per account.`
              : `${proj.fundable_campaigns} campaign${proj.fundable_campaigns === 1 ? '' : 's'} can pay, and none of them is being offered to you.`}
            {' '}New ones appear as publishers fund them.
          </div>
        </div>
      )}

      {proj && proj.available_tasks > 0 && (
        <div className="card card-glow bg-gradient-card mb">
          <div className="row" style={{ alignItems: 'flex-end', gap: 14, flexWrap: 'wrap' }}>
            <div>
              <div className="lbl" style={{ fontSize: 11, color: 'var(--txt-2)', fontWeight: 700 }}>Available to you</div>
              <div className="num" style={{ fontSize: 26, fontWeight: 800 }}>
                {proj.available_tasks} task{proj.available_tasks === 1 ? '' : 's'}
              </div>
              {proj.truncated && (
                <div className="tiny" style={{ color: 'var(--txt-3)' }}>
                  at least — {proj.fundable_campaigns} campaigns can pay and the count scans {proj.scanned}
                </div>
              )}
            </div>
            <div>
              <div className="lbl" style={{ fontSize: 11, color: 'var(--txt-2)', fontWeight: 700 }}>If you finish them all</div>
              <div className="num gold" style={{ fontSize: 26, fontWeight: 800 }}>
                {fmtNum(proj.mlpts_available)} <span style={{ fontSize: 12 }}>MLPTS</span>
              </div>
              <div className="tiny" style={{ color: 'var(--green-2)', fontWeight: 700 }}>
                ≈ {fmtMoney(proj.kes_available, 'KES')} at {fmtMoney(proj.price_kes, 'KES')} per point
                {proj.price_source === 'default' ? ' (deployment default rate)' : ''}
              </div>
            </div>
          </div>

          <div className="tiny mt" style={{ color: 'var(--txt-3)' }}>
            One completion per account, so each campaign&rsquo;s rate is counted once — {proj.available_tasks} task
            {proj.available_tasks === 1 ? '' : 's'} paying {fmtNum(proj.mlpts_available)} Mallpoints between them.
            {!proj.single_attempt_only && (
              <> Some of them do allow a second attempt: filing every slot you are allowed would pay up to{' '}
                {fmtNum(proj.mlpts_if_repeatable)} MLPTS (≈ {fmtMoney(proj.kes_if_repeatable, 'KES')}). That ceiling is
                not what this figure promises.</>
            )}
            {proj.excluded.own_campaigns > 0 && (
              <> {proj.excluded.own_campaigns} campaign{proj.excluded.own_campaigns === 1 ? ' is' : 's are'} yours and are
              excluded — you cannot earn from your own task.</>
            )}
          </div>

          {proj.preview.length > 0 && (
            <div className="avail-list">
              {proj.preview.map((p) => (
                <div key={p.id} className="avail-row">
                  <span className="grow">
                    <b>{p.title}</b>
                    {p.platform && <span className="muted"> · {p.platform}</span>}
                  </span>
                  <span className="gold" style={{ fontWeight: 800, whiteSpace: 'nowrap' }}>
                    +{fmtNum(p.rate_per_task)} MLPTS
                    <span className="muted" style={{ fontWeight: 600 }}> ≈ {fmtMoney(p.kes_per_task, 'KES')}</span>
                  </span>
                </div>
              ))}
              {proj.available_tasks > proj.preview.length && (
                <div className="tiny" style={{ color: 'var(--txt-3)', paddingTop: 6 }}>
                  {proj.available_tasks - proj.preview.length} more listed in Discover, highest paying first.
                </div>
              )}
            </div>
          )}

          <button className="btn btn-primary btn-sm mt" onClick={() => navigate('/mines/discover')}>
            Open Discover →
          </button>
        </div>
      )}

      {openTaskId && (
        <MinesTaskDetailModal
          campaignId={openTaskId}
          onClose={() => setOpenTaskId(null)}
          onChanged={load}
        />
      )}
    </div>
  );
}
