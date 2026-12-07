/**
 * The reviewer-capacity ballot on the Governance page.
 *
 * It shares this page with x/gov proposals because it is the same act — the
 * platform asking a stakeholder to decide something — and it is the only place
 * users look for that. It is not an on-chain proposal: the electorate is accounts
 * holding an active review bond and each ballot weighs that bond, so the numbers
 * here are labelled MLPTS of review bond and never delegated stake. Nothing about
 * it reaches chain state (backend routes/reviewerCapacity.js).
 *
 * Whether a ballot is on the table is decided by the queue, not by anyone pressing
 * a button, so this component's job is to be legible in both states: the open
 * ballot with its tally, or the measurement that says the pool can cope.
 */
import { useCallback, useEffect, useState } from 'react';
import { store } from '../../store/store';
import { useStoreVersion, toast } from '../../components/ui';
import { governanceApi, type CapacityPoll, type ReviewerCapacityView } from '../../services/governanceApi';
import { AlertTriangle, Clock, Users, Vote } from 'lucide-react';

const MINUTE_MS = 60_000;

/** "21h 40m" / "40m" — the window is a day, so hours are what a voter acts on. */
function fmtRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / MINUTE_MS));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}

function fmtWhen(value: string | null | undefined): string {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime())
    ? '—'
    : d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

const share = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

/** The fields the backlog sentence needs, from either the live measurement or a recorded trigger. */
interface Backlog {
  open_submissions: number;
  unassigned_submissions?: number;
  eligible_reviewers: number | null;
  staked_reviewers: number;
  votes_per_reviewer: number | null;
  minutes_to_clear: number | null;
  minutes_per_vote: number;
  band_minutes: number;
  trigger_votes: number;
}

const fromTrigger = (poll: CapacityPoll): Backlog => ({
  open_submissions: poll.trigger?.openSubmissions ?? 0,
  eligible_reviewers: poll.trigger?.eligibleReviewers ?? null,
  staked_reviewers: poll.trigger?.stakedReviewers ?? poll.electorate,
  votes_per_reviewer: poll.trigger?.votesPerReviewer ?? null,
  minutes_to_clear: poll.trigger?.minutesToClear ?? null,
  minutes_per_vote: poll.trigger?.minutesPerVote ?? 0,
  band_minutes: poll.trigger?.bandMinutes ?? 0,
  trigger_votes: poll.trigger?.triggerVotes ?? 0,
});

/**
 * The claim a ballot rests on, in one line. Deliberately per-reviewer rather than
 * a total: the recorded trigger does not keep the projected slot count, and a
 * figure that does not multiply out is worse than no figure.
 */
function backlogLine(m: Backlog): string {
  const approved = m.eligible_reviewers === null
    ? 'the approved pool could not be read'
    : `${m.eligible_reviewers} of ${m.staked_reviewers} bonded reviewers are approved to take work`;
  return `${m.open_submissions} submission${m.open_submissions === 1 ? '' : 's'} in review, ${approved}. `
    + `That is ${m.votes_per_reviewer ?? '—'} review vote${m.votes_per_reviewer === 1 ? '' : 's'} owed per reviewer `
    + `— about ${m.minutes_to_clear ?? '—'} minutes at ${m.minutes_per_vote} minutes each, against a `
    + `${m.band_minutes}-minute band and a ${m.trigger_votes}-vote trigger.`;
}

/** Why no ballot is on the table, naming the measurement the rule used. */
function blockerLine(view: ReviewerCapacityView): string {
  const s = view.snapshot;
  switch (view.blocker) {
    case 'approval_list_unreadable':
      return 'The platform could not read its own reviewer approval list, so no ballot can be opened or counted fairly. That is ours to fix, not a judgement on your queue.';
    case 'no_staked_reviewers':
      return 'No account holds an active review bond right now, so there is no electorate to ask.';
    case 'no_eligible_reviewers':
      return `${s.staked_reviewers} account${s.staked_reviewers === 1 ? '' : 's'} hold a review bond, but none of them is approved to take submissions, so a wider pool would not clear this queue.`;
    case 'not_overloaded':
      return backlogLine(s);
    case 'at_ceiling':
      return `Submissions already go to the ceiling of ${s.ceiling} reviewers per submission, and no bonded account is waiting on approval, so a yes could change nothing.`;
    default:
      return 'A ballot is not on the table right now.';
  }
}

