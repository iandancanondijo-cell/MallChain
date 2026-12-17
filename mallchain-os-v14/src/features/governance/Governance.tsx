import { useCallback, useEffect, useState } from 'react';
import { store } from '../../store/store';
import { useStoreVersion, StatusChip, Modal, toast } from '../../components/ui';
import { governanceApi, type Proposal, type GovRules } from '../../services/governanceApi';
import { castVote, castWeightedVote, submitProposal, GovernanceTxError, type VoteOption, type GovModule } from '../../services/governanceTx';
import { delegate, DelegateTxError } from '../../services/stakingDelegateTx';
import { validatorsApi, isBondedValidator as isBonded, type ChainValidator } from '../../services/validatorsApi';
import { requestMnemonic } from '../../services/mnemonicAccess';
import ReviewerCapacity from './ReviewerCapacity';
import { Scale, Vote, FileText, Shield, AlertTriangle, Users, ChevronRight, Gavel } from 'lucide-react';

const VOTE_OPTIONS: { label: string; value: VoteOption; color: string }[] = [
  { label: 'Yes', value: 'VOTE_OPTION_YES', color: 'var(--green-2)' },
  { label: 'No', value: 'VOTE_OPTION_NO', color: 'var(--red-2)' },
  { label: 'Abstain', value: 'VOTE_OPTION_ABSTAIN', color: 'var(--txt-3)' },
  { label: 'No with veto', value: 'VOTE_OPTION_NO_WITH_VETO', color: 'var(--red)' },
];

function moduleFromSource(source?: string): GovModule | null {
  if (source === 'custom') return 'custom';
  if (source === 'v1' || source === 'v1beta1') return 'cosmos';
  return null;
}

const DEFAULT_SPLIT: Record<VoteOption, string> = {
  VOTE_OPTION_YES: '50',
  VOTE_OPTION_NO: '50',
  VOTE_OPTION_ABSTAIN: '',
  VOTE_OPTION_NO_WITH_VETO: '',
};

/** Integer percent → 18-decimal fraction string ("50" → "0.500000000000000000"). */
function percentToWeight(pct: number): string {
  const atomics = BigInt(pct) * 10n ** 16n;
  const whole = atomics / 10n ** 18n;
  const frac = (atomics % 10n ** 18n).toString().padStart(18, '0');
  return `${whole}.${frac}`;
}

function parseSplit(
  pcts: Record<VoteOption, string>
): Array<{ option: VoteOption; weight: string }> | null {
  const entries: Array<{ option: VoteOption; pct: number }> = [];
  let total = 0;
  for (const o of VOTE_OPTIONS) {
    const raw = pcts[o.value].trim();
    if (!raw) continue;
    if (!/^\d+$/.test(raw)) return null;
    const pct = Number(raw);
    if (pct < 0 || pct > 100) return null;
    if (pct === 0) continue;
    entries.push({ option: o.value, pct });
    total += pct;
  }
  if (!entries.length || total !== 100) return null;
  return entries.map((e) => ({ option: e.option, weight: percentToWeight(e.pct) }));
}

const STAKE_DECIMALS = 6;
const toBaseUnits = (display: number) => Math.floor(display * 10 ** STAKE_DECIMALS).toString();
const toDisplay = (base: string) => Number(base) / 10 ** STAKE_DECIMALS;

/** "172800s" → "48 hours" — the chain reports durations in seconds, people think in hours. */
function humanDuration(seconds: string | null): string | null {
  const s = Number(String(seconds ?? '').replace(/s$/, ''));
  if (!Number.isFinite(s) || s <= 0) return null;
  if (s % 86400 === 0) { const d = s / 86400; return `${d} day${d === 1 ? '' : 's'}`; }
  if (s % 3600 === 0) { const h = s / 3600; return `${h} hour${h === 1 ? '' : 's'}`; }
  if (s % 60 === 0) { const m = s / 60; return `${m} minutes`; }
  return `${s} seconds`;
}

