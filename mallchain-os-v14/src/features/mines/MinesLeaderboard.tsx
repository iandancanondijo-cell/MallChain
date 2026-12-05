import { useCallback, useEffect, useState } from 'react';
import { useStoreVersion, fmtNum, fmtMoney, ScoreRing } from '../../components/ui';
import { AccountPicture } from '../../components/WalletIdentity';
import { useCurrencyConverter } from '../../services/currency';
import { useMallpointsPrice } from '../../hooks/useMallpointsPrice';
import { store } from '../../store/store';
import ReviewerLeaderboard from './ReviewerLeaderboard';
import {
  minesApi,
  type EarningsSummary,
  type ParticipantLeaderboardFeed,
  type ParticipantRanking,
  type MinesProfile,
} from '../../services/minesApi';

/**
 * Mines leaderboard — two boards on one screen.
 *
 * PARTICIPANTS (the default): the real top Campaign Participants, ranked by
 * what Mines actually paid them (backend/src/routes/mines.js: GET /leaderboard).
 * REVIEWERS: the Proof Reviewer pool that vote on those participants' proofs
 * (GET /task-assignment/reviewer/leaderboard), on the same screen because a
 * participant deciding whether to trust a verdict reasonably wants to see who
 * handed it down. The reviewer board's service call existed for a long time
 * with nothing in the app ever making it — a whole feature that was invisible.
 *
 * Every figure on the participant board is Mallpoints, which has no price of
 * its own: the server quotes it in KES from its own economy constants, over the
 * dedicated rate endpoint (hooks/useMallpointsPrice.ts → GET
 * /api/mallpoints/price) that the purchase screen reads too. The fiat line is
 * therefore derived in the browser from that rate rather than baked into the
 * ranked rows, so a rate change cannot leave stale money figures on a board
 * that only re-fetches when it reloads. When the rate is unavailable the row
 * says so instead of printing a number computed from a guess.
 *
 * Ranks are the server's, never the array's. The board drops participants whose
 * account is banned or deleted before it cuts to 50, so `entry.position` is the
 * only number that cannot silently disagree with the ranking — and a person
 * below the displayed 50 gets their real place from GET /leaderboard/me, which
 * reads the whole pool. Previously "your rank" was found by searching the
 * visible rows, so 51st and below were told nothing at all.
 *
 * Privacy is the server's too. This screen is reachable without a session, so
 * each row carries what that account allowed others to see: a hidden profile
 * arrives as the anonymous handle with no picture (identified: false), and a
 * participant who hid their activity is not in the list at all while still
 * holding their rank — which is why the numbering can skip and why
 * meta.activityHidden is printed. See backend/src/utils/profileVisibility.js.
 */