function Tally({ label, yes, no, deciding }: { label: string; yes: number; no: number; deciding?: boolean }) {
  return (
    <div>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
        <span className="tiny" style={{ color: deciding ? 'var(--txt-2)' : 'var(--txt-3)' }}>
          {label}{deciding && <b style={{ color: 'var(--txt-2)' }}> · decides</b>}
        </span>
        <span style={{ fontSize: 12.5 }}>
          <b style={{ color: 'var(--green-2)' }}>Yes {yes.toLocaleString()}</b>
          <span style={{ color: 'var(--txt-3)' }}> · </span>
          <span style={{ color: 'var(--red-2)' }}>No {no.toLocaleString()}</span>
        </span>
      </div>
      <div className="bar" style={{ marginTop: 5 }}>
        <i style={{ width: `${share(yes, yes + no)}%`, background: 'linear-gradient(90deg, var(--green-2), var(--accent))' }} />
      </div>
    </div>
  );
}

export default function ReviewerCapacity() {
  useStoreVersion();
  const signedIn = store.state.user.authed;

  const [view, setView] = useState<ReviewerCapacityView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [balloting, setBalloting] = useState<'yes' | 'no' | null>(null);
  const [ballotError, setBallotError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async () => {
    const res = await governanceApi.getReviewerCapacity();
    if (res.ok && res.data) {
      setView(res.data);
      setError(null);
    } else {
      setError(res.error || 'Reviewer capacity could not be read.');
    }
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const poll = view?.open_poll ?? null;
  const windowClosed = Boolean(poll && new Date(poll.closesAt).getTime() <= now);

  // Tick only while a ballot is open, and refetch once at the moment the window
  // shuts: the tally runs on a schedule, so until it lands the card must not offer
  // buttons the server will refuse. Both timers are keyed on the poll itself, so a
  // refetch cannot re-arm them and loop.
  useEffect(() => {
    if (!poll) return undefined;
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    const closesIn = Math.max(0, new Date(poll.closesAt).getTime() - Date.now());
    const settle = setTimeout(load, closesIn + MINUTE_MS);
    return () => { clearInterval(tick); clearTimeout(settle); };
  }, [poll?._id, poll?.closesAt, load]);

  const ballot = async (option: 'yes' | 'no') => {
    if (!poll) return;
    setBalloting(option);
    setBallotError(null);
    const res = await governanceApi.voteReviewerCapacity(poll._id, option);
    setBalloting(null);
    if (!res.ok) {
      // The refusal's machine code only reaches us as `error` text plus
      // `serverCode`, and each reason needs its own answer — a bond that already
      // balloted is not an unapproved account.
      setBallotError(res.error || 'Your ballot was not recorded.');
      load();
      return;
    }
    toast(`Ballot counted — ${res.data?.weight ?? 0} MLPTS of review bond`);
    load();
  };

  const header = (
    <div className="sec-title mt">
      <h2>Reviewer capacity</h2>
      <span className="sub">off-chain — bonded Proof Reviewers decide the size of their own pool</span>
    </div>
  );

  if (error) {
    return (
      <>
        {header}
        <div className="wallet-error-card" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <AlertTriangle size={16} style={{ color: 'var(--red)', flexShrink: 0 }} />
          <span style={{ color: 'var(--red)', fontSize: 13, flex: 1 }}>{error}</span>
          <button onClick={() => { setLoading(true); load(); }} className="sec-link-btn" style={{ color: 'var(--red)' }}>Retry</button>
        </div>
      </>
    );
  }

  if (loading || !view) {
    return (
      <>
        {header}
        <div className="card" style={{ padding: 14, display: 'flex', alignItems: 'center', gap: 10 }}>
          <span className="spin" />
          <span className="tiny muted">Measuring the review queue…</span>
        </div>
      </>
    );
  }

  const s = view.snapshot;

  return (
    <>
      {header}

      {poll ? (
        <div className="card card-glow bg-gradient-card" style={{ padding: 16, display: 'grid', gap: 12 }}>
          <div className="row" style={{ alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span className="chip green"><Vote size={12} style={{ marginRight: 5 }} />Ballot open</span>
            <span className="chip"><Users size={12} style={{ marginRight: 5 }} />{poll.electorate} bonded reviewer{poll.electorate === 1 ? '' : 's'} may ballot</span>
            <span className="chip"><Clock size={12} style={{ marginRight: 5 }} />
              {windowClosed ? 'window closed' : `closes in ${fmtRemaining(new Date(poll.closesAt).getTime() - now)}`}
            </span>
          </div>

          <div style={{ fontSize: 15.5, fontWeight: 600, lineHeight: 1.45 }}>{poll.question}</div>
          <div className="tiny muted">{backlogLine(fromTrigger(poll))}</div>

          <div style={{ display: 'grid', gap: 10 }}>
            <Tally label="By review bond (MLPTS)" yes={poll.yesWeight} no={poll.noWeight} deciding />
            <Tally label="By reviewers" yes={poll.yesCount} no={poll.noCount} />
          </div>

          <div className="tiny muted">
            The larger side by review bond wins outright — the reviewer count is shown beside it, not in place of it.
            {' '}{poll.yesCount + poll.noCount} of {poll.quorum} ballot{(poll.yesCount + poll.noCount) === 1 ? '' : 's'} needed for either side to win —{' '}
            {poll.yesCount + poll.noCount >= poll.quorum
              ? 'quorum reached'
              : 'below it the ballot expires undecided and nothing changes'}.
          </div>

          {ballotError && (
            <div className="tiny" style={{ color: 'var(--red)' }}>{ballotError}</div>
          )}

          {poll.my_ballot ? (
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <span className="chip green">Your ballot is counted: {poll.my_ballot === 'yes' ? 'Yes' : 'No'}</span>
              <span className="tiny muted" style={{ alignSelf: 'center' }}>Ballots cannot be changed once cast.</span>
            </div>
          ) : windowClosed ? (
            <div className="tiny muted">
              The voting window has closed. The tally runs against the ballots on record, so this card updates itself.
            </div>
          ) : !signedIn ? (
            <div className="tiny muted">Sign in to ballot. Only an account holding an active review bond carries weight here.</div>
          ) : view.can_vote ? (
            <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <button className="btn btn-primary" disabled={balloting !== null} onClick={() => ballot('yes')}>
                {balloting === 'yes' && <span className="spin" />} Yes, add reviewers
              </button>
              <button className="btn btn-ghost" disabled={balloting !== null} onClick={() => ballot('no')}>
                {balloting === 'no' && <span className="spin" />} No, keep the pool as is
              </button>
              <span className="tiny muted">Your ballot weighs your review bond, the same quantity that weights your pay.</span>
            </div>
          ) : (
            <div className="tiny muted">
              Your account holds no active review bond, so it cannot ballot on this.{' '}
              <a className="sec-link" href="#/mines/reviewer/stake" style={{ color: 'var(--accent)' }}>Review what bonding pays</a>
            </div>
          )}
        </div>
      ) : (
        <div className="card" style={{ padding: 14, display: 'grid', gap: 8 }}>
          <div className="row" style={{ alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span className="chip"><Vote size={12} style={{ marginRight: 5 }} />{s.reviewers_per_task} reviewers per submission</span>
            <span className="chip"><Users size={12} style={{ marginRight: 5 }} />
              {s.eligible_reviewers === null ? s.staked_reviewers : `${s.eligible_reviewers} of ${s.staked_reviewers}`} approved reviewers
            </span>
            {view.bonus_reviewers > 0 && (
              <span className="chip gold">+{view.bonus_reviewers} from passed ballots</span>
            )}
          </div>
          <div className="tiny muted">
            {view.blocker === null
              ? `The queue is past the trigger — ${backlogLine(s)} The platform opens this ballot on its own, on its next check.`
              : blockerLine(view)}
          </div>
          {s.unassigned_submissions > 0 && (
            <div className="tiny muted">
              {s.unassigned_submissions} submission{s.unassigned_submissions === 1 ? '' : 's'} still to be assigned
              — counted in the projection above at {s.reviewers_per_task} reviewers each.
            </div>
          )}
          {view.next_poll_at && (
            <div className="tiny muted">
              No ballot before {fmtWhen(view.next_poll_at)}, win or lose — a busy queue is not polled repeatedly.
            </div>
          )}
        </div>
      )}

      {view.recent.length > 0 && (
        <div className="vgrid" style={{ display: 'grid', gap: 8, marginTop: 10 }}>
          {view.recent.map((p) => (
            <div key={String(p._id)} className="card" style={{ padding: 12 }}>
              <div className="row" style={{ alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <div className="grow" style={{ fontSize: 13 }}><b>{p.question}</b></div>
                <span className="tiny muted">{p.outcome?.reason.endsWith('_apply_failed') ? 'passed, grant incomplete' : (p.status ?? 'unknown')}</span>
              </div>
              <div className="tiny muted" style={{ marginTop: 4 }}>
                {p.yesWeight.toLocaleString()} vs {p.noWeight.toLocaleString()} MLPTS of review bond
                {' · '}{p.yesCount + p.noCount} ballot{(p.yesCount + p.noCount) === 1 ? '' : 's'} of {p.quorum} needed
                {p.outcome?.applicantsApproved ? ` · ${p.outcome.applicantsApproved} reviewer${p.outcome.applicantsApproved === 1 ? '' : 's'} approved` : ''}
                {p.outcome?.reviewersPerTask ? ` · now ${p.outcome.reviewersPerTask} per submission` : ''}
                {' · '}{fmtWhen(p.decidedAt ?? p.openedAt)}
              </div>
              {p.outcome?.reason.endsWith('_apply_failed') && (
                <div className="tiny" style={{ color: 'var(--warning)', marginTop: 4 }}>
                  Reviewers passed this ballot, but granting it failed part way. An admin finishes it from the validator window.
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
