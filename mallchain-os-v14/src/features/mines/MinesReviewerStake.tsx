import { useCallback, useEffect, useState } from 'react';
import { useStoreVersion, fmtNum, toast } from '../../components/ui';
import { minesApi, type ReviewerProfile } from '../../services/minesApi';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/** "5h 12m" / "42m" — long enough to act on, short enough to fit a banner. */
function fmtCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 60000));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}

function fmtDate(value?: string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime())
    ? '—'
    : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

/**
 * Review pay is a fraction of a MLPTS — a whole task pool is well under one.
 * `fmtNum` rounds to 2 decimals, which renders 0.245 and 0.163 as "0.25" and
 * "0.16" and hides the 2:1 difference the split exists to create.
 */
function fmtPay(n: number): string {
  return String(Math.round(n * 1000) / 1000);
}

/**
 * Stake MLPTS toward becoming a Proof Reviewer. This deposit is one of two
 * required halves — the other is an approved validator application — and
 * GET /reviewer/profile reports both, because the page used to promise that
 * staking alone made the reader assignable. Separate from x/mlcoin
 * StakingRecords and from real chain validator bonding.
 *
 * The second half of that promise this page used to miss is that a seat is held
 * for a term (19 days) and then given up on its own, with the full bond returned
 * to the balance — backend/src/jobs/reviewerTerm.js. Both the countdown to the
 * drop and the wait before re-bonding come from the server's own timestamps, so
 * the page never reports a deadline the job is not actually enforcing.
 */
