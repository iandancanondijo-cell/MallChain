import { useCallback, useEffect, useState } from 'react';
import { useStoreVersion, fmtNum, StatusChip, toast } from '../../components/ui';
import { minesApi, type MinesSubmission } from '../../services/minesApi';
import { resolveProofLink } from '../../services/proofLink';
import { submissionChipToken, submissionState } from './submissionStatus';

function dayKey(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

/**
 * History — the campaign timeline, from GET /api/mines/submissions/me.
 *
 * This panel used to render the wallet ledger and call it "your campaign
 * timeline", so referral bonuses, admin adjustments and sign-up credits all
 * appeared as if they were Mines activity. Submissions are the only records
 * that actually describe a campaign, and each one carries its own decision.
 */
export default function MinesHistory() {
  useStoreVersion();

  const [subs, setSubs] = useState<MinesSubmission[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [appealFor, setAppealFor] = useState<string | null>(null);
  const [appealReason, setAppealReason] = useState('');
  const [appealBusy, setAppealBusy] = useState(false);
  const [appealError, setAppealError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const result = await minesApi.mySubmissions(200);
    if (result.ok && result.data) {
      setSubs(result.data);
    } else {
      setError(result.error || 'Failed to load history');
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const submitAppeal = async (id: string) => {
    if (appealBusy) return;
    setAppealBusy(true);
    setAppealError(null);
    const result = await minesApi.appealSubmission(id, appealReason.trim());
    setAppealBusy(false);
    if (!result.ok) {
      setAppealError(result.error || 'Could not submit the appeal');
      return;
    }
    setAppealFor(null);
    setAppealReason('');
    toast('Appeal submitted for admin review');
    void load();
  };

  const groups: Array<{ day: string; items: MinesSubmission[] }> = [];
  for (const s of subs || []) {
    const key = dayKey(s.completed_at || s.created_at);
    let g = groups.find((x) => x.day === key);
    if (!g) { g = { day: key, items: [] }; groups.push(g); }
    g.items.push(s);
  }

  return (
    <div>
      <div className="view-head"><h1 className="text-gradient">History</h1><span className="sub">Your campaign timeline</span></div>

      {error && (
        <div className="card" style={{ backgroundColor: 'var(--red-dark)', borderColor: 'var(--red)', padding: 16, marginBottom: 16 }}>
          <div style={{ color: 'var(--red)', fontSize: 13 }}>
            ⚠ {error}{' '}
            <button onClick={load} style={{ cursor: 'pointer', color: 'var(--cyan)', textDecoration: 'underline', background: 'none', border: 'none', padding: 0 }}>[Retry]</button>
          </div>
        </div>
      )}

      {!loading && groups.length === 0 && (
        <div className="empty-state"><div className="es-ico">🕘</div><div className="es-t">No campaign history yet</div><div className="es-m">Completed campaigns and rewards will appear here.</div></div>
      )}

      {groups.map((g) => (
        <div key={g.day} className="card card-glow bg-gradient-card mb">
          <div className="sec-title"><h2>{g.day}</h2></div>
          {g.items.map((s) => {
            const state = submissionState(s);
            const paid = state === 'paid';
            const proof = resolveProofLink(s.proof_url);
            const appeal = s.appeal || null;
            return (
              <div key={s._id} className="list-row" style={{ flexWrap: 'wrap' }}>
                <span style={{ fontSize: 18 }}>{paid ? '💰' : state === 'rejected' ? '🚫' : '⏳'}</span>
                <div className="grow">
                  <div className="t">{s.title || `Submission ${s._id}`}</div>
                  <div className="m">
                    {appeal?.status === 'open'
                      ? 'Appeal under review by an admin'
                      : appeal?.status === 'upheld'
                        ? `Appeal upheld${appeal.decisionNote ? ` — ${appeal.decisionNote}` : ''}`
                        : paid
                          ? `Approved${s.completed_at ? ` · ${new Date(s.completed_at).toLocaleTimeString()}` : ''}`
                          : state === 'rejected'
                            ? (s.rejection_note || 'Rejected by reviewers')
                            : state === 'reviewing' ? 'Waiting on reviewer votes' : 'Waiting to be reviewed'}
                  </div>
                  {appeal?.status === 'overturned' && (
                    <div className="m tiny">Appeal overturned — {appeal.decisionNote || 'approved on appeal'}</div>
                  )}
                  {proof.kind !== 'none' && (
                    <a className="mc-link-open" style={{ marginTop: 5 }} href={proof.href} target="_blank" rel="noopener noreferrer nofollow">
                      {proof.kind === 'upload' ? '🖼 Proof screenshot' : `🔗 ${proof.label}`} <span aria-hidden>↗</span>
                    </a>
                  )}
                  {state === 'rejected' && !appeal && s.can_appeal !== false && appealFor !== s._id && (
                    <div style={{ marginTop: 6 }}>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => { setAppealFor(s._id); setAppealReason(''); setAppealError(null); }}
                      >
                        Appeal rejection
                      </button>
                    </div>
                  )}
                  {appealFor === s._id && (
                    <div style={{ marginTop: 8, width: '100%' }}>
                      <textarea
                        aria-label="Appeal reason"
                        placeholder="Why should this rejection be reconsidered?"
                        maxLength={500}
                        rows={3}
                        value={appealReason}
                        onChange={(e) => { setAppealReason(e.target.value); setAppealError(null); }}
                        style={{ width: '100%', padding: 8 }}
                      />
                      {appealError && <div role="alert" style={{ color: 'var(--red)', fontSize: 12, marginTop: 4 }}>{appealError}</div>}
                      <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={appealBusy}
                          onClick={() => void submitAppeal(s._id)}
                        >
                          {appealBusy ? 'Submitting…' : 'Submit appeal'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => { setAppealFor(null); setAppealError(null); }}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </div>
                <StatusChip status={submissionChipToken(s)} />
                {appeal?.status === 'open'
                  ? <span className="muted" style={{ fontSize: 12 }}>under appeal</span>
                  : paid
                    ? <b className="green">+{fmtNum(s.reward_amount)} {s.reward_currency || 'MLPTS'}</b>
                    : state === 'rejected'
                      ? <b className="red">0 MLPTS</b>
                      : <span className="muted" style={{ fontSize: 12 }}>unpaid</span>}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}
