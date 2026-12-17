import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ShieldCheck, Shield, Lock, Target, Wallet, Clock, AlertTriangle,
  CheckCircle2, Plus, Trash2, RefreshCw, ArrowUpRight, Loader2,
} from 'lucide-react';
import { store } from '../../store/store';
import { useStoreVersion, fmtNum, toast } from '../../components/ui';
import {
  walletGuardrailsApi,
  type WalletGuardProfile,
  type GuardSplit,
  type GuardObligation,
} from '../../services/walletGuardrailsApi';

const REASON_LABELS: Record<string, string> = {
  exceeds_safe_to_spend: 'Uses more than your Safe-to-Spend balance',
  large_share_of_balance: 'A large share of your liquid balance',
  rapid_transactions: 'Several transfers in a short window',
};

const GRADE_LABELS: Record<string, string> = {
  excellent: 'Excellent',
  good: 'Good',
  fair: 'Fair',
  needs_attention: 'Needs attention',
};

function formatMall(n: number): string {
  return fmtNum(Math.round((Number(n) || 0) * 100) / 100);
}

function formatKes(n: number | null): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  return `KES ${fmtNum(Math.round(n))}`;
}

function formatWhen(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString();
}

function formatCountdown(seconds: number): string {
  if (seconds <= 0) return '0s';
  const s = Math.floor(seconds);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${sec}s`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

function gradeColor(grade: string): string {
  if (grade === 'excellent') return 'var(--green)';
  if (grade === 'good') return 'var(--cyan)';
  if (grade === 'fair') return 'var(--gold)';
  return 'var(--red)';
}

function parseNum(v: string): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function splitToDraft(split: GuardSplit): { essentials: string; savings: string; safeToSpend: string } {
  return {
    essentials: String(split.essentials),
    savings: String(split.savings),
    safeToSpend: String(split.safeToSpend),
  };
}

function draftToSplit(draft: { essentials: string; savings: string; safeToSpend: string }): GuardSplit {
  return {
    essentials: parseNum(draft.essentials),
    savings: parseNum(draft.savings),
    safeToSpend: parseNum(draft.safeToSpend),
  };
}

export default function WalletGuard({ navigate }: { navigate?: (p: string) => void }) {
  useStoreVersion();
  const address = store.getDisplayWalletAddress() || store.state.wallet.address || '';

  const [profile, setProfile] = useState<WalletGuardProfile | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [splitDraft, setSplitDraft] = useState({ essentials: '50', savings: '15', safeToSpend: '35' });
  const [splitBusy, setSplitBusy] = useState(false);

  const [obligationsDraft, setObligationsDraft] = useState<GuardObligation[]>([]);
  const [obligationsDirty, setObligationsDirty] = useState(false);
  const [obligationsBusy, setObligationsBusy] = useState(false);

  const [freezeReason, setFreezeReason] = useState('');
  const [pendingFreezeHours, setPendingFreezeHours] = useState<number | null>(null);
  const [freezeBusy, setFreezeBusy] = useState<number | null>(null);

  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const applyProfile = useCallback((p: WalletGuardProfile) => {
    setProfile(p);
    setSplitDraft(splitToDraft(p.split));
    setObligationsDraft(
      (p.obligations || []).map((o) => ({
        label: o.label,
        amountKes: Number(o.amountKes) || 0,
        dueDay: Number(o.dueDay) || 1,
      })),
    );
  }, []);

  const load = useCallback(async () => {
    if (!address) return;
    setLoading(true);
    setError(null);
    const result = await walletGuardrailsApi.get(address);
    if (result.ok && result.data) {
      applyProfile(result.data);
    } else {
      setError(result.error || 'Failed to load Money Guard');
    }
    setLoading(false);
  }, [address, applyProfile]);

  useEffect(() => {
    load();
  }, [load]);

  const hasCountdown = Boolean(profile?.panicFreeze?.active) || (profile?.heldTransfers?.length ?? 0) > 0;
  useEffect(() => {
    if (!hasCountdown) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasCountdown]);

  const draftSplit = useMemo(() => draftToSplit(splitDraft), [splitDraft]);
  const splitSum = draftSplit.essentials + draftSplit.savings + draftSplit.safeToSpend;
  const splitValid = Math.abs(splitSum - 100) < 0.001;

  const liquid = profile?.liquidBalanceMlcns ?? 0;
  const previewBuckets = useMemo(() => ({
    essentials: Math.round(liquid * (draftSplit.essentials / 100) * 1e6) / 1e6,
    savings: Math.round(liquid * (draftSplit.savings / 100) * 1e6) / 1e6,
    safeToSpend: Math.round(liquid * (draftSplit.safeToSpend / 100) * 1e6) / 1e6,
  }), [liquid, draftSplit]);

  const priceKes = profile?.metrics?.priceKes ?? null;
  const toKes = (mlcns: number): number | null => (priceKes != null ? mlcns * priceKes : null);

  const saveSplit = async () => {
    if (!address || !splitValid) return;
    setSplitBusy(true);
    const result = await walletGuardrailsApi.updateSplit(address, draftSplit);
    if (result.ok && result.data) {
      applyProfile(result.data);
      toast('Auto-split saved and vaults rebalanced');
    } else {
      toast(result.error || 'Could not save auto-split', false);
    }
    setSplitBusy(false);
  };

  const updateObligationRow = (idx: number, patch: Partial<GuardObligation>) => {
    setObligationsDraft((rows) => rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  };

  const addObligationRow = () => {
    setObligationsDraft((rows) => [...rows, { label: '', amountKes: 0, dueDay: 1 }]);
  };

  const removeObligationRow = (idx: number) => {
    setObligationsDraft((rows) => rows.filter((_, i) => i !== idx));
  };

  const saveObligations = async () => {
    if (!address) return;
    setObligationsBusy(true);
    const cleaned = obligationsDraft
      .map((o) => ({
        label: String(o.label || '').trim(),
        amountKes: Number(o.amountKes) || 0,
        dueDay: Math.min(31, Math.max(1, Math.round(Number(o.dueDay) || 1))),
      }))
      .filter((o) => o.label.length > 0 && o.amountKes > 0);
    const result = await walletGuardrailsApi.updateObligations(address, cleaned);
    if (result.ok && result.data) {
      applyProfile(result.data);
      toast('Recurring obligations saved');
    } else {
      toast(result.error || 'Could not save obligations', false);
    }
    setObligationsBusy(false);
  };

  const confirmFreeze = async (hours: number) => {
    if (!address) return;
    setFreezeBusy(hours);
    const result = await walletGuardrailsApi.freeze(address, hours, freezeReason.trim() || undefined);
    if (result.ok && result.data) {
      applyProfile(result.data);
      setPendingFreezeHours(null);
      setFreezeReason('');
      toast(`Wallet frozen for ${hours >= 720 ? '30 days' : hours >= 168 ? '7 days' : '24 hours'}`);
    } else {
      toast(result.error || 'Could not freeze wallet', false);
    }
    setFreezeBusy(null);
  };

  const cancelHeld = async (id: string) => {
    if (!address) return;
    setCancellingId(id);
    const result = await walletGuardrailsApi.cancelHeld(address, id);
    if (result.ok) {
      toast('Held transfer cancelled — funds stay in your wallet');
      await load();
    } else {
      toast(result.error || 'Could not cancel held transfer', false);
    }
    setCancellingId(null);
  };

  if (!address) {
    return (
      <div className="wo-page">
        <div className="wo-hero">
          <div className="wo-hero-icon" style={{ background: 'rgba(34, 211, 238, 0.1)', color: 'var(--cyan)' }}>
            <ShieldCheck size={22} />
          </div>
          <div className="wo-hero-body">
            <div className="wo-hero-title text-gradient">Money Guard</div>
            <div className="wo-hero-sub">Partitioned vaults · financial health · pre-sign guardrails</div>
          </div>
        </div>
        <div className="wo-card" style={{ maxWidth: 560 }}>
          <div style={{ textAlign: 'center', padding: '32px 16px' }}>
            <div style={{ width: 56, height: 56, borderRadius: '50%', background: 'rgba(34, 211, 238, 0.08)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginBottom: 16 }}>
              <Wallet size={24} style={{ color: 'var(--cyan)', opacity: 0.5 }} />
            </div>
            <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 6 }}>No wallet connected</div>
            <div style={{ fontSize: 13, color: 'var(--txt-3)' }}>Connect a wallet to set up your partitioned vaults and guardrails.</div>
            {navigate && (
              <button className="btn btn-primary" style={{ marginTop: 20 }} onClick={() => navigate('/auth')}>
                Connect a wallet
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const health = profile?.health;
  const freeze = profile?.panicFreeze;
  const freezeActive = Boolean(freeze?.active);
  const freezeRemaining = freezeActive && freeze?.until
    ? Math.max(0, Math.floor((new Date(freeze.until).getTime() - now) / 1000))
    : 0;
  const heldList = profile?.heldTransfers || [];
  const freezeChoices = profile?.freezeChoicesHours?.length ? profile.freezeChoicesHours : [24, 168, 720];

  const freezeLabel = (h: number) => (h >= 720 ? '30 days' : h >= 168 ? '7 days' : `${h} hours`);

  return (
    <div className="wo-page">
      {/* ── hero ── */}
      <div className="wo-hero">
        <div className="wo-hero-icon" style={{ background: 'rgba(34, 211, 238, 0.1)', color: 'var(--cyan)' }}>
          <ShieldCheck size={22} />
        </div>
        <div className="wo-hero-body">
          <div className="wo-hero-title text-gradient">Money Guard</div>
          <div className="wo-hero-sub">Auto-split inflows into vaults, check transfers before signing, and freeze your wallet if you need a pause.</div>
        </div>
        <button className="btn btn-ghost btn-sm" onClick={load} disabled={loading} style={{ alignSelf: 'flex-start' }}>
          {loading ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />} Refresh
        </button>
      </div>

      {error && (
        <div className="wo-card wo-card--error" style={{ maxWidth: 640, marginBottom: 12, display: 'flex', alignItems: 'center', gap: 10 }}>
          <AlertTriangle size={14} style={{ color: 'var(--red)', flexShrink: 0 }} />
          <div style={{ fontSize: 13, color: 'var(--red)', flex: 1 }}>{error}</div>
          <button onClick={load} className="btn btn-ghost btn-sm">Retry</button>
        </div>
      )}

      {loading && !profile ? (
        <div className="wo-card" style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--txt-3)' }}>
          <Loader2 size={16} className="spin" />
          <span style={{ fontSize: 13 }}>Loading Money Guard…</span>
        </div>
      ) : profile && (
        <>
          {/* ── financial health score ── */}
          <div className="wo-card card-glow bg-gradient-card" style={{ marginBottom: 14 }}>
            <div className="sec-title">
              <h2><Shield size={16} style={{ verticalAlign: -2, marginRight: 6 }} />Financial health</h2>
              <span className="chip" style={{ color: gradeColor(health?.grade || ''), borderColor: 'currentColor' }}>
                {GRADE_LABELS[health?.grade || ''] || health?.grade || '—'}
              </span>
            </div>
            <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', alignItems: 'center' }}>
              <div style={{ minWidth: 150 }}>
                <div style={{ fontSize: 38, fontWeight: 800, lineHeight: 1, color: gradeColor(health?.grade || '') }}>
                  {health?.score ?? 0}<span style={{ fontSize: 16, fontWeight: 600, color: 'var(--txt-3)' }}> / {health?.max ?? 100}</span>
                </div>
                <div style={{ marginTop: 8, height: 8, borderRadius: 999, background: 'rgba(255,255,255,0.08)', overflow: 'hidden' }}>
                  <div style={{
                    width: `${Math.max(0, Math.min(100, health?.score ?? 0))}%`,
                    height: '100%', background: gradeColor(health?.grade || ''), borderRadius: 999,
                    transition: 'width 0.4s ease',
                  }} />
                </div>
              </div>
              <div style={{ flex: 1, minWidth: 240, display: 'flex', flexDirection: 'column', gap: 10 }}>
                {health && (
                  <>
                    {([
                      ['Obligation coverage', health.components.obligationCoverage, 'var(--cyan)'],
                      ['Savings consistency', health.components.savingsConsistency, 'var(--green)'],
                      ['Burn-rate discipline', health.components.burnRateDiscipline, 'var(--gold)'],
                    ] as const).map(([label, comp, color]) => (
                      <div key={label}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, marginBottom: 3 }}>
                          <span style={{ color: 'var(--txt-2)' }}>{label}</span>
                          <span className="mono" style={{ color }}>{Math.round(comp.score)} / {comp.max}</span>
                        </div>
                        <div style={{ height: 5, borderRadius: 999, background: 'rgba(255,255,255,0.07)', overflow: 'hidden' }}>
                          <div style={{ width: `${Math.max(0, Math.min(100, (comp.score / comp.max) * 100))}%`, height: '100%', background: color }} />
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--txt-3)', marginTop: 3 }}>{comp.detail}</div>
                      </div>
                    ))}
                  </>
                )}
              </div>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, marginTop: 16 }}>
              <div className="wo-card" style={{ padding: '10px 12px' }}>
                <div className="card-label">Liquid balance</div>
                <div style={{ fontSize: 17, fontWeight: 700 }}>{formatMall(profile.metrics.liquidMlcns)} <span style={{ fontSize: 11, color: 'var(--txt-3)' }}>MALL</span></div>
                <div style={{ fontSize: 11.5, color: 'var(--txt-3)' }}>{formatKes(profile.metrics.liquidKes)}</div>
              </div>
              <div className="wo-card" style={{ padding: '10px 12px' }}>
                <div className="card-label">Days of runway</div>
                <div style={{ fontSize: 17, fontWeight: 700 }}>
                  {profile.metrics.runwayDays != null ? `${profile.metrics.runwayDays.toFixed(1)} days` : '—'}
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--txt-3)' }}>
                  {profile.metrics.runwayDays != null ? 'liquid covers essentials' : 'log obligations to compute'}
                </div>
              </div>
              <div className="wo-card" style={{ padding: '10px 12px' }}>
                <div className="card-label">Monthly obligations</div>
                <div style={{ fontSize: 17, fontWeight: 700 }}>{formatKes(profile.metrics.monthlyObligationsKes)}</div>
                <div style={{ fontSize: 11.5, color: 'var(--txt-3)' }}>
                  {profile.metrics.dailyObligationsKes > 0 ? `${formatKes(profile.metrics.dailyObligationsKes)} / day` : 'none logged'}
                </div>
              </div>
            </div>
          </div>

          {/* ── partitioned vaults ── */}
          <div className="wo-card" style={{ marginBottom: 14 }}>
            <div className="sec-title">
              <h2><Lock size={16} style={{ verticalAlign: -2, marginRight: 6 }} />Partitioned vaults</h2>
              <span style={{ fontSize: 11.5, color: 'var(--txt-3)' }}>Auto-split {profile.split.essentials}% / {profile.split.savings}% / {profile.split.safeToSpend}%</span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 10 }}>
              {([
                {
                  key: 'essentials' as const,
                  title: 'Essentials Vault',
                  tag: 'Locked for bills and rent',
                  icon: Lock,
                  color: 'var(--cyan)',
                  pct: profile.split.essentials,
                },
                {
                  key: 'savings' as const,
                  title: 'Goal Savings Vault',
                  tag: 'Time-locked until target milestone',
                  icon: Target,
                  color: 'var(--green)',
                  pct: profile.split.savings,
                },
                {
                  key: 'safeToSpend' as const,
                  title: 'Safe-to-Spend',
                  tag: 'Liquid allowance for daily spending',
                  icon: Wallet,
                  color: 'var(--gold)',
                  pct: profile.split.safeToSpend,
                },
              ]).map((v) => {
                const amount = profile.buckets[v.key] ?? 0;
                const kes = toKes(amount);
                const Icon = v.icon;
                return (
                  <div key={v.key} className="wo-card" style={{ padding: '12px 14px', borderColor: 'color-mix(in srgb, ' + v.color + ' 30%, transparent)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                      <div style={{ width: 28, height: 28, borderRadius: 8, background: 'color-mix(in srgb, ' + v.color + ' 14%, transparent)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        <Icon size={14} style={{ color: v.color }} />
                      </div>
                      <div style={{ fontSize: 13, fontWeight: 700 }}>{v.title}</div>
                      <span className="chip" style={{ marginLeft: 'auto', fontSize: 10 }}>{v.pct}%</span>
                    </div>
                    <div style={{ fontSize: 19, fontWeight: 700 }}>{formatMall(amount)} <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--txt-3)' }}>MALL</span></div>
                    <div style={{ fontSize: 11.5, color: 'var(--txt-3)', marginBottom: 6 }}>{formatKes(kes)}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--txt-2)', lineHeight: 1.4 }}>{v.tag}</div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="grid-2" style={{ marginBottom: 14 }}>
            {/* ── auto-split editor ── */}
            <div className="wo-card">
              <div className="sec-title">
                <h2>Auto-split rules</h2>
              </div>
              <div style={{ fontSize: 12, color: 'var(--txt-3)', marginBottom: 12 }}>
                Every inflow is routed across your vaults using these shares. They must total 100%.
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8 }}>
                {([
                  ['essentials', 'Essentials', 'var(--cyan)'],
                  ['savings', 'Goal savings', 'var(--green)'],
                  ['safeToSpend', 'Safe-to-Spend', 'var(--gold)'],
                ] as const).map(([key, label, color]) => (
                  <div key={key} className="field">
                    <label style={{ fontSize: 11.5, color }}>{label} %</label>
                    <input
                      className="input"
                      type="number"
                      min={0}
                      max={100}
                      step={1}
                      value={splitDraft[key]}
                      onChange={(e) => setSplitDraft((d) => ({ ...d, [key]: e.target.value }))}
                    />
                  </div>
                ))}
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 10 }}>
                <span style={{ fontSize: 12, color: splitValid ? 'var(--green)' : 'var(--red)' }}>
                  Total: {splitSum}% {splitValid ? '✓' : '— must equal 100%'}
                </span>
                <button className="btn btn-primary btn-sm" onClick={saveSplit} disabled={splitBusy || !splitValid}>
                  {splitBusy ? <Loader2 size={12} className="spin" /> : <CheckCircle2 size={12} />} Save &amp; rebalance
                </button>
              </div>
              <div style={{ marginTop: 14, padding: '10px 12px', borderRadius: 10, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.07)' }}>
                <div style={{ fontSize: 11.5, color: 'var(--txt-3)', marginBottom: 6 }}>Preview on current liquid balance ({formatMall(liquid)} MALL)</div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5 }}>
                  <span style={{ color: 'var(--cyan)' }}>Essentials</span>
                  <span className="mono">{formatMall(previewBuckets.essentials)} MALL</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5 }}>
                  <span style={{ color: 'var(--green)' }}>Goal savings</span>
                  <span className="mono">{formatMall(previewBuckets.savings)} MALL</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5 }}>
                  <span style={{ color: 'var(--gold)' }}>Safe-to-Spend</span>
                  <span className="mono">{formatMall(previewBuckets.safeToSpend)} MALL</span>
                </div>
              </div>
            </div>

            {/* ── panic freeze ── */}
            <div className={`wo-card ${freezeActive ? 'wo-card--error' : ''}`}>
              <div className="sec-title">
                <h2><Shield size={16} style={{ verticalAlign: -2, marginRight: 6 }} />Freeze my wallet</h2>
              </div>
              {freezeActive ? (
                <>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                    <Lock size={16} style={{ color: 'var(--red)' }} />
                    <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--red)' }}>
                      Frozen · {formatCountdown(freezeRemaining)} remaining
                    </span>
                  </div>
                  <div style={{ fontSize: 12.5, color: 'var(--txt-2)', lineHeight: 1.6 }}>
                    <div>Until: {formatWhen(freeze?.until ?? null)}</div>
                    {freeze?.reason && <div>Reason: {freeze.reason}</div>}
                    <div style={{ marginTop: 8, color: 'var(--txt-3)' }}>
                      A freeze cannot be ended early — transfers stay blocked until it expires.
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <div style={{ fontSize: 12, color: 'var(--txt-3)', marginBottom: 10 }}>
                    Pausing spending? Freezing blocks all outgoing transfers for the chosen window. It cannot be undone early.
                  </div>
                  <div className="field" style={{ marginBottom: 10 }}>
                    <label style={{ fontSize: 11.5, color: 'var(--txt-3)' }}>Reason (optional)</label>
                    <input
                      className="input"
                      type="text"
                      maxLength={120}
                      placeholder="e.g. taking a break from spending"
                      value={freezeReason}
                      onChange={(e) => setFreezeReason(e.target.value)}
                    />
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {freezeChoices.map((h) => (
                      <button
                        key={h}
                        className="btn btn-danger btn-sm"
                        disabled={freezeBusy !== null}
                        onClick={() => setPendingFreezeHours(pendingFreezeHours === h ? null : h)}
                      >
                        {freezeBusy === h ? <Loader2 size={12} className="spin" /> : <Lock size={12} />} {freezeLabel(h)}
                      </button>
                    ))}
                  </div>
                  {pendingFreezeHours !== null && (
                    <div style={{ marginTop: 12, padding: '10px 12px', borderRadius: 10, border: '1px solid rgba(239,68,68,0.35)', background: 'rgba(239,68,68,0.07)' }}>
                      <div style={{ fontSize: 12.5, color: 'var(--txt-1)', marginBottom: 8 }}>
                        Freeze your wallet for <strong>{freezeLabel(pendingFreezeHours)}</strong>? This cannot be reversed early.
                      </div>
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button
                          className="btn btn-danger btn-sm"
                          disabled={freezeBusy !== null}
                          onClick={() => confirmFreeze(pendingFreezeHours)}
                        >
                          {freezeBusy !== null ? <Loader2 size={12} className="spin" /> : <Shield size={12} />} Confirm freeze
                        </button>
                        <button className="btn btn-ghost btn-sm" disabled={freezeBusy !== null} onClick={() => setPendingFreezeHours(null)}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          <div className="grid-2" style={{ marginBottom: 14 }}>
            {/* ── obligations ── */}
            <div className="wo-card">
              <div className="sec-title">
                <h2>Recurring obligations</h2>
              </div>
              <div style={{ fontSize: 12, color: 'var(--txt-3)', marginBottom: 10 }}>
                Log rent, bills and other recurring commitments so your true disposable balance and runway are calculated.
              </div>
              {obligationsDraft.length === 0 ? (
                <div style={{ fontSize: 12.5, color: 'var(--txt-3)', padding: '10px 0' }}>
                  No obligations logged yet. Add one to sharpen your health score.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {obligationsDraft.map((o, idx) => (
                    <div key={idx} style={{ display: 'grid', gridTemplateColumns: '1fr 100px 70px 30px', gap: 6, alignItems: 'center' }}>
                      <input
                        className="input"
                        type="text"
                        maxLength={60}
                        placeholder="Label (e.g. Rent)"
                        value={o.label}
                        onChange={(e) => { setObligationsDirty(true); updateObligationRow(idx, { label: e.target.value }); }}
                      />
                      <input
                        className="input"
                        type="number"
                        min={0}
                        placeholder="KES"
                        value={o.amountKes || ''}
                        onChange={(e) => { setObligationsDirty(true); updateObligationRow(idx, { amountKes: Number(e.target.value) || 0 }); }}
                      />
                      <input
                        className="input"
                        type="number"
                        min={1}
                        max={31}
                        title="Due day of month"
                        value={o.dueDay}
                        onChange={(e) => { setObligationsDirty(true); updateObligationRow(idx, { dueDay: Math.min(31, Math.max(1, Number(e.target.value) || 1)) }); }}
                      />
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        title="Remove obligation"
                        onClick={() => { setObligationsDirty(true); removeObligationRow(idx); }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 10 }}>
                <button type="button" className="btn btn-ghost btn-sm" onClick={addObligationRow}>
                  <Plus size={12} /> Add obligation
                </button>
                <button type="button" className="btn btn-primary btn-sm" onClick={saveObligations} disabled={obligationsBusy || !obligationsDirty}>
                  {obligationsBusy ? <Loader2 size={12} className="spin" /> : <CheckCircle2 size={12} />} Save obligations
                </button>
              </div>
            </div>

            {/* ── cooling-off holds ── */}
            <div className="wo-card">
              <div className="sec-title">
                <h2><Clock size={16} style={{ verticalAlign: -2, marginRight: 6 }} />Cooling-off holds</h2>
                <span className="chip" style={{ fontSize: 10 }}>{heldList.length}</span>
              </div>
              <div style={{ fontSize: 12, color: 'var(--txt-3)', marginBottom: 10 }}>
                Transfers flagged as high-risk or external are paused for {profile.coolingOffHours}h before broadcast. Cancel any hold to keep the funds in your wallet.
              </div>
              {heldList.length === 0 ? (
                <div style={{ fontSize: 12.5, color: 'var(--txt-3)', padding: '10px 0' }}>
                  No transfers on hold.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {heldList.map((h) => {
                    const releaseMs = h.releaseAt ? new Date(h.releaseAt).getTime() : 0;
                    const remaining = Math.max(0, Math.floor((releaseMs - now) / 1000));
                    return (
                      <div key={h.id} style={{ padding: '10px 12px', borderRadius: 10, border: '1px solid rgba(255,255,255,0.09)', background: 'rgba(255,255,255,0.02)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                          <div style={{ fontSize: 13, fontWeight: 700 }}>
                            {formatMall(h.amount)} MALL {h.isBatch ? `→ ${h.recipients.length} recipients` : `→ ${h.to ? `${h.to.slice(0, 10)}…${h.to.slice(-6)}` : 'recipient'}`}
                          </div>
                          <span className="chip gold" style={{ fontSize: 10 }}>held</span>
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--txt-3)', marginTop: 4 }}>
                          Releases in {formatCountdown(remaining)} · {formatWhen(h.releaseAt)}
                        </div>
                        {h.reasons?.length > 0 && (
                          <div style={{ fontSize: 11.5, color: 'var(--gold)', marginTop: 4 }}>
                            {h.reasons.map((r) => REASON_LABELS[r] || r).join(' · ')}
                          </div>
                        )}
                        <button
                          className="btn btn-ghost btn-sm"
                          style={{ marginTop: 8 }}
                          disabled={cancellingId === h.id}
                          onClick={() => cancelHeld(h.id)}
                        >
                          {cancellingId === h.id ? <Loader2 size={12} className="spin" /> : <Trash2 size={12} />} Cancel hold
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* ── disclosure ── */}
          <div className="wo-info wo-info--tip" style={{ marginBottom: 14 }}>
            <ShieldCheck size={16} className="wo-info-icon" />
            <div style={{ fontSize: 12, color: 'var(--txt-2)', lineHeight: 1.5 }}>
              {profile.disclosure || 'Guardrails are enforced at the API and app level, not by blockchain consensus.'}
            </div>
          </div>

          {navigate && (
            <button className="btn btn-primary btn-sm" onClick={() => navigate('/wallet/send')}>
              <ArrowUpRight size={12} /> Send MALL with guardrails
            </button>
          )}
        </>
      )}
    </div>
  );
}