export default function MinesReviewerStake() {
  useStoreVersion();

  const [profile, setProfile] = useState<ReviewerProfile | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState<'stake' | 'unstake' | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const result = await minesApi.getReviewerProfile();
    if (result.ok && result.data) {
      setProfile(result.data);
    } else {
      setError(result.error || 'Failed to load reviewer profile');
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const cooldownLeftMs = profile?.eligible_again_at
    ? Math.max(0, new Date(profile.eligible_again_at).getTime() - now)
    : 0;

  // Ticking only while a wait is actually running: the banner has to say when the
  // seat can be re-bought, and a stale "4m left" that never reaches zero is worse
  // than no countdown, because the Stake button stays live at that point.
  useEffect(() => {
    if (!cooldownLeftMs) return undefined;
    const id = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(id);
  }, [cooldownLeftMs]);

  const coolingDown = cooldownLeftMs > 0;
  const termDays = profile?.term_days ?? null;
  const cooldownHours = profile?.restake_cooldown_hours ?? null;
  const daysLeft = profile?.days_left_in_term ?? null;
  const seatExpiryLabel = profile?.stakeStatus !== 'active'
    ? 'no active seat'
    : daysLeft === null || daysLeft === undefined
      ? 'term not yet set'
      : `in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`;

  // Pay is chosen at the same moment the bond is, so the split is shown against
  // the amount being typed rather than the amount already staked. Every figure
  // comes from the server's payout block; the only thing derived here is the
  // ratio, which is linear in the bond, so it cannot disagree with settle().
  const payout = profile?.payout ?? null;
  const plannedBond = Number(amount) > 0 ? Number(amount) : payout?.bond_mlpts ?? 0;
  const pairPool = (payout?.per_reviewer_mlpts ?? 0) * 2;
  const ownShare = payout && plannedBond > 0
    ? (pairPool * plannedBond) / (plannedBond + payout.min_bond_mlpts)
    : 0;
  const peerShare = payout ? pairPool - ownShare : 0;
  const kesPerMlpts = payout && payout.per_reviewer_mlpts > 0
    ? payout.per_reviewer_kes / payout.per_reviewer_mlpts
    : 0;
  const multiplier = payout && payout.min_bond_mlpts > 0 ? plannedBond / payout.min_bond_mlpts : 0;

  const doStake = async () => {
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) return toast('Enter a valid amount', false);
    setBusy('stake');
    const result = await minesApi.stake(n);
    setBusy(null);
    if (result.ok) {
      toast(`Staked ${fmtNum(n)} MLPTS`);
      setAmount('');
      setNow(Date.now());
      load();
    } else {
      toast(result.error || 'Stake failed', false);
    }
  };

  const doUnstake = async (full: boolean) => {
    const n = full ? undefined : Number(amount);
    if (!full && (!Number.isFinite(n as number) || (n as number) <= 0)) return toast('Enter a valid amount', false);
    setBusy('unstake');
    const result = await minesApi.unstake(n);
    setBusy(null);
    if (result.ok) {
      toast('Unstaked — the wait before re-bonding has started');
      setAmount('');
      setNow(Date.now());
      load();
    } else {
      toast(result.error || 'Unstake failed', false);
    }
  };

  return (
    <div>
      <div className="view-head"><h1 className="text-gradient">Stake to Review</h1><span className="sub">Reviewer-specific MLPTS deposit — one half of what assignment requires; the other is an approved validator application{termDays ? `, and a funded seat is held for a ${termDays}-day term` : ''}</span></div>

      {error && (
        <div className="card" style={{ backgroundColor: 'var(--red-dark)', borderColor: 'var(--red)', padding: 16, marginBottom: 16 }}>
          <div style={{ color: 'var(--red)', fontSize: 13 }}>⚠ {error}</div>
        </div>
      )}

      <div className="mc-stats-grid stagger" style={{ marginBottom: 16 }}>
        <div className="card card-hover"><div className="lbl">Current stake</div><div className="num">{loading ? '—' : fmtNum(profile?.stakedAmount ?? 0)} MLPTS</div></div>
        <div className="card card-hover"><div className="lbl">Minimum required</div><div className="num">{loading ? '—' : fmtNum(profile?.minRequiredStake ?? 0)} MLPTS</div></div>
        <div className="card card-hover"><div className="lbl">Status</div><div className="num" style={{ fontSize: 14 }}>{loading ? '—' : profile?.stakeStatus ?? 'unstaked'}</div></div>
        <div className="card card-hover"><div className="lbl">Validator approval</div><div className="num" style={{ fontSize: 14 }}>{loading ? '—' : profile?.validator_allowed === null ? 'not reported' : profile?.validator_allowed ? 'approved' : 'not approved'}</div></div>
        <div className="card card-hover"><div className="lbl">Review earnings</div><div className="num">{loading ? '—' : fmtNum(profile?.total_earnings ?? 0)} MLPTS</div></div>
        <div className="card card-hover"><div className="lbl">Pay per task vote</div><div className="num">{loading ? '—' : payout ? `${fmtPay(payout.per_reviewer_mlpts)} MLPTS` : '—'}</div></div>
        <div className="card card-hover"><div className="lbl">Seat expires</div><div className="num" style={{ fontSize: 14 }}>{loading ? '—' : seatExpiryLabel}</div></div>
      </div>

      {profile?.stakeStatus === 'active' && daysLeft !== null && daysLeft <= 3 && (
        <div className="card mb" style={{ borderColor: 'var(--gold)', backgroundColor: 'var(--bg-2)' }}>
          <div className="tiny" style={{ color: 'var(--txt-2)' }}>
            This seat is given up on {fmtDate(profile?.term_ends_at)}. Your full {fmtNum(profile?.stakedAmount ?? 0)} MLPTS
            stake returns to your balance by itself and everything you earned stays there — nothing to claim.
            {cooldownHours ? ` You can bond for a new term ${cooldownHours} hours after that.` : ''}
          </div>
        </div>
      )}

      {coolingDown && (
        <div className="card mb" style={{ borderColor: 'var(--gold)', backgroundColor: 'var(--bg-2)' }}>
          <div className="tiny" style={{ color: 'var(--txt-2)' }}>
            Your last reviewer seat was given up, so this term belongs to someone else. You can stake again in{' '}
            {fmtCountdown(cooldownLeftMs)} ({fmtDate(profile?.eligible_again_at)}). Your previous stake was returned to
            your balance in full when the seat ended, and any review you already voted in still pays you when it settles.
          </div>
        </div>
      )}

      {profile && profile.review_eligible === false && (
        <div className="card mb" style={{ borderColor: 'var(--gold)', backgroundColor: 'var(--bg-2)' }}>
          <div className="tiny" style={{ color: 'var(--txt-2)' }}>
            {profile.stakeStatus !== 'active' && profile.validator_allowed === false
              ? 'Neither half is in place: no approved validator application and no active stake. Assignments need both.'
              : profile.stakeStatus !== 'active'
                ? `Your application is approved, but this bond is ${profile.stakeStatus} — top up to at least ${fmtNum(profile.minRequiredStake)} MLPTS below to complete the pair.`
                : 'The stake half is met, but no admin has approved a validator application for this account, so submissions will not be assigned to you. Apply on the Validators page.'}
          </div>
        </div>
      )}

      {profile && profile.review_eligible === null && profile.stakeStatus === 'active' && (
        <div className="card mb" style={{ borderColor: 'var(--border)', backgroundColor: 'var(--bg-2)' }}>
          <div className="tiny" style={{ color: 'var(--txt-2)' }}>
            Your stake is active. The approval list could not be read just now, so whether you are assignable is unknown — this page is not claiming you are not approved.
          </div>
        </div>
      )}

      {profile && profile.stakeStatus === 'suspended' && (
        <div className="card mb" style={{ borderColor: 'var(--red)', backgroundColor: 'var(--red-dark)' }}>
          <div style={{ color: 'var(--red-2)', fontSize: 12.5 }}>
            Your reviewer stake is suspended after missed votes. Staking again restores eligibility, but the reputation penalty stays until you review consistently.
          </div>
        </div>
      )}

      {/* The bond is chosen below, so the split is explained above it — with the
          server's own rate rather than a figure typed into this file, because the
          per-vote amount moves with MINES_REVIEWER_VOTE_REWARD_KES and the price
          oracle. */}
      {payout && (
        <div className="card mb" style={{ maxWidth: 480 }}>
          <div className="sec-title"><h2>What a seat pays</h2></div>
          <div className="tiny" style={{ color: 'var(--txt-2)' }}>
            {payout.reviewers_per_task
              ? `Up to ${payout.reviewers_per_task} reviewers are assigned to each submission. `
              : ''}
            Everyone whose vote lands on the winning side of that round is paid from one pool for the task, and each matching reviewer counts about KSh{' '}
            {payout.per_reviewer_kes.toFixed(2)} ({fmtPay(payout.per_reviewer_mlpts)} MLPTS) into it. That pool is divided by bond, not shared out equally.
          </div>
          {plannedBond > 0 ? (
            <div className="tiny mt" style={{ color: 'var(--txt-2)' }}>
              On a task where your {fmtNum(plannedBond)} MLPTS seat is one of two matching reviewers, and the other is bonded at the{' '}
              {fmtNum(payout.min_bond_mlpts)} minimum, you take about {fmtPay(ownShare)} MLPTS (≈ KSh{' '}
              {(ownShare * kesPerMlpts).toFixed(2)}) and they take {fmtPay(peerShare)} —{' '}
              {multiplier >= 1.05
                ? `${fmtPay(multiplier)}× their share`
                : multiplier <= 0.95
                  ? `about ${fmtPay(multiplier)} of their share`
                  : 'the same share they take'}
              . A task where you are the only reviewer on the winning side pays you its whole pool. Not voting, or voting after the round closes, pays nothing and costs reputation.
            </div>
          ) : (
            <div className="tiny mt" style={{ color: 'var(--txt-2)' }}>
              Enter the amount you are thinking of bonding and this works out what it would take from a task you share with a minimum-bond reviewer.
            </div>
          )}
        </div>
      )}

      <div className="card card-glow bg-gradient-card" style={{ maxWidth: 480 }}>
        <div className="sec-title"><h2>Manage stake</h2></div>
        <div className="field">
          <label>Amount (MLPTS)</label>
          <input className="input" type="number" min={0} value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="e.g. 50" />
          <div className="hint">
            {profile?.minRequiredStake
              ? `At least ${fmtNum(profile.minRequiredStake)} MLPTS total is the stake half of the rule; an approved validator application is the other. It is held by the review system, not sent anywhere${termDays ? `, and comes back to you in full when the ${termDays}-day term ends` : ''}.`
              : 'Loading the minimum stake…'}
          </div>
          {profile && profile.stakedAmount < (profile.minRequiredStake ?? 0) && (
            <button type="button" className="btn btn-ghost btn-sm mt" disabled={busy !== null}
              onClick={() => setAmount(String(Math.max(0, (profile.minRequiredStake ?? 0) - profile.stakedAmount)))}>
              Top up to the minimum
            </button>
          )}
        </div>
        <div className="modal-actions">
          <button className="btn btn-primary" disabled={busy !== null || coolingDown} onClick={doStake}>{busy === 'stake' && <span className="spin" />} {coolingDown ? `Stake again in ${fmtCountdown(cooldownLeftMs)}` : 'Stake'}</button>
          <button className="btn btn-ghost" disabled={busy !== null || !(profile?.stakedAmount ?? 0)} onClick={() => doUnstake(false)}>{busy === 'unstake' && <span className="spin" />} Unstake amount</button>
          <button className="btn btn-ghost" disabled={busy !== null || !(profile?.stakedAmount ?? 0)} onClick={() => doUnstake(true)}>Unstake all</button>
        </div>
        <div className="tiny mt">Unstaking is blocked while you have an open assigned vote that hasn't been cast yet.</div>
        {cooldownHours ? (
          <div className="tiny mt">
            Stepping down before your term ends returns the stake straight away, but starts the same{' '}
            {cooldownHours}-hour wait as an expiry — the seat goes to another account for that time.
          </div>
        ) : null}
        <div className="tiny mt" style={{ color: 'var(--txt-3)' }}>
          This is the review-system stake, separate from on-chain validator staking — see <a href="#/mines/validator-queue">your reviewer queue</a>.
        </div>
      </div>
    </div>
  );
}