/** 0.334 → 33.4% (chain decimals are 18-digit strings). */
function pct(fraction: string | null): string | null {
  const n = Number(fraction);
  if (!Number.isFinite(n) || n <= 0) return null;
  return `${(n * 100).toFixed(1)}%`;
}

/** Governance — civic glassmorphism layout with real on-chain proposals + MsgVote. */
export default function Governance() {
  useStoreVersion();
  const st = store.state;
  const address = st.wallet.address;

  const [proposals, setProposals] = useState<Proposal[] | null>(null);
  const [stats, setStats] = useState<{ total: number; active: number } | null>(null);
  const [chainReached, setChainReached] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<Proposal | null>(null);
  const [voting, setVoting] = useState<VoteOption | null>(null);
  const [castingWeighted, setCastingWeighted] = useState(false);
  const [splitMode, setSplitMode] = useState(false);
  const [splitPct, setSplitPct] = useState<Record<VoteOption, string>>(DEFAULT_SPLIT);
  const [sourceModule, setSourceModule] = useState<GovModule | null>(null);

  const [votingPower, setVotingPower] = useState<number | null>(null);
  const [liquidStake, setLiquidStake] = useState<number | null>(null);
  const [validator, setValidator] = useState<ChainValidator | null>(null);
  const [bondedValidators, setBondedValidators] = useState<ChainValidator[]>([]);
  const [rules, setRules] = useState<GovRules | null>(null);

  const [delegateOpen, setDelegateOpen] = useState(false);
  const [delegateAmount, setDelegateAmount] = useState('');
  const [delegating, setDelegating] = useState(false);

  const [newProposalOpen, setNewProposalOpen] = useState(false);
  const [npTitle, setNpTitle] = useState('');
  const [npSummary, setNpSummary] = useState('');
  const [npDeposit, setNpDeposit] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await governanceApi.listProposals();
    if (res.ok && res.data) {
      setProposals(res.data.proposals);
      setStats(res.data.stats);
      // The backend knows whether the node answered with an empty list or could
      // not be reached at all. Without that, an outage read as "no proposals
      // yet" — the one state a user has no reason to question.
      setChainReached(res.data.source !== 'unavailable');
      const source = moduleFromSource(res.data.source);
      if (source) setSourceModule(source);
    } else {
      setError(res.error || 'Failed to load proposals');
      setChainReached(false);
    }
    setLoading(false);
  }, []);

  const loadPowerAndParams = useCallback(async () => {
    if (address) {
      const p = await governanceApi.getVotingPower(address);
      if (p.ok && p.data) {
        setVotingPower(toDisplay(p.data.totalStaked));
        // null stays null: "the node would not say" must not render as a zero
        // balance, which would both disable delegating and accuse the user of
        // having nothing.
        setLiquidStake(p.data.liquidStake == null ? null : toDisplay(p.data.liquidStake));
      }
    }
    const rr = await governanceApi.getRules();
    if (rr.ok && rr.data?.rules?.available) {
      setRules(rr.data.rules);
      const min = rr.data.rules.minDeposit;
      if (min) setNpDeposit(String(toDisplay(min)));
    }
    const vres = await validatorsApi.list();
    // Delegate to a validator that is actually bonded: an unbonding or jailed
    // operator rejects (or silently fails to attract) a new delegation.
    const bonded = ((vres.ok ? vres.data?.validators : []) ?? []).filter((v) => isBonded(v.status));
    setBondedValidators(bonded);
    setValidator((cur) =>
      bonded.find((v) => v.operatorAddress === cur?.operatorAddress) ?? bonded[0] ?? null
    );
  }, [address]);

  useEffect(() => { load(); loadPowerAndParams(); }, [load, loadPowerAndParams]);

  const openProposal = async (p: Proposal) => {
    setSel(p);
    setSplitMode(false);
    setSplitPct(DEFAULT_SPLIT);
    if (!address) return;
    const res = await governanceApi.getUserVote(p.id, address);
    if (res.ok && res.data) {
      setSel((cur) => (cur && cur.id === p.id ? { ...cur, userVote: res.data!.userVote } : cur));
    }
  };

  const vote = async (option: VoteOption) => {
    if (!sel) return;
    if (!st.wallet.pinEncryptedMnemonic || !address) return toast('Wallet not connected', false);
    const mnemonic = await requestMnemonic();
    if (!mnemonic) return;
    setVoting(option);
    try {
      const result = await castVote({
        mnemonic, fromAddress: address, proposalId: sel.id, option, module: moduleFor(sel),
      });
      toast(`Vote cast — tx ${result.txHash.slice(0, 10)}…`);
      setSel((cur) => (cur ? { ...cur, userVote: { voted: true, option } } : cur));
      
      // Raise it in the user's notification feed.
      store.pushNotification(
        `Vote Cast: ${option}`,
        `You voted ${option} on proposal #${sel.id}`,
        'transaction',
        'governance'
      );
      
      load();
    } catch (e) {
      toast(e instanceof GovernanceTxError || e instanceof Error ? e.message : 'Vote failed', false);
    } finally { setVoting(null); }
  };

  const voteWeighted = async () => {
    if (!sel) return;
    if (!st.wallet.pinEncryptedMnemonic || !address) return toast('Wallet not connected', false);
    const options = parseSplit(splitPct);
    if (!options) return toast('Split percentages must be whole numbers adding up to 100%', false);
    const mnemonic = await requestMnemonic();
    if (!mnemonic) return;
    setCastingWeighted(true);
    try {
      const result = await castWeightedVote({
        mnemonic, fromAddress: address, proposalId: sel.id, options, module: moduleFor(sel),
      });
      toast(`Weighted vote cast — tx ${result.txHash.slice(0, 10)}…`);
      setSel((cur) => (cur ? {
        ...cur,
        userVote: { voted: true, option: options[0].option, weightedOptions: options },
      } : cur));
      store.pushNotification(
        'Weighted Vote Cast',
        `You cast a split vote on proposal #${sel.id}`,
        'transaction',
        'governance'
      );
      setSplitMode(false);
      load();
    } catch (e) {
      toast(e instanceof GovernanceTxError || e instanceof Error ? e.message : 'Vote failed', false);
    } finally { setCastingWeighted(false); }
  };

  const doDelegate = async () => {
    if (!st.wallet.pinEncryptedMnemonic || !address) return toast('Wallet not connected', false);
    if (!validator) return toast('No bonded validator to delegate to', false);
    const amt = Number(delegateAmount);
    if (!amt || amt <= 0) return toast('Enter a valid amount', false);
    // Checked here so the wallet pays gas only for a delegation the chain can
    // accept — an over-balance MsgDelegate fails after the fee is spent.
    if (liquidStake !== null && amt > liquidStake) {
      return toast(`That is more than your ${liquidStake.toLocaleString()} ${bondDenomLabel} balance`, false);
    }
    const mnemonic = await requestMnemonic();
    if (!mnemonic) return;
    setDelegating(true);
    try {
      const result = await delegate({
        mnemonic, fromAddress: address,
        validatorAddress: validator.operatorAddress,
        amount: toBaseUnits(amt), denom: rules?.denom ?? 'stake',
      });
      toast(`Delegated — tx ${result.txHash.slice(0, 10)}…`);
      setDelegateOpen(false);
      setDelegateAmount('');
      loadPowerAndParams();
    } catch (e) {
      toast(e instanceof DelegateTxError || e instanceof Error ? e.message : 'Delegation failed', false);
    } finally { setDelegating(false); }
  };

  const doSubmitProposal = async () => {
    if (!st.wallet.pinEncryptedMnemonic || !address) return toast('Wallet not connected', false);
    if (!npTitle.trim() || !npSummary.trim()) return toast('Title and summary are required', false);
    const amt = Number(npDeposit);
    if (!amt || amt <= 0) return toast('Enter a valid deposit amount', false);
    if (liquidStake !== null && amt > liquidStake) {
      return toast(`That is more than your ${liquidStake.toLocaleString()} ${bondDenomLabel} balance`, false);
    }
    const mnemonic = await requestMnemonic();
    if (!mnemonic) return;
    setSubmitting(true);
    try {
      const result = await submitProposal({
        mnemonic, fromAddress: address,
        title: npTitle.trim(), summary: npSummary.trim(),
        initialDepositAmount: toBaseUnits(amt), denom: rules?.denom ?? 'stake',
        module: activeModule,
      });
      toast(`Proposal submitted — tx ${result.txHash.slice(0, 10)}…`);
      
      // Raise it in the user's notification feed.
      store.pushNotification(
        'Proposal Submitted',
        `"${npTitle.trim()}" submitted with ${amt} ${bondDenomLabel} deposit`,
        'transaction',
        'governance'
      );
      
      setNewProposalOpen(false);
      setNpTitle(''); setNpSummary('');
      load();
    } catch (e) {
      toast(e instanceof GovernanceTxError || e instanceof Error ? e.message : 'Proposal submission failed', false);
    } finally { setSubmitting(false); }
  };

  const rulesModule: GovModule | null =
    rules?.module === 'custom' || rules?.module === 'cosmos' ? rules.module : null;
  const activeModule: GovModule = rulesModule ?? sourceModule ?? 'custom';
  const moduleFor = (p: Proposal): GovModule =>
    p.module === 'custom' || p.module === 'cosmos' ? p.module : activeModule;
  const splitOptions = parseSplit(splitPct);
  const splitTotal = VOTE_OPTIONS.reduce((sum, o) => {
    const raw = splitPct[o.value].trim();
    return sum + (/^\d+$/.test(raw) ? Number(raw) : 0);
  }, 0);

  const bondDenomLabel = (rules?.denom ?? 'stake').toUpperCase();
  const minDepositDisplay = rules?.minDeposit ? toDisplay(rules.minDeposit) : null;
  const quorumDisplay = pct(rules?.quorum ?? null);
  const quorumStakeDisplay = rules?.quorumStake ? toDisplay(rules.quorumStake) : null;

  return (
    <div>
      <div className="view-head">
        <h1 className="text-gradient">Governance</h1>
        <span className="sub">On-chain proposals — shape the protocol's future</span>
        {address && (
          <button className="btn btn-ghost" style={{ marginLeft: 'auto' }} onClick={() => setNewProposalOpen(true)}>
            <FileText size={14} /> + New proposal
          </button>
        )}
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
          <div className="wallet-hero-label">Active governance</div>
          <div className="wallet-hero-balance">
            <div className="wallet-hero-num">
              {loading ? '—' : error ? 'N/A' : (stats?.active ?? 0)}
            </div>
            <div style={{ fontSize: 14, color: 'var(--txt-3)', marginTop: 2 }}>open proposal{stats?.active !== 1 ? 's' : ''}</div>
          </div>
          <div className="wallet-hero-meta">
            <span className="chip"><Vote size={12} style={{ marginRight: 4 }} />{stats?.total ?? 0} total proposals</span>
            <span className="chip"><Shield size={12} style={{ marginRight: 4 }} />{votingPower === null ? '—' : `${votingPower.toLocaleString()} ${bondDenomLabel}`}</span>
          </div>
        </div>
        <div className="wallet-hero-right" style={{ justifyContent: 'center' }}>
          <div style={{ textAlign: 'center', padding: '12px 0' }}>
            <Scale size={36} style={{ color: 'rgb(var(--section-accent-rgb))', marginBottom: 8 }} />
            <div style={{ fontSize: 12, color: 'var(--txt-3)' }}>On-chain governance</div>
            <div style={{ fontSize: 11, color: 'var(--txt-3)', marginTop: 2 }}>
              {activeModule === 'custom' ? 'x/governance' : 'cosmos.gov.v1'}
            </div>
          </div>
        </div>
      </div>

      {/* Stat cards */}
      <div className="stat-grid stagger" style={{ opacity: error ? 0.65 : 1 }}>
        <div className="card card-glow bg-gradient-card" style={{ display: 'flex', alignItems: 'center', gap: 14, padding: 16 }}>
          <div style={{ width: 40, height: 40, borderRadius: 12, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(var(--section-accent-rgb),0.12)', color: 'rgb(var(--section-accent-rgb))' }}>
            <Vote size={20} />
          </div>
          <div>
            <div className="card-label">Open proposals</div>
            <div className="card-value">{loading ? '—' : error ? 'N/A' : stats?.active ?? 0}</div>
            <div className="card-sub">{!error ? 'active now' : 'service unavailable'}</div>
          </div>
        </div>
        <div className="card card-glow bg-gradient-card" style={{ display: 'flex', alignItems: 'center', gap: 14, padding: 16 }}>
          <div style={{ width: 40, height: 40, borderRadius: 12, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(var(--section-accent-rgb),0.08)', color: 'rgb(var(--section-accent-rgb))' }}>
            <FileText size={20} />
          </div>
          <div>
            <div className="card-label">Total proposals</div>
            <div className="card-value">{loading ? '—' : error ? 'N/A' : stats?.total ?? 0}</div>
          </div>
        </div>
        <div className="card card-glow bg-gradient-card" style={{ display: 'flex', alignItems: 'center', gap: 14, padding: 16 }}>
          <div style={{ width: 40, height: 40, borderRadius: 12, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(var(--section-accent-rgb),0.08)', color: 'rgb(var(--section-accent-rgb))' }}>
            <Shield size={20} />
          </div>
          <div>
            <div className="card-label">Your voting power</div>
            <div className="card-value">{votingPower === null ? '—' : `${votingPower.toLocaleString()} ${bondDenomLabel}`}</div>
            <div className="card-sub">
              {votingPower === 0 ? (
                <span style={{ color: 'var(--red)' }}>No delegated stake — vote won't count</span>
              ) : (
                <>
                  Bonded ·{' '}
                  <button className="link-btn" style={{ background: 'none', border: 'none', padding: 0, color: 'var(--accent)', cursor: 'pointer', font: 'inherit' }} onClick={() => setDelegateOpen(true)}>
                    Delegate more
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {address && (votingPower === 0 || votingPower === null) && (
        <div className="card card-glow bg-gradient-card" style={{ padding: 14, marginBottom: 16, display: 'flex', alignItems: 'center', gap: 12 }}>
          <Users size={18} style={{ color: 'rgb(var(--section-accent-rgb))', flexShrink: 0 }} />
          <div className="grow" style={{ fontSize: 13 }}>
            Real governance voting power comes from bonded stake (x/staking), not your Mallcoin balance. Delegate some {bondDenomLabel} to gain real voting weight.
          </div>
          <button className="btn btn-primary" onClick={() => setDelegateOpen(true)}>Delegate stake</button>
        </div>
      )}

      {/* Off-chain governance that belongs here: the review pool voting on its own
          size. Own fetch, own error state, so it cannot blank the proposals below. */}
      <ReviewerCapacity />

      <div className="sec-title">
        <h2>Proposals</h2>
        {error && <span className="sub" style={{ color: 'var(--warning)' }}>⚠ service unavailable — showing stale data</span>}
      </div>

      {!loading && (chainReached === false || error) && (proposals?.length ?? 0) === 0 && (
        <div className="empty-state">
          <div className="es-ico"><AlertTriangle size={28} /></div>
          <div className="es-t">Proposal data unavailable</div>
          <div className="es-m">The node did not answer the governance query, so this page cannot say whether proposals exist. Retry above.</div>
        </div>
      )}

      {!loading && chainReached && (proposals?.length ?? 0) === 0 && (
        <div className="empty-state">
          <div className="es-ico"><Scale size={28} /></div>
          <div className="es-t">No proposals on this chain yet</div>
          <div className="es-m">The ledger is empty, not unreachable — nothing has been submitted since genesis.</div>
          {address && (
            <button className="btn btn-primary" style={{ marginTop: 12 }} onClick={() => setNewProposalOpen(true)}>
              <Gavel size={14} /> Submit the first proposal
            </button>
          )}
        </div>
      )}

      <div className="vgrid stagger" style={{ display: 'grid', gap: 12 }}>
        {((!error && proposals) || []).map((p) => (
          <div key={p.id} className="card card-hover card-glow bg-gradient-card" style={{ cursor: 'pointer' }} onClick={() => openProposal(p)}>
            <div className="row" style={{ alignItems: 'center' }}>
              <span className="chip" style={{ background: 'rgba(var(--section-accent-rgb),0.12)', color: 'rgb(var(--section-accent-rgb))', fontWeight: 700 }}>#{p.id}</span>
              <div className="grow"><b>{p.title}</b></div>
              <StatusChip status={p.status} />
              <ChevronRight size={16} style={{ color: 'var(--txt-3)', marginLeft: 4 }} />
            </div>
            <div style={{ fontSize: 12, margin: '8px 0', color: 'var(--txt-2)' }}>
              <span style={{ color: 'var(--green-2)', fontWeight: 600 }}>Yes {p.tally.yesPct.toFixed(1)}%</span>
              {' · '}
              <span style={{ color: 'var(--red-2)' }}>No {p.tally.noPct.toFixed(1)}%</span>
              {' · '}
              <span style={{ color: 'var(--txt-3)' }}>Abstain {p.tally.abstainPct.toFixed(1)}%</span>
            </div>
            <div className="bar"><i style={{ width: `${p.tally.yesPct}%`, background: 'linear-gradient(90deg, rgb(var(--section-accent-rgb)), var(--green-2))' }} /></div>
          </div>
        ))}
      </div>

      {rules?.available && (
        <div className="sec-title mt">
          <h2>How this chain decides</h2>
          <span className="sub">
            read from {activeModule === 'custom' ? 'x/governance' : 'cosmos.gov.v1'} params, not defaults
          </span>
        </div>
      )}
      {rules?.available && (
        <div className="stat-grid">
          <div className="card" style={{ padding: 14 }}>
            <div className="card-label">Quorum</div>
            <div className="card-value">{quorumDisplay ?? '—'}</div>
            <div className="card-sub">
              {quorumStakeDisplay
                ? <>{quorumStakeDisplay.toLocaleString()} {bondDenomLabel} of the {rules.bondedStake ? toDisplay(rules.bondedStake).toLocaleString() : '—'} {bondDenomLabel} bonded must vote</>
                : 'of bonded stake must take part'}
            </div>
          </div>
          <div className="card" style={{ padding: 14 }}>
            <div className="card-label">To pass</div>
            <div className="card-value">{pct(rules.threshold) ?? '—'}</div>
            <div className="card-sub">Yes of votes cast{' · '}{pct(rules.vetoThreshold) ?? '—'} can veto</div>
          </div>
          <div className="card" style={{ padding: 14 }}>
            <div className="card-label">Voting period</div>
            <div className="card-value">{humanDuration(rules.votingPeriod) ?? '—'}</div>
            <div className="card-sub">
              {rules.expeditedVotingPeriod ? <>expedited: {humanDuration(rules.expeditedVotingPeriod)}</> : 'standard period'}
            </div>
          </div>
          <div className="card" style={{ padding: 14 }}>
            <div className="card-label">Minimum deposit</div>
            <div className="card-value">
              {minDepositDisplay !== null ? `${minDepositDisplay.toLocaleString()} ${bondDenomLabel}` : '—'}
            </div>
            <div className="card-sub">
              {humanDuration(rules.maxDepositPeriod) ? `within ${humanDuration(rules.maxDepositPeriod)} of submission` : 'to enter voting'}
              {rules.burnVoteVeto ? ' · a vetoed deposit is burned' : ''}
            </div>
          </div>
          <div className="card" style={{ padding: 14 }}>
            <div className="card-label">Unbonding</div>
            <div className="card-value">{humanDuration(rules.unbondingPeriod) ?? '—'}</div>
            <div className="card-sub">time before delegated {bondDenomLabel} returns to your balance</div>
          </div>
        </div>
      )}

      {sel && (
        <Modal title={`Proposal #${sel.id}`} onClose={() => setSel(null)} wide>
          <h2 style={{ marginBottom: 4 }}>{sel.title}</h2>
          <div className="muted mb" style={{ fontSize: 13 }}>{sel.summary}</div>
          <StatusChip status={sel.status} />
          {sel.messages && sel.messages.length > 0 && (
            <div className="tiny muted" style={{ marginTop: 8 }}>
              Executable messages: {sel.messages.join(', ')}
            </div>
          )}

          <div className="sec-title mt"><h3>Tally</h3></div>
          <table className="tbl mb">
            <tbody>
              <tr><td className="muted">Yes</td><td className="num">{sel.tally.yes} ({sel.tally.yesPct.toFixed(1)}%)</td></tr>
              <tr><td className="muted">No</td><td className="num">{sel.tally.no} ({sel.tally.noPct.toFixed(1)}%)</td></tr>
              <tr><td className="muted">Abstain</td><td className="num">{sel.tally.abstain} ({sel.tally.abstainPct.toFixed(1)}%)</td></tr>
              <tr><td className="muted">No with veto</td><td className="num">{sel.tally.veto ?? '0'} ({sel.tally.vetoPct.toFixed(1)}%)</td></tr>
            </tbody>
          </table>

          <div className="sec-title mt"><h3>Vote</h3></div>
          {!address && <div className="tiny" style={{ color: 'var(--red)', marginBottom: 8 }}>Connect a wallet to vote.</div>}
          {address && (
            <div className="tiny muted mb">
              Voting with weight: {votingPower === null ? '…' : `${votingPower.toLocaleString()} ${bondDenomLabel}`}
              {votingPower === 0 && <span style={{ color: 'var(--red)' }}> — this vote will be recorded but won't count toward the tally until you delegate stake.</span>}
            </div>
          )}
          {sel.userVote?.voted ? (
            <span className="chip green mb">
              You voted: {sel.userVote.option}
              {sel.userVote.weightedOptions?.length
                ? ` (${sel.userVote.weightedOptions
                    .map((w) => `${w.option.replace('VOTE_OPTION_', '')} ${Math.round(Number(w.weight) * 100)}%`)
                    .join(' / ')})`
                : ''}
            </span>
          ) : (
            <>
              <div className="row mb" style={{ gap: 8 }}>
                {VOTE_OPTIONS.map((o) => (
                  <button key={o.value} className="btn btn-ghost" disabled={!address || voting !== null || castingWeighted} onClick={() => vote(o.value)} style={{ borderColor: `rgba(${o.color === 'var(--green-2)' ? '34,197,94' : o.color === 'var(--red-2)' ? '220,38,38' : o.color === 'var(--red)' ? '239,68,68' : '148,163,184'},0.3)` }}>
                    {voting === o.value && <span className="spin" />} {o.label}
                  </button>
                ))}
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={!address || voting !== null || castingWeighted}
                  onClick={() => setSplitMode((v) => !v)}
                >
                  {splitMode ? 'Cancel split' : 'Split vote'}
                </button>
              </div>
              {splitMode && (
                <div className="card" style={{ padding: 12, marginBottom: 10 }}>
                  <div className="tiny muted mb">
                    Split your voting power across options — whole percentages must add up to 100%.
                  </div>
                  {VOTE_OPTIONS.map((o) => (
                    <div className="row" key={o.value} style={{ gap: 8, alignItems: 'center', marginBottom: 6 }}>
                      <span style={{ width: 110, fontSize: 12 }}>{o.label}</span>
                      <input
                        className="input"
                        type="number"
                        min="0"
                        max="100"
                        step="1"
                        aria-label={`${o.label} percent`}
                        value={splitPct[o.value]}
                        onChange={(e) => setSplitPct((cur) => ({ ...cur, [o.value]: e.target.value }))}
                        style={{ width: 90 }}
                      />
                      <span className="tiny muted">%</span>
                    </div>
                  ))}
                  <div className="row" style={{ alignItems: 'center', gap: 10, marginTop: 8 }}>
                    <span className="tiny muted">Total: <b>{splitTotal}%</b></span>
                    <button
                      className="btn btn-primary"
                      disabled={!address || voting !== null || castingWeighted || !splitOptions}
                      onClick={voteWeighted}
                    >
                      {castingWeighted && <span className="spin" />} Cast split vote
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </Modal>
      )}

      {delegateOpen && (
        <Modal title="Delegate stake" onClose={() => setDelegateOpen(false)}>
          <div className="tiny muted mb">
            Delegating bonds {bondDenomLabel} to {validator ? validator.name : 'a validator'}. This gives your address real weight in governance tallies. Unbonding later takes {humanDuration(rules?.unbondingPeriod ?? null) ?? "the chain's normal unbonding period"}.
          </div>
          <div className="tiny muted mb">
            Spendable {bondDenomLabel}: <b>{liquidStake === null ? 'unknown' : liquidStake.toLocaleString()}</b>
            {' '}— this is a bank balance, separate from your Mallcoin (MLCNS) wallet balance.
          </div>
          {liquidStake === 0 && (
            <div className="tiny mb" style={{ color: 'var(--red)' }}>
              No {bondDenomLabel} to delegate. Delegate the faucet grant or swap for it first; Mallcoin cannot be delegated.
            </div>
          )}
          {bondedValidators.length > 1 && (
            <div className="field mb">
              <label htmlFor="gov-validator-select">Validator</label>
              <select
                id="gov-validator-select"
                aria-label="Choose validator"
                className="input"
                value={validator?.operatorAddress ?? ''}
                onChange={(e) => {
                  const next = bondedValidators.find((v) => v.operatorAddress === e.target.value) ?? null;
                  setValidator(next);
                }}
              >
                {bondedValidators.map((v) => (
                  <option key={v.operatorAddress} value={v.operatorAddress}>
                    {v.name} · {v.operatorAddress.slice(0, 18)}…
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="field mb">
            <label>Amount ({bondDenomLabel})</label>
            <input className="input" type="number" min="0" step="0.000001" value={delegateAmount} onChange={(e) => setDelegateAmount(e.target.value)} placeholder="0.00" />
          </div>
          <button className="btn btn-primary" disabled={delegating || !validator || liquidStake === 0} onClick={doDelegate}>
            {delegating && <span className="spin" />} Delegate
          </button>
        </Modal>
      )}

      {newProposalOpen && (
        <Modal title="Submit a new proposal" onClose={() => setNewProposalOpen(false)} wide>
          <div className="tiny muted mb">
            Real on-chain proposal ({activeModule === 'custom' ? 'marketplace.governance.v1.MsgSubmitProposal' : 'cosmos.gov.v1.MsgSubmitProposal'}) — a signal/text proposal with no executable messages. Requires an initial deposit
            {minDepositDisplay !== null && <> (minimum {minDepositDisplay.toLocaleString()} {bondDenomLabel} to enter the voting period; a smaller deposit is accepted but stays in the deposit period{humanDuration(rules?.maxDepositPeriod ?? null) ? ` for ${humanDuration(rules?.maxDepositPeriod ?? null)}` : ''})</>}.
          </div>
          <div className="tiny muted mb">
            Spendable {bondDenomLabel}: <b>{liquidStake === null ? 'unknown' : liquidStake.toLocaleString()}</b>
            {minDepositDisplay !== null && liquidStake !== null && liquidStake < minDepositDisplay && (
              <span style={{ color: 'var(--red)' }}> — not enough to activate a proposal on your own; anyone can top the deposit up later.</span>
            )}
          </div>
          <div className="field mb">
            <label>Title</label>
            <input className="input" value={npTitle} onChange={(e) => setNpTitle(e.target.value)} placeholder="Proposal title" />
          </div>
          <div className="field mb">
            <label>Summary</label>
            <textarea className="input" rows={4} value={npSummary} onChange={(e) => setNpSummary(e.target.value)} placeholder="What is this proposal about?" />
          </div>
          <div className="field mb">
            <label>Initial deposit ({bondDenomLabel})</label>
            <input className="input" type="number" min="0" step="0.000001" value={npDeposit} onChange={(e) => setNpDeposit(e.target.value)} />
          </div>
          <button className="btn btn-primary" disabled={submitting} onClick={doSubmitProposal}>
            {submitting && <span className="spin" />} Submit proposal
          </button>
        </Modal>
      )}
    </div>
  );
}
