import { useCallback, useEffect, useState } from 'react';
import { useStoreVersion, fmtNum, fmtMoney, ScoreRing } from '../../components/ui';
import { AccountPicture } from '../../components/WalletIdentity';
import { useCurrencyConverter } from '../../services/currency';
import { useMallpointsPrice } from '../../hooks/useMallpointsPrice';
import { store } from '../../store/store';
import ReviewerLeaderboard from './ReviewerLeaderboard';
import {
  minesApi,
  sourceColor,
  sourceLabel,
  type EarningsSummary,
  type LeaderAnalyticsFeed,
  type MinesLifetimeStats,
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
 *
 * Below the board sit the two things a ranking cannot say by itself. SINCE THE
 * FIRST TASK is the platform's lifetime totals (GET /lifetime) — how many
 * campaigns Mallchain has ever carried, how much Mallpoints that has paid out,
 * and what is left held today. WHERE YOU STAND turns this account's rank into
 * measures a single number hides: how much of the pool it is ahead of, the size
 * of the gap to the place above (only when that account is listed at all), and
 * whether the rank is moving, which comes from the hourly record written by
 * jobs/participationSnapshots.js rather than from two page loads remembered.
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
  // Mallchain's own totals since the first campaign, and the hourly record
  // behind the board. Both are signed-in reads and this screen is reachable
  // without a session, so a null here is a normal state and renders as nothing
  // rather than as a zero.
  const [lifetime, setLifetime] = useState<MinesLifetimeStats | null>(null);
  const [leaders, setLeaders] = useState<LeaderAnalyticsFeed | null>(null);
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
    const [lbResult, profileResult, summaryResult, rankResult, lifetimeResult, leadersResult] = await Promise.all([
      minesApi.campaignLeaderboard(),
      minesApi.getProfile(),
      minesApi.getEarningsSummary(),
      minesApi.myParticipantRank(),
      minesApi.lifetimeStats(),
      minesApi.leaderAnalytics(72),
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
    if (lifetimeResult.ok && lifetimeResult.data) setLifetime(lifetimeResult.data);
    if (leadersResult.ok && leadersResult.data) setLeaders(leadersResult.data);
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

  // Narrowed once so the closures below can use it: TS does not carry a
  // property's null-check into a callback, so `rank.rank` would widen back to
  // `number | null` inside every `.find`/`.map` that reads it.
  const myRank = rank?.ranked ? rank.rank : null;

  /** "Dec 5, 14:00" from a snapshot hour key like "2026-12-05T14". */
  const hourLabel = (h: string) =>
    new Date(`${h}:00:00Z`).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

  /* --- What this account's place on the board actually measures. --- */
  // Both sides of the ring come from the ranking itself: rank.earned is the
  // server's figure for this account and entries[0].earned is the top of the
  // same board. The caller used to divide `mine.approvedMlpts` by the max of
  // that same value and the leader's, so an account holding more than the
  // board's first row was drawn at a full circle while its rank said otherwise.
  const myEarned = rank?.earned ?? mine?.approvedMlpts ?? 0;
  const leaderEarned = entries[0]?.earned ?? 0;
  const shareOfLeader = leaderEarned > 0 ? Math.min(100, Math.round((myEarned / leaderEarned) * 100)) : null;
  const pool = rank?.totalParticipants ?? total ?? 0;
  const aheadOf = myRank !== null && pool > 0 ? Math.max(pool - myRank, 0) : null;

  // The place directly above is a number only when that account is listed. A
  // participant who hides their activity keeps a rank without appearing, so the
  // gap is left unsaid rather than measured to the nearest visible row — which
  // would quietly be the gap to two or three places up.
  const gapToAbove = (() => {
    if (myRank === null || myRank <= 1) return null;
    const above = entries.find((e) => e.position === myRank - 1);
    if (!above) {
      return { known: false as const, mlpts: null as number | null, text: `Place #${myRank - 1} is not listed here, so the gap to it cannot be measured.` };
    }
    return {
      known: true as const,
      mlpts: Math.max(above.earned - myEarned, 0),
      text: `#${above.position} holds ${fmtNum(above.earned)} MLPTS against your ${fmtNum(myEarned)}.`,
    };
  })();

  // Movement comes from the recorded hours, oldest first. Two page loads cannot
  // show a trend; a series written every hour can, and it is the board's own
  // numbering rather than a second ranking that could disagree with the rows.
  const movement = (() => {
    const series = leaders?.series || [];
    const positions = series.map((p) => p.my_position).filter((p): p is number => typeof p === 'number');
    if (positions.length < 2) {
      if (!series.length) {
        return { enough: false as const, text: 'Nothing has been recorded for this board yet, so movement cannot be shown.' };
      }
      return {
        enough: false as const,
        text: `The board has been recorded since ${hourLabel(series[0].hour)}, which gives ${positions.length === 1 ? 'one reading of your place' : 'no readings of your place'}. Movement needs a second hour.`,
      };
    }
    const first = positions[0];
    const last = positions[positions.length - 1];
    const since = hourLabel(series[0].hour);
    return {
      enough: true as const,
      first,
      last,
      delta: first - last,
      best: Math.min(...positions),
      worst: Math.max(...positions),
      since,
      span: positions.length,
    };
  })();

  /** "Dec 2025" from an ISO date; an unparseable value prints as itself. */
  const dayLabel = (iso: string) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
  };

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

          {lifetime && (() => {
            // The money lines use the peg the server priced these totals with,
            // re-quoted into the reader's currency, so the KSh figure under the
            // lifetime Mallpoints is the same number the route computed rather
            // than a second rate the browser happens to have fetched. A route
            // that priced at 0 (no rate configured at all) gets no money line,
            // because "≈ KES 0.00" reads as a worthless economy, not a gap.
            const rateUsable = Number.isFinite(lifetime.price_kes) && lifetime.price_kes > 0;
            const earnedMoney = rateUsable ? toDisplay(lifetime.kes_equivalent, 'KES') : null;
            const heldMoney = rateUsable ? toDisplay(lifetime.mlpts_held_now * lifetime.price_kes, 'KES') : null;
            const notAwarded = Math.max(lifetime.proofs_ever_filed - lifetime.proofs_awarded, 0);
            const rows = Object.entries(lifetime.mlpts_by_source || {})
              .filter(([, v]) => Number(v) !== 0)
              .sort((a, b) => b[1] - a[1]);
            const rowMax = Math.max(...rows.map(([, v]) => v), 1);
            const rowTotal = rows.reduce((t, [, v]) => t + v, 0);
            return (
              <div className="card card-glow bg-gradient-card mt">
                <div className="sec-title">
                  <h2>Mallchain since the first campaign</h2>
                  <span className="tiny">{lifetime.since ? `counted from ${dayLabel(lifetime.since)}` : 'whole history'}</span>
                </div>
                <div className="earn-grid">
                  <div className="card earn-card">
                    <div className="lbl">Tasks ever posted</div>
                    <div className="num">{fmtNum(lifetime.tasks_ever_posted)}</div>
                    <div className="def">
                      Campaigns published on Mallchain since the first one. {fmtNum(lifetime.tasks_active_now)} {lifetime.tasks_active_now === 1 ? 'is' : 'are'} open for proofs right now — the rest ran out of budget, closed, or were never funded.
                    </div>
                    <div className="src">{lifetime.source} · all campaign statuses</div>
                  </div>
                  <div className="card earn-card">
                    <div className="lbl">Proofs filed, and paid</div>
                    <div className="num">{fmtNum(lifetime.proofs_ever_filed)}</div>
                    <div className="def">
                      {fmtNum(lifetime.proofs_awarded)} approved and settled by a panel. {fmtNum(notAwarded)} {notAwarded === 1 ? 'was' : 'were'} refused, or is still with reviewers.
                    </div>
                    <div className="src">task_submissions · every status</div>
                  </div>
                  <div className="card earn-card">
                    <div className="lbl">Mallpoints ever earned</div>
                    <div className="num">{fmtNum(lifetime.mlpts_earned)} <span className="unit" style={{ fontSize: 11 }}>MLPTS</span></div>
                    <div className="def">
                      Every point a campaign, a review, a referral, a purchase or a swap has ever credited to an account on this platform.
                    </div>
                    <div className="def" style={{ marginTop: 6 }}>
                      {earnedMoney === null
                        ? 'No rate, so no money figure is printed.'
                        : <>That is <b>≈ {fmtMoney(earnedMoney, cur)}</b> at {lifetime.price_kes} per point{cur === 'KES' ? '' : ' (converted from KES)'}.</>}
                    </div>
                    <div className="src">liquidity ledger · credits, {lifetime.price_source === 'default' ? 'deployment default rate' : 'live rate'}</div>
                  </div>
                  <div className="card earn-card">
                    <div className="lbl">Still held today</div>
                    <div className="num">{fmtNum(lifetime.mlpts_held_now)} <span className="unit" style={{ fontSize: 11 }}>MLPTS</span></div>
                    <div className="def">
                      What {fmtNum(lifetime.accounts)} account{lifetime.accounts === 1 ? '' : 's'} carry right now. The difference from the total earned has been converted, swapped or spent.
                      {heldMoney !== null && <> Worth <b>≈ {fmtMoney(heldMoney, cur)}</b>.</>}
                    </div>
                    <div className="src">users · mlpts_balance</div>
                  </div>
                  <div className="card earn-card">
                    <div className="lbl">Converted to Mallcoin</div>
                    <div className="num">{fmtNum(lifetime.conversions.count)}</div>
                    <div className="def">
                      {lifetime.conversions.count
                        ? <>Exchanges that moved {fmtNum(lifetime.conversions.mlpts_redeemed_recorded || lifetime.conversions.mlpts_redeemed_estimated)} MLPTS into {fmtNum(lifetime.conversions.mlcns)} MLCNS for {fmtNum(lifetime.conversions.kes)} KES of value.{lifetime.conversions.estimated ? " The points side is derived from today's rate, because those rows did not store it." : ''}</>
                        : 'Nobody has exchanged Mallpoints for Mallcoin yet.'}
                    </div>
                    <div className="src">liquidity ledger · mallpoints_convert</div>
                  </div>
                </div>
                {rows.length > 0 && (
                  <>
                    <div className="sec-title" style={{ marginTop: 14 }}><h2>Where those points came from</h2><span className="tiny">alltime · {fmtNum(rowTotal)} MLPTS</span></div>
                    <div className="src-rows">
                      {rows.map(([key, value]) => (
                        <div key={key} className="src-row">
                          <i className="sw" style={{ background: sourceColor(key) }} aria-hidden />
                          <span className="nm">{sourceLabel(key)}</span>
                          <span className="bar"><b style={{ width: `${(value / rowMax) * 100}%`, background: sourceColor(key) }} /></span>
                          <span className="vl">
                            {fmtNum(value)} MLPTS
                            <small>{rowTotal ? Math.round((value / rowTotal) * 100) : 0}% of everything paid out</small>
                          </span>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            );
          })()}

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
              {myRank !== null ? (
                <>
                  <div className="row">
                    <ScoreRing
                      pct={shareOfLeader ?? 0}
                      size={84}
                      display={shareOfLeader === null ? '—' : `${shareOfLeader}%`}
                      label="Your Mallpoints as a share of the top earner's"
                    />
                    <div>
                      <div style={{ fontSize: 15, fontWeight: 800 }}>{standing.headline}</div>
                      <div className="muted" style={{ fontSize: 12.5 }}>{standing.detail}</div>
                    </div>
                  </div>
                  <div className="earn-grid" style={{ marginTop: 12 }}>
                    <div className="card earn-card">
                      <div className="lbl">Participants behind you</div>
                      <div className="num">{fmtNum(aheadOf ?? 0)}</div>
                      <div className="def">
                        {aheadOf === null
                          ? 'The size of the ranked pool was not returned, so this cannot be counted.'
                          : aheadOf === 0
                            ? 'Nobody ranked is behind you — you hold the top place on this board.'
                            : `Ahead of ${fmtNum(aheadOf)} of the ${fmtNum(pool)} ranked participants, which is ${Math.round((aheadOf / pool) * 100)}% of the pool.`}
                      </div>
                      <div className="src">leaderboard/me · #{myRank} of {fmtNum(pool)}</div>
                    </div>
                    <div className="card earn-card">
                      <div className="lbl">Gap to the place above</div>
                      <div className="num" style={{ fontSize: 15 }}>
                        {myRank === 1
                          ? 'None — you are #1'
                          : gapToAbove?.known
                            ? `${fmtNum(gapToAbove.mlpts ?? 0)} MLPTS`
                            : 'Not measurable'}
                      </div>
                      <div className="def">
                        {myRank === 1
                          ? `Leading the second place by ${fmtNum(Math.max(myEarned - (entries[1]?.earned ?? 0), 0))} MLPTS.`
                          : gapToAbove?.text}
                      </div>
                      <div className="src">leaderboard · the place above vs yours</div>
                    </div>
                    <div className="card earn-card">
                      <div className="lbl">Your place over time</div>
                      <div className="num" style={{ fontSize: 15 }}>
                        {movement.enough
                          ? `${movement.delta > 0 ? '▲' : movement.delta < 0 ? '▼' : '='} ${movement.delta === 0 ? 'no change' : `${Math.abs(movement.delta)} place${Math.abs(movement.delta) === 1 ? '' : 's'}`}`
                          : 'No history yet'}
                      </div>
                      <div className="def">
                        {movement.enough
                          ? `From #${movement.first} at ${movement.since} to #${movement.last} now, over ${movement.span} recorded hours. Your best place in that window was #${movement.best}, your lowest #${movement.worst}.`
                          : movement.text}
                      </div>
                      <div className="src">participation_snapshots · hourly</div>
                    </div>
                  </div>
                </>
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
