import { useCallback, useEffect, useState } from 'react';
import { store } from '../../store/store';
import { useStoreSlice } from '../../store/hooks';
import { fmtNum, toast } from '../../components/ui';
import { stakingApi, type StakingSummary, type StakeRecord } from '../../services/stakingApi';
import { governanceApi, type Proposal, type VotingPower } from '../../services/governanceApi';
import { getBlockchainStats } from '../../services/explorerApi';
import { stakeMlcns, unstake, StakingTxError } from '../../services/stakingTx';
import { requestMnemonic } from '../../services/mnemonicAccess';
import { useTxGate } from '../../hooks/useTxGate';
import WalletGateNotice from '../wallet/WalletGateNotice';
import ValidatorStaking from './ValidatorStaking';
import { Lock, Unlock, TrendingUp, Coins, History, Zap, AlertTriangle, Scale, Vote, Shield, ChevronRight } from 'lucide-react';

/** x/staking's bond denom is a 6-decimal coin, same as MLCNS. */
const STAKE_DECIMALS = 6;
const toDisplay = (base: string) => Number(base) / 10 ** STAKE_DECIMALS;

/**
 * Turn a block count into wall-clock using the chain's own measured average.
 * Returns null when the average is unknown — the caller must then say so
 * instead of guessing a block time.
 */
function humanBlocks(blocks: number, avgBlockTime: number | null): string | null {
  if (!avgBlockTime || avgBlockTime <= 0) return null;
  const hours = (blocks * avgBlockTime) / 3600;
  if (hours >= 24) {
    const d = Math.floor(hours / 24);
    const h = Math.round(hours % 24);
    return h > 0 ? `${d}d ${h}h` : `${d}d`;
  }
  if (hours >= 1) return `${Math.round(hours)}h`;
  return `${Math.max(1, Math.round(hours * 60))} min`;
}

/** Time left on a proposal's voting period, from its RFC3339 end time. */
function votingTimeLeft(iso?: string): string | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return 'voting period ended';
  const d = Math.floor(ms / 86_400_000);
  const h = Math.floor((ms % 86_400_000) / 3_600_000);
  if (d > 0) return `${d}d ${h}h left`;
  return `${h}h ${Math.floor((ms % 3_600_000) / 60_000)}m left`;
}

