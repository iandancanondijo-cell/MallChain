import { useCallback, useEffect, useState } from 'react';
import { fmtNum } from '../../components/ui';
import { minesApi, type ReviewerLeaderboardEntry, type ReviewerLeaderboardFeed } from '../../services/minesApi';

/**
 * The Proof Reviewer board — the second tab on the Mines leaderboard
 * (GET /api/task-assignment/reviewer/leaderboard).
 *
 * This UI did not exist. The service call did (minesApi.getReviewerLeaderboard)
 * and nothing in the app ever made it, so the people who actually decide whether
 * a participant's campaign proof is paid were invisible: a participant could see
 * their own rank but never who holds the pen. That is the asymmetry this board
 * closes.
 *
 * TWO RULES THIS PAGE KEEPS.
 *
 * 1. It shows only what the route returns. The route ranks reviewers by
 *    `mining_reputation`, then `total_earnings`, and every column below is one
 *    of those fields or the record that produced them (assigned vs voted,
 *    approval rate, slash total, streak). There is deliberately no combined
 *    "reviewer score" here, because the board would then be publishing a number
 *    nobody computed — the participant board can show a score because Mines
 *    settles rewards, and this one ranks a reputation the review service owns.
 *
 * 2. A near-empty board is the honest answer, not a bug. A reviewer has to hold
 *    a bond to be part of the pool at all, so most deployments will list one or
 *    two accounts. The empty state therefore says what being on this board
 *    requires, instead of implying the platform is broken or silently leaving a
 *    blank card that reads as a load failure.
 *
 * Ranks come from the server's `position`, never the array index, for the same
 * reason as the participant board: reviewers whose accounts are banned or closed
 * are dropped before the 50-row cut, so an index is a number the page invented.
 */