export default function MinesLeaderboard() {
  useStoreVersion();
  const st = store.state;
  const cur = st.prefs.currency;
  const toDisplay = useCurrencyConverter(cur);
  const { pointPriceKes, pegSource, error: priceError } = useMallpointsPrice();

  const [tab, setTab] = useState<'participants' | 'reviewers'>('participants');
  const [board, setBoard] = useState<ParticipantLeaderboardFeed | null>(null);
  const [profile, setProfile] = useState<MinesProfile | null>(null);
  // Lifetime campaign rewards for THIS account. Read from the account's own
  // settled submissions, not inferred from whether a row exists.
  const [mine, setMine] = useState<EarningsSummary | null>(null);
  // This account's place in the whole ranking, which the 50 displayed rows
  // cannot tell anyone about. `rank` stays null until it is answered, so the
  // card says "not read yet" instead of guessing from the visible rows.
  const [rank, setRank] = useState<ParticipantRanking | null>(null);
  const [rankError, setRankError] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** The small money figure beside a Mallpoints amount, or an honest reason. */
  const fiat = (mlpts: number) => {
    if (pointPriceKes === null) return priceError ? 'rate feed unreachable' : 'rate unavailable';
    const converted = toDisplay(mlpts * pointPriceKes, 'KES');
    return converted === null ? 'rate loading…' : `≈ ${fmtMoney(converted, cur)}`;
  };
  /** One Mallpoint in the display currency, for the card that states the rate. */
  const ratePerPoint = pointPriceKes === null ? null : toDisplay(pointPriceKes, 'KES');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [lbResult, profileResult, summaryResult, rankResult] = await Promise.all([
      minesApi.campaignLeaderboard(),
      minesApi.getProfile(),
      minesApi.getEarningsSummary(),
      minesApi.myParticipantRank(),
    ]);
    if (lbResult.ok && lbResult.data) setBoard(lbResult.data);
    // A read that failed is named as one. It used to fall through to the same
    // "No participants yet" screen an empty platform gets, which is a statement
    // about the platform that a database outage does not entitle it to.
    else setError(lbResult.error || 'The leaderboard could not be read.');
    if (profileResult.ok && profileResult.data) setProfile(profileResult.data);
    if (summaryResult.ok && summaryResult.data) setMine(summaryResult.data);
    if (rankResult.ok && rankResult.data) setRank(rankResult.data);
    else setRankError(true);
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const entries = board?.entries || [];
  const total = board?.meta?.totalParticipants ?? null;
  // Ranked but not shown, because the account hides its activity. Without this
  // number a board whose rows jump from #2 to #4 looks like a rendering bug,
  // and "top 48 of 50" looks like two participants vanished.
  const hidden = board?.meta?.activityHidden ?? 0;
  const maxEarned = Math.max(...entries.map((r) => r.earned), 1);

  const standing = (() => {
    // The server's answer about this account, whatever the displayed rows show.
    if (rank?.ranked && rank.rank !== null) {
      return {
        headline: `#${rank.rank} of ${rank.totalParticipants} ranked participants`,
        detail: `${fmtNum(rank.earned)} MLPTS approved from ${rank.tasks} completed campaign${rank.tasks === 1 ? '' : 's'}. ${rank.rank > (rank.boardLimit ?? 50) ? 'You are below the rows shown above — this board lists the top ' + (rank.boardLimit ?? 50) + ', your place is counted over everyone ranked.' : ''}`,
      };
    }
    if (rank && !rank.ranked) {
      return {
        headline: 'Not ranked yet',
        detail: `You are not in the ranked list yet — only approved campaign rewards count here, and your wallet balance is not part of it. ${rank.totalParticipants} participant${rank.totalParticipants === 1 ? '' : 's'} ${rank.totalParticipants === 1 ? 'is' : 'are'} ranked ahead of nobody.`,
      };
    }
    // /leaderboard/me did not answer. Fall back to what the account's own
    // settled rewards prove, and say the ranking itself was not read.
    return {
      headline: 'Rank not read',
      detail: mine && mine.approvedCount > 0
        ? `You have earned rewards but are not in the rows above — this board lists the top ${entries.length}${total === null ? '' : ` of ${total}`}, and the full ranking could not be read just now.${rankError ? ' Retry to get your place.' : ''}`
        : 'You are not in the ranked list yet — only approved campaign rewards count here, and your wallet balance is not part of it.',
    };
  })();

  return (
    <div>
      <div className="view-head">
        <h1 className="text-gradient">Leaderboard</h1>
        <span className="sub">Top Campaign Participants by Mallpoints approved from completed campaigns, and the Proof Reviewers who approve them</span>
        {rank?.ranked && rank.rank !== null && (
          <span className="chip gold">Your rank: #{rank.rank} of {rank.totalParticipants}</span>
        )}
      </div>

      <div className="lb-tabs" role="tablist" aria-label="Leaderboard sections">
        <button
          type="button"
          id="lb-tab-participants"
          className="lb-tab"
          role="tab"
          aria-selected={tab === 'participants'}
          aria-controls="lb-panel-participants"
          onClick={() => setTab('participants')}
        >
          Participants{total !== null ? <span className="lb-tab-count">{total}</span> : null}
        </button>
        <button
          type="button"
          id="lb-tab-reviewers"
          className="lb-tab"
          role="tab"
          aria-selected={tab === 'reviewers'}
          aria-controls="lb-panel-reviewers"
          onClick={() => setTab('reviewers')}
        >
          Proof Reviewers
        </button>
      </div>

      {tab === 'participants' && (
        <div role="tabpanel" id="lb-panel-participants" aria-labelledby="lb-tab-participants">
          {error && (
            <div className="card" style={{ backgroundColor: 'var(--red-dark)', borderColor: 'var(--red)', padding: 16, marginBottom: 16 }}>
              <div style={{ color: 'var(--red)', fontSize: 13 }}>
                ⚠ The leaderboard could not be read. {error}{' '}
                <button onClick={load} style={{ cursor: 'pointer', color: 'var(--cyan)', textDecoration: 'underline', background: 'none', border: 'none', padding: 0 }}>[Retry]</button>
              </div>
            </div>
          )}

          {loading && !board && !error && (
            <div className="card card-glow bg-gradient-card"><div className="tiny">Loading the leaderboard…</div></div>
          )}

          {!loading && !error && board && entries.length === 0 && (
            <div className="empty-state">
              <div className="es-ico">🏆</div>
              <div className="es-t">No participants yet</div>
              <div className="es-m">Nobody has had a campaign proof approved since Mines started paying rewards, so there is nothing to rank. Complete a campaign and have reviewers approve the proof to appear here.</div>
            </div>
          )}

          {!error && entries.length > 0 && (
            <div className="card card-glow bg-gradient-card">
              {entries.map((r) => (
                <div key={r.id} className={'lb-row' + (profile?.id === r.id ? ' mine' : '')}>
                  {/* The server's rank, including on the medal slots — a
                      renumbered board must never be able to show the wrong
                      number beside a name. */}
                  <span className="lb-rank">{r.position === 1 ? '🥇' : r.position === 2 ? '🥈' : r.position === 3 ? '🥉' : r.position}</span>
                  {/* For a hidden profile the server already sent avatarUrl:
                      null, so this renders the letter fallback and no picture
                      can leak. */}
                  <AccountPicture avatarUrl={r.avatarUrl} name={r.name} size={28} />
                  <div className="lb-name">
                    <div className="t">{r.name} {profile?.id === r.id && <span className="mc-badge b-approved">You</span>}</div>
                    <div className="m">
                      {r.tasks} task{r.tasks === 1 ? '' : 's'} completed
                      {/* The name is an anonymous handle because the account
                          chose that, and saying so is the difference between
                          "privacy respected" and "data missing". */}
                      {r.identified === false && (
                        <span> · profile hidden by choice</span>
                      )}
                    </div>
                  </div>
                  <div className="lb-acc"><div className="bar"><i style={{ width: `${(r.earned / maxEarned) * 100}%` }} /></div></div>
                  <div className="lb-stat">
                    <div className="t">{fmtNum(r.earned)} <span className="unit" style={{ fontSize: 10 }}>MLPTS</span></div>
                    {/* The money figure is this account's ranking turned into what it
                        is worth, at the live Mallpoints rate — not a second reward. */}
                    <div className="m">{fiat(r.earned)}</div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {entries.length > 0 && (
            <div className="muted" style={{ fontSize: 11.5, marginTop: 8 }}>
              {/* Counted in the pool, and said as a count of THIS list rather
                  than of the limit: with hidden participants the two are not
                  the same number, and "the top 50" over 48 rows would be a
                  claim this page cannot support. */}
              Showing {entries.length} of {total ?? entries.length} ranked participant{total === 1 ? '' : 's'} — participants whose accounts are banned or closed are not ranked at all.{' '}
              The money line under each score values that miner&rsquo;s Mallpoints at the live rate &mdash; a way to read the size of a lead, not an amount anyone can withdraw.
              {hidden > 0 && (
                <div>
                  {/* Its own element, because the gap in the numbering above is
                      explained by what is deliberately not here: a participant
                      who hides their activity keeps their place in the
                      ranking, they are simply not listed. */}
                  {hidden} ranked participant{hidden === 1 ? '' : 's'} hid their activity from this view, so they are counted in the ranking but not listed above.
                </div>
              )}
            </div>
          )}

          {profile && (
            <div className="card card-glow bg-gradient-card mt">
              <div className="sec-title"><h2>Your standing</h2></div>
              {/* Your total comes from your own settled submissions, not from the
                  ranked rows: this board is a slice, so 51st and below would
                  otherwise read as having earned nothing. */}
              <div className="earn-grid" style={{ marginBottom: 12 }}>
                <div className="card earn-card">
                  <div className="lbl">Mallpoints you have made</div>
                  <div className="num">{fmtNum(mine?.approvedMlpts ?? 0)} <span className="unit" style={{ fontSize: 11 }}>MLPTS</span></div>
                  <div className="def">
                    {mine
                      ? `Approved by reviewers across ${mine.approvedCount} completed campaign task${mine.approvedCount === 1 ? '' : 's'}, since your first one.`
                      : 'Not loaded yet.'}
                  </div>
                  <div className="src">task_submissions · settled rewards</div>
                </div>
                <div className="card earn-card">
                  <div className="lbl">What that is worth</div>
                  <div className="num" style={{ fontSize: pointPriceKes === null ? 14 : 20 }}>{fiat(mine?.approvedMlpts ?? 0)}</div>
                  <div className="def">
                    {ratePerPoint === null
                      ? 'No rate, so no money figure is printed.'
                      : `${fmtNum(mine?.approvedMlpts ?? 0)} MLPTS at the live Mallpoints rate of ${fmtMoney(ratePerPoint, cur)} each${cur === 'KES' ? '' : ' (converted from KES)'}.`}
                  </div>
                  <div className="src">mallpoints/price · pointPriceKes{pegSource === 'default' ? ' (deployment default)' : ''}, {cur}</div>
                </div>
              </div>
              {rank?.ranked && rank.rank !== null ? (
                <div className="row">
                  <ScoreRing
                    pct={Math.round(((mine?.approvedMlpts ?? rank.earned) / Math.max(mine?.approvedMlpts ?? rank.earned, entries[0]?.earned ?? 1)) * 100)}
                    size={84}
                    label="Share of top earner"
                  />
                  <div>
                    <div style={{ fontSize: 15, fontWeight: 800 }}>{standing.headline}</div>
                    <div className="muted" style={{ fontSize: 12.5 }}>{standing.detail}</div>
                  </div>
                </div>
              ) : (
                <div>
                  {/* The headline prints in every branch, not only the good one:
                      "Rank not read" is the sentence a reader needs before they
                      decide what to do about the paragraph under it. */}
                  <div style={{ fontSize: 15, fontWeight: 800 }}>{standing.headline}</div>
                  <div className="muted" style={{ fontSize: 12.5 }}>
                    {standing.detail}
                    {rankError && (
                      <> <button onClick={load} style={{ cursor: 'pointer', color: 'var(--cyan)', textDecoration: 'underline', background: 'none', border: 'none', padding: 0 }}>[Retry]</button></>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {tab === 'reviewers' && (
        <div role="tabpanel" id="lb-panel-reviewers" aria-labelledby="lb-tab-reviewers">
          <ReviewerLeaderboard />
        </div>
      )}
    </div>
  );
}