/** Staking — real MsgStake/MsgUnstake plus the governance half it feeds. */
export default function Staking() {
  const address = useStoreSlice(s => s.wallet.address);
  const pinEncryptedMnemonic = useStoreSlice(s => s.wallet.pinEncryptedMnemonic);
  const mallBalance = useStoreSlice(s => s.balances.MALL);

  // Staking is a transaction, so it follows the same identity rule as a send.
  const { gate: txGate, refresh: refreshTxGate } = useTxGate();
  const txGateBlocked = txGate.blocked && txGate.state !== 'checking';

  const [summary, setSummary] = useState<StakingSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [amt, setAmt] = useState('');
  const [busy, setBusy] = useState(false);
  const [unstakingId, setUnstakingId] = useState<string | null>(null);

  // The governance half. These fail soft: a page that cannot read proposals or
  // the chain height must still let the user stake, so they get their own
  // error string instead of folding into `error`, which disables the form.
  const [power, setPower] = useState<VotingPower | null>(null);
  const [proposals, setProposals] = useState<Proposal[] | null>(null);
  /** null = unknown; false = the node never answered the gov query, so an empty
   * list here means "unreachable", not "nobody has proposed anything". */
  const [govReached, setGovReached] = useState<boolean | null>(null);
  const [chain, setChain] = useState<{ height: number; avgBlockTime: number | null } | null>(null);
  const [govError, setGovError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!address) return;
    setLoading(true);
    setError(null);
    const res = await stakingApi.getSummary(address);
    if (res.ok && res.data) setSummary(res.data.summary);
    else setError(res.error || 'Failed to load staking summary');

    const [pv, pl, stats] = await Promise.all([
      governanceApi.getVotingPower(address),
      governanceApi.listProposals(),
      getBlockchainStats().catch(() => null),
    ]);
    if (pv.ok && pv.data) setPower(pv.data);
    if (pl.ok && pl.data) {
      setProposals(pl.data.proposals);
      setGovReached(pl.data.source !== 'unavailable');
    }
    if (stats) setChain({ height: stats.height, avgBlockTime: stats.averageBlockTime });
    setGovError(pv.ok && pl.ok && stats ? null : 'Governance data is unavailable right now.');
    setLoading(false);
  }, [address]);

  useEffect(() => { load(); }, [load]);

  const delegate = async () => {
    const a = parseFloat(amt);
    if (!a || a <= 0 || a > mallBalance) return toast('Invalid amount or insufficient balance', false);
    if (!pinEncryptedMnemonic || !address) return toast('Wallet not connected', false);
    const mnemonic = await requestMnemonic();
    if (!mnemonic) return;
    setBusy(true);
    try {
      const result = await stakeMlcns({ mnemonic, fromAddress: address, amountMlcns: a });
      toast(`Staked ${a} MALL — tx ${result.txHash.slice(0, 10)}…`);
      
      // Send notification through all channels.
      //
      // `asset` is the ledger the local balance moves on: this stake takes the
      // chain coin (the same balance the sufficiency check above reads), not
      // Mallpoints. It previously said MLPTS, which debited the user's Mallpoint
      // balance for a coin they had never spent and put "50 MLPTS" next to a
      // transaction that moved MALL.
      store.applyTx({
        type: 'stake',
        amount: a,
        asset: 'MALL',
        kind: 'debit',
        note: `Staked ${a} MALL`,
        notifTitle: `Staked ${a} MALL`,
        notifKind: 'transaction',
        notifCategory: 'governance',
        activityText: `Staked ${a} MALL (tx ${result.txHash.slice(0, 10)}…)`,
        status: 'confirmed',
      });
      
      setAmt('');
      load();
    } catch (e) {
      toast(e instanceof StakingTxError || e instanceof Error ? e.message : 'Stake failed', false);
    } finally { setBusy(false); }
  };

  const doUnstake = async (stakeId: string) => {
    if (!pinEncryptedMnemonic || !address) return toast('Wallet not connected', false);
    const mnemonic = await requestMnemonic();
    if (!mnemonic) return;
    setUnstakingId(stakeId);
    try {
      const result = await unstake({ mnemonic, fromAddress: address, stakeId });
      toast(`Unstaked — principal + rewards paid out (tx ${result.txHash.slice(0, 10)}…)`);
      // Raise it in the user's notification feed.
      store.pushNotification(
        'Unstaked Successfully',
        'Your principal and rewards have been paid out',
        'transaction',
        'transactions'
      );
      
      load();
    } catch (e) {
      toast(e instanceof StakingTxError || e instanceof Error ? e.message : 'Unstake failed', false);
    } finally { setUnstakingId(null); }
  };

  if (!address) {
    return (
      <div>
        <div className="view-head"><h1 className="text-gradient">Staking</h1></div>
        <div className="card card-glow bg-gradient-card">
          <div className="empty-state">
            <div className="es-ico"><Lock size={28} /></div>
            <div className="es-t">No wallet connected</div>
            <div className="es-m">Connect a wallet to stake MALL and earn rewards.</div>
          </div>
        </div>
      </div>
    );
  }

  const totalStaked = summary?.totalStaked ?? 0;
  const totalRewards = summary?.totalRewardsClaimed ?? 0;
  const activeStakes: StakeRecord[] = error ? [] : (summary?.active ?? []);
  const historyStakes: StakeRecord[] = error ? [] : (summary?.history ?? []);
  const activeCount = activeStakes.length;

  const avg = chain?.avgBlockTime ?? null;
  // MsgStake writes UnlockHeight = block height + StakingLockBlocks and the
  // keeper refuses an early unstake, so the lock length is read back off each
  // record rather than hardcoded — the parameter can change without lying here.
  const longestLock = activeStakes.reduce((m, s) => Math.max(m, s.unlockHeight - s.stakeDate), 0);
  const nextUnlockIn = chain && activeCount
    ? Math.min(...activeStakes.map(s => Math.max(0, s.unlockHeight - chain.height)))
    : null;
  const delegated = power ? toDisplay(power.totalStaked) : null;
  // The bond denom is a chain parameter, not a constant: reading it from the
  // voting-power reply keeps this label correct if the chain ever re-bonds.
  const bondUnit = (power?.denom ?? 'stake').toUpperCase();
  const openProposals = (proposals ?? []).filter(p => p.status === 'active' || p.status === 'deposit');

  return (
    <div>
      <div className="view-head">
        <h1 className="text-gradient">Staking</h1>
        <span className="sub">Stake MALL on-chain — each stake locks for a fixed block window, and governance voting power comes from delegated stake</span>
      </div>

      {error && (
        <div className="wallet-error-card" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <AlertTriangle size={16} style={{ color: 'var(--red)', flexShrink: 0 }} />
          <span style={{ color: 'var(--red)', fontSize: 13, flex: 1 }}>{error}</span>
          <button onClick={load} className="sec-link-btn" style={{ color: 'var(--red)' }}>Retry</button>
        </div>
      )}

      {/* Hero panel */}
      <div className="wallet-hero" style={{ opacity: error ? 0.7 : 1 }}>
        <div className="wallet-hero-left">
          <div className="wallet-hero-label">Total value staked</div>
          <div className="wallet-hero-balance">
            <div className="wallet-hero-num">
              {loading ? '—' : fmtNum(totalStaked)}
            </div>
            <div style={{ fontSize: 14, color: 'var(--txt-3)', marginTop: 2 }}>MALL locked</div>
          </div>
          <div className="wallet-hero-meta">
            <span className="chip"><Zap size={12} style={{ marginRight: 4 }} />{activeCount} active stake{activeCount !== 1 ? 's' : ''}</span>
            <span className="chip"><TrendingUp size={12} style={{ marginRight: 4 }} />{fmtNum(totalRewards)} rewards claimed</span>
          </div>
        </div>
        <div className="wallet-hero-right" style={{ justifyContent: 'center' }}>
          <div style={{ textAlign: 'center', padding: '12px 0' }}>
            <Lock size={36} style={{ color: 'rgb(var(--section-accent-rgb))', marginBottom: 8 }} />
            <div style={{ fontSize: 12, color: 'var(--txt-3)' }}>On-chain locking</div>
            <div style={{ fontSize: 11, color: 'var(--txt-3)', marginTop: 2 }}>
              {longestLock > 0
                ? `${longestLock.toLocaleString()} blocks per stake${avg ? ` · ~${humanBlocks(longestLock, avg)}` : ''}`
                : 'Each stake unlocks at its own block height'}
            </div>
            {nextUnlockIn !== null && (
              <div className="chip" style={{ marginTop: 8 }}>
                {nextUnlockIn === 0
                  ? 'next stake is ready to unstake'
                  : `next unlock in ${humanBlocks(nextUnlockIn, avg) ?? `block ${chain?.height.toLocaleString()}`}`}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Stat cards */}
      <div className="stat-grid stagger" style={{ opacity: error ? 0.65 : 1 }}>
        <div className="card card-glow bg-gradient-card" style={{ display: 'flex', alignItems: 'center', gap: 14, padding: 16 }}>
          <div style={{ width: 40, height: 40, borderRadius: 12, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(var(--section-accent-rgb),0.12)', color: 'rgb(var(--section-accent-rgb))' }}>
            <Coins size={20} />
          </div>
          <div>
            <div className="card-label">Actively staked</div>
            <div className="card-value">{loading ? '—' : error ? 'N/A' : <>{fmtNum(totalStaked)} <span className="unit">MALL</span></>}</div>
          </div>
        </div>
        <div className="card card-glow bg-gradient-card" style={{ display: 'flex', alignItems: 'center', gap: 14, padding: 16 }}>
          <div style={{ width: 40, height: 40, borderRadius: 12, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(34,197,94,0.12)', color: 'var(--green-2)' }}>
            <TrendingUp size={20} />
          </div>
          <div>
            <div className="card-label">Rewards claimed</div>
            <div className="card-value up">{loading ? '—' : error ? 'N/A' : <>{fmtNum(totalRewards)} <span className="unit">MALL</span></>}</div>
          </div>
        </div>
        <div className="card card-glow bg-gradient-card" style={{ display: 'flex', alignItems: 'center', gap: 14, padding: 16 }}>
          <div style={{ width: 40, height: 40, borderRadius: 12, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(107,63,138,0.12)', color: 'var(--purple)' }}>
            <Shield size={20} />
          </div>
          <div>
            <div className="card-label">Governance voting power</div>
            <div className="card-value">{govError && power === null ? 'N/A' : delegated === null ? '—' : <>{fmtNum(delegated)} <span className="unit">{bondUnit}</span></>}</div>
          </div>
        </div>
      </div>

      {/* Stake form + Active stakes */}
      <div className="grid-2">
        <div className="card card-glow bg-gradient-card">
          <div className="sec-title"><h2>Stake MALL</h2></div>
          <div className="field">
            <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
              Amount (MALL)
              <span className="tiny muted" style={{ fontWeight: 400 }}>Balance: {fmtNum(mallBalance)}</span>
            </label>
            <div className="row">
              <input className="input" type="number" placeholder="0.00" value={amt} onChange={(e) => setAmt(e.target.value)} style={{ flex: 1 }} />
              <button className="btn btn-ghost btn-sm" onClick={() => setAmt(String(mallBalance))}>Max</button>
            </div>
          </div>
          <WalletGateNotice gate={txGate} onRetry={refreshTxGate} />
          <button className="btn btn-primary btn-block" onClick={delegate} disabled={busy || !!error || txGateBlocked}>
            {busy && <span className="spin" />} {error ? 'Service unavailable' : 'Stake'}
          </button>
          <div className="tiny mt" style={{ color: 'var(--txt-3)', lineHeight: 1.55 }}>
            The chain records an unlock height for every stake and rejects an unstake before
            it — the gate is in the keeper, not on this page. Once it is reached, unstaking
            pays principal + accrued rewards together, with no separate claim step. Staking
            here earns MALL rewards; it does not buy a governance vote.
          </div>
        </div>

        <div className="card card-glow bg-gradient-card" style={{ opacity: error ? 0.65 : 1 }}>
          <div className="sec-title">
            <h2>Active stakes</h2>
            {error && <span className="sub" style={{ color: 'var(--gold-2)' }}>⚠ unavailable</span>}
          </div>
          {!loading && error && (
            <div className="empty-state" style={{ padding: '24px 16px' }}>
              <div className="es-ico"><AlertTriangle size={28} /></div>
              <div className="es-t">Active stakes unavailable</div>
              <div className="es-m">Retry above to reload.</div>
            </div>
          )}
          {!loading && !error && activeCount === 0 && (
            <div className="wallet-empty-inline">
              <Unlock size={20} style={{ marginBottom: 6, opacity: 0.5 }} /><br />
              No active stakes yet.
            </div>
          )}
          {activeStakes.map((s) => {
            const remaining = chain ? Math.max(0, s.unlockHeight - chain.height) : null;
            const ready = remaining === 0;
            const span = Math.max(1, s.unlockHeight - s.stakeDate);
            const pct = chain ? Math.min(100, Math.max(0, ((chain.height - s.stakeDate) / span) * 100)) : null;
            return (
              <div key={s.stakeId} className="list-row stake-row" style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                <div style={{
                  width: 8, height: 8, marginTop: 5, borderRadius: '50%', flexShrink: 0,
                  background: ready ? 'var(--green-2)' : 'rgb(var(--section-accent-rgb))',
                  boxShadow: ready ? 'none' : '0 0 6px rgba(var(--section-accent-rgb),0.5)',
                }} />
                <div className="grow">
                  <div className="t">{fmtNum(s.stakedAmount)} MALL</div>
                  <div className="m">
                    staked at block #{s.stakeDate.toLocaleString()}
                    {s.rewardsEarned > 0 && <> · {fmtNum(s.rewardsEarned)} accrued</>}
                  </div>
                  <div className="stake-lock">
                    <div className="lbl">
                      {remaining === null
                        ? 'chain height unavailable — the lock still applies on-chain'
                        : ready
                          ? <>ready to unstake at block <b>#{s.unlockHeight.toLocaleString()}</b></>
                          : <>locked for <b>~{humanBlocks(remaining, avg) ?? `${remaining.toLocaleString()} blocks`}</b>{' '}· unlocks at <b>#{s.unlockHeight.toLocaleString()}</b></>}
                    </div>
                    {pct !== null && (
                      <div className="bar">
                        <i style={{ width: `${pct}%`, background: ready ? 'var(--green-2)' : undefined }} />
                      </div>
                    )}
                  </div>
                </div>
                <button
                  className="btn btn-ghost btn-sm"
                  disabled={unstakingId === s.stakeId || (remaining !== null && !ready) || txGateBlocked}
                  title={remaining && remaining > 0 ? `Locked until block ${s.unlockHeight.toLocaleString()}` : undefined}
                  onClick={() => doUnstake(s.stakeId)}
                >
                  {unstakingId === s.stakeId && <span className="spin" />} {ready || remaining === null ? 'Unstake' : 'Locked'}
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {/* Real x/staking validator delegation: delegate, undelegate, redelegate. */}
      <ValidatorStaking onChanged={load} />

      {/* Staking and governance are two halves of one coin, so the page that
          takes the stake has to say what weight it actually buys. */}
      <div className="grid-2 mt">
        <div className="card card-glow bg-gradient-card">
          <div className="sec-title">
            <h2>
              <Shield size={16} style={{ marginRight: 8, verticalAlign: -2, color: 'var(--purple)' }} />Voting power
            </h2>
            {govError && <span className="sub" style={{ color: 'var(--gold-2)' }}>⚠ unavailable</span>}
          </div>
          <div className="card-value">
            {delegated === null ? (govError ? 'N/A' : '—') : <>{fmtNum(delegated)} <span className="unit">STAKE</span></>}
          </div>
          <div className="tiny" style={{ color: 'var(--txt-3)', lineHeight: 1.6, marginTop: 6 }}>
            Governance tallies are weighted by STAKE delegated to validators — a separate
            on-chain position from the MALL reward pool staked above. Staking MALL earns
            rewards; it does not carry a vote.
          </div>
          {delegated === 0 && (
            <div className="chip" style={{ marginTop: 10, background: 'rgba(145,32,24,0.10)', color: 'var(--red-2)' }}>
              No delegated stake — votes are recorded but count for nothing
            </div>
          )}
          {power && power.delegations.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
              {power.delegations.map(d => (
                <span key={d.validatorAddress} className="chip">
                  {d.validatorAddress.replace(/^mallvaloper1/, '').slice(0, 10)}… · {fmtNum(toDisplay(d.amount))}
                </span>
              ))}
            </div>
          )}
          <div className="row" style={{ gap: 8, marginTop: 14 }}>
            <a className="btn btn-ghost btn-sm" href="#/validators">Choose a validator</a>
            <a className="btn btn-primary btn-sm" href="#/governance">Delegate and vote</a>
          </div>
        </div>

        <div className="card card-glow bg-gradient-card">
          <div className="sec-title">
            <h2>
              <Scale size={16} style={{ marginRight: 8, verticalAlign: -2, color: 'var(--purple)' }} />Proposals
            </h2>
            <span className="sub">{openProposals.length} open · {(proposals ?? []).length} on chain</span>
          </div>
          {govError ? (
            <div className="wallet-empty-inline">
              {govError} <button onClick={load} className="sec-link-btn">Retry</button>
            </div>
          ) : proposals === null ? (
            <div className="wallet-empty-inline">{loading ? 'Loading proposals…' : 'No proposal data yet.'}</div>
          ) : proposals.length === 0 && govReached === false ? (
            <div className="empty-state" style={{ padding: '22px 16px' }}>
              <div className="es-ico"><AlertTriangle size={26} /></div>
              <div className="es-t">Proposal data unavailable</div>
              <div className="es-m">The node did not answer the governance query, so this page cannot say whether proposals exist.</div>
              <button onClick={load} className="btn btn-ghost btn-sm" style={{ marginTop: 10 }}>Retry</button>
            </div>
          ) : proposals.length === 0 ? (
            <div className="empty-state" style={{ padding: '22px 16px' }}>
              <div className="es-ico"><Vote size={26} /></div>
              <div className="es-t">No proposals on chain right now</div>
              <div className="es-m">Any wallet can submit one from Governance — it enters the deposit period first, then opens for voting.</div>
              <a className="btn btn-ghost btn-sm" href="#/governance" style={{ marginTop: 10 }}>Go to Governance</a>
            </div>
          ) : proposals.slice(0, 4).map((p) => {
            const left = votingTimeLeft(p.votingEndTime);
            return (
              <a key={p.id} href="#/governance" className="list-row" style={{ display: 'flex', alignItems: 'flex-start', gap: 10, textDecoration: 'none', color: 'inherit' }}>
                <span className="chip" style={{ background: 'rgba(107,63,138,0.12)', color: 'var(--purple)', fontWeight: 700, flexShrink: 0 }}>#{p.id}</span>
                <div className="grow">
                  <div className="t">{p.title}</div>
                  <div className="m">
                    {p.status === 'active' ? 'voting open' : p.status === 'deposit' ? 'awaiting deposit' : p.status}
                    {left ? ` · ${left}` : ''}
                  </div>
                  <div className="bar" style={{ marginTop: 7 }}>
                    <i style={{ width: `${p.tally.yesPct}%`, background: 'linear-gradient(90deg, var(--purple), var(--green-2))' }} />
                  </div>
                </div>
                <span className="tiny" style={{ color: 'var(--txt-3)', flexShrink: 0 }}>Yes {p.tally.yesPct.toFixed(0)}%</span>
                <ChevronRight size={14} style={{ color: 'var(--txt-3)', marginTop: 3, flexShrink: 0 }} />
              </a>
            );
          })}
        </div>
      </div>

      {/* History */}
      <div className="card card-glow bg-gradient-card mt" style={{ opacity: error ? 0.65 : 1 }}>
        <div className="sec-title">
          <h2><History size={16} style={{ marginRight: 8, verticalAlign: -2 }} />History</h2>
          {error && <span className="sub" style={{ color: 'var(--gold-2)' }}>⚠ unavailable</span>}
        </div>
        {!loading && error && (
          <div className="empty-state" style={{ padding: '24px 16px' }}>
            <div className="es-ico"><AlertTriangle size={28} /></div>
            <div className="es-t">Staking history unavailable</div>
            <div className="es-m">Retry above to reload.</div>
          </div>
        )}
        {!loading && !error && historyStakes.length === 0 && (
          <div className="wallet-empty-inline">No completed stakes yet.</div>
        )}
        {historyStakes.map((s) => (
          <div key={s.stakeId} className="list-row">
            <div className="grow">
              <div className="t">{fmtNum(s.stakedAmount)} MALL</div>
              <div className="m">staked at block #{s.stakeDate.toLocaleString()}</div>
            </div>
            <span className="green" style={{ fontWeight: 700, fontSize: 13 }}>+{fmtNum(s.rewardsEarned)} MALL</span>
          </div>
        ))}
      </div>
    </div>
  );
}