export default function ReviewerLeaderboard() {
  const [feed, setFeed] = useState<ReviewerLeaderboardFeed | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const result = await minesApi.getReviewerLeaderboard();
    if (result.ok && result.data) setFeed(result.data);
    // A read that failed is named as one. This route used to answer an empty
    // array on some failures, which is the same claim as "nobody is a reviewer
    // here" — a statement about the platform no database outage earns the right
    // to make.
    else setError(result.error || 'The reviewer board could not be read.');
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  const entries = feed?.entries || [];
  const meta = feed?.meta;
  // The reputation bar is relative to the top of THIS board, because there is no
  // published scale for mining_reputation. An absolute-looking 62% would be a
  // second invention; a bar beside the highest row is only a comparison.
  const maxReputation = Math.max(...entries.map((r) => r.mining_reputation ?? 0), 1);

  return (
    <div>
      {error && (
        <div className="card" style={{ backgroundColor: 'var(--red-dark)', borderColor: 'var(--red)', padding: 16, marginBottom: 16 }}>
          <div style={{ color: 'var(--red)', fontSize: 13 }}>
            ⚠ The reviewer board could not be read. {error}{' '}
            <button onClick={load} style={{ cursor: 'pointer', color: 'var(--cyan)', textDecoration: 'underline', background: 'none', border: 'none', padding: 0 }}>[Retry]</button>
          </div>
        </div>
      )}

      {loading && !feed && !error && (
        <div className="card card-glow bg-gradient-card"><div className="tiny">Loading the reviewer board…</div></div>
      )}

      {!loading && !error && feed && entries.length === 0 && (
        <div className="empty-state">
          <div className="es-ico">🛡️</div>
          <div className="es-t">No Proof Reviewers are bonded yet</div>
          {/* Says what the seat costs rather than gesturing at a fault: the pool
              is every account holding a reviewer bond, and an unstaked account
              is not in it no matter what else it has done. */}
          <div className="es-m">
            This board lists every account holding a Mines reviewer bond. Nobody has one, so no campaign proof can be
            approved yet — a reviewer needs a staked reviewer status (a bond at or above the minimum) and an approved
            validator application before proofs are assigned to them.
          </div>
          <a className="btn btn-ghost mt" href="#/mines/reviewer-stake" style={{ display: 'inline-block' }}>Review what bonding pays</a>
        </div>
      )}

      {!error && entries.length > 0 && (
        <div className="card card-glow bg-gradient-card">
          {entries.map((r) => (
            <div key={r.id} className="lb-row">
              <span className="lb-rank">{r.position === 1 ? '🥇' : r.position === 2 ? '🥈' : r.position === 3 ? '🥉' : r.position}</span>
              <div className="lb-name">
                <div className="t">
                  {r.display_name}
                  <span className={'mc-badge ' + (r.stake_status === 'active' ? 'b-approved' : r.stake_status === 'suspended' ? 'b-rejected' : 'b-pending')}>
                    {r.stake_status}
                  </span>
                  {applicationWord(r)}
                </div>
                {/* Why they are here: the vote record is what moves a reviewer's
                    reputation, so it belongs beside the position rather than
                    behind a click. */}
                <div className="m">
                  {r.tasks_voted} of {r.tasks_assigned} assigned proof{r.tasks_assigned === 1 ? '' : 's'} voted
                  {r.tasks_assigned > 0 ? ` · ${r.response_rate}% answered` : ' · nothing assigned yet'}
                  {r.missed_vote_streak > 0 ? ` · ${r.missed_vote_streak} missed in a row` : ''}
                </div>
              </div>
              <div className="lb-acc">
                <div className="bar"><i style={{ width: `${((r.mining_reputation ?? 0) / maxReputation) * 100}%` }} /></div>
              </div>
              <div className="lb-stat">
                <div className="t">{r.mining_reputation === null ? '—' : fmtNum(r.mining_reputation)}</div>
                <div className="m">mining reputation</div>
              </div>
              <div className="lb-stat">
                <div className="t gold">{fmtNum(r.total_earnings)} <span className="unit" style={{ fontSize: 10 }}>MLPTS</span></div>
                <div className="m">earned from reviews</div>
              </div>
              <div className="lb-stat">
                <div className="t">{fmtNum(r.staked_amount)}</div>
                <div className="m">{stakeNote(r)}</div>
              </div>
            </div>
          ))}
        </div>
      )}

      {entries.length > 0 && (
        <div className="muted" style={{ fontSize: 11.5, marginTop: 8 }}>
          {/* The ranking rule in the board's own words, because "who is first"
              is meaningless without it, and the denominator, because a reviewer
              absent from this list is usually simply unbonded. */}
          Ranked by {meta?.ranking || 'mining_reputation, then total_earnings'} over the whole bonded pool —{' '}
          {entries.length >= (meta?.totalReviewers ?? entries.length)
            ? `all ${entries.length} bonded reviewer${entries.length === 1 ? '' : 's'} are listed`
            : `the top ${entries.length} of ${meta?.totalReviewers ?? entries.length}`}
          . Accounts whose bond is closed are not listed, and neither is anyone whose account is banned or deleted.
          {' '}A bond is one half of what being assigned a proof requires; the other is an approved validator
          application, shown per row only when the approval list could be read.
        </div>
      )}

      {meta && !meta.approval_list_available && entries.length > 0 && (
        <div className="card mt" style={{ borderColor: 'var(--gold)', backgroundColor: 'var(--bg-2)', padding: 14 }}>
          <div className="tiny" style={{ color: 'var(--txt-2)' }}>
            {/* Missing data stated as missing. Without this line an absent badge
                reads as "not approved", which is a verdict no one issued. */}
            The validator application list could not be read when this board loaded, so no row here says anything
            about its reviewer&rsquo;s application. That is a read that failed, not a rejection.{' '}
            <button onClick={load} style={{ cursor: 'pointer', color: 'var(--cyan)', textDecoration: 'underline', background: 'none', border: 'none', padding: 0 }}>[Retry]</button>
          </div>
        </div>
      )}

      {feed && entries.length > 0 && (
        <div className="card card-glow bg-gradient-card mt">
          <div className="sec-title"><h2>How to read a reviewer</h2></div>
          <div className="tiny" style={{ color: 'var(--txt-2)', lineHeight: 1.7 }}>
            <div>• <strong>Mining reputation</strong> is the review service&rsquo;s own standing for this account and is the
              first thing the board sorts on. It is not a percentage and not comparable to a validator score.</div>
            <div>• <strong>Earned from reviews</strong> is MLPTS this reviewer was paid for votes that settled, and it is
              the tie-break when two reputations match.</div>
            <div>• <strong>Bond</strong> is what their stake currently covers against the minimum a reviewer must hold —
              a suspended bond still appears, because a suspended reviewer has a history worth reading.</div>
            <div>• <strong>Answered</strong> is the share of proofs assigned to them that they actually voted on. A high
              reputation with a low answered rate is someone who reviewed well while they were active.</div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The application half of the reviewer rule, in one of three words.
 *
 * `application_approved` is null when the route could not read the approval list
 * (meta.approval_list_available is false) and that prints nothing here rather
 * than "not approved" — see the banner below the board, which says the whole
 * column is unavailable instead of letting nine rows look like nine rejections.
 */
function applicationWord(r: ReviewerLeaderboardEntry) {
  if (r.application_approved === true) return <span className="mc-badge b-progress">application approved</span>;
  if (r.application_approved === false) return <span className="mc-badge b-pending">application pending</span>;
  return null;
}

/** The minimum a bond is measured against, when the reviewer record carries one. */
function stakeNote(r: ReviewerLeaderboardEntry) {
  if (r.min_required_stake === null) return 'MLPTS bonded';
  return `of ${fmtNum(r.min_required_stake)} required`;
}
