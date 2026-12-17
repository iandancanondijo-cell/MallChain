import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Users, Plus, LogIn, Play, Copy, CheckCircle2, Clock3, ArrowRight,
  Send, RefreshCw, AlertTriangle, Wallet, Receipt, XCircle, Loader2,
} from 'lucide-react';
import { store } from '../../store/store';
import { useStoreVersion, toast, fmtNum } from '../../components/ui';
import { chamaApi, type ChamaCircle, type ChamaPreview } from '../../services/chamaApi';
import './ChamaPage.css';

function shortAddr(addr: string | null | undefined): string {
  if (!addr) return '—';
  return addr.length > 18 ? `${addr.slice(0, 10)}…${addr.slice(-6)}` : addr;
}

const STATUS_LABEL: Record<ChamaCircle['status'], string> = {
  open: 'Open — filling seats',
  active: 'Active — collecting',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

export default function ChamaPage({ navigate, initialId }: { navigate: (p: string) => void; initialId?: string }) {
  useStoreVersion();
  const st = store.state;
  const walletAddress = st.wallet.address || '';
  const authed = st.user.authed;

  const [circles, setCircles] = useState<ChamaCircle[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string>(initialId || '');
  const [busy, setBusy] = useState(false);

  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [contribution, setContribution] = useState('');
  const [memberCap, setMemberCap] = useState('6');
  const [cycleDays, setCycleDays] = useState('30');

  const [inviteCode, setInviteCode] = useState('');
  const [preview, setPreview] = useState<ChamaPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);

  const [txHashInput, setTxHashInput] = useState('');
  const [submittingHash, setSubmittingHash] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await chamaApi.mine();
    setLoading(false);
    if (!res.ok || !res.data) {
      setError(res.serverMessage || res.error || 'Failed to load your savings circles');
      return;
    }
    const rows = res.data.circles || [];
    setCircles(rows);
    setSelectedId((current) => {
      if (current && rows.some((c) => c.id === current)) return current;
      if (initialId && rows.some((c) => c.id === initialId)) return initialId;
      return rows[0]?.id || '';
    });
  }, [initialId]);

  useEffect(() => { void load(); }, [load]);

  const selected = useMemo(
    () => circles.find((c) => c.id === selectedId) || null,
    [circles, selectedId],
  );

  const refreshSelected = useCallback(async (id: string) => {
    if (!id) return;
    const res = await chamaApi.get(id);
    if (res.ok && res.data?.chama) {
      const fresh = res.data.chama;
      setCircles((rows) => rows.map((c) => (c.id === fresh.id ? fresh : c)));
    }
  }, []);

  const handleCreate = async () => {
    if (!authed) { toast('Sign in to create a circle', false); return; }
    if (!walletAddress) { toast('Connect a wallet before creating a circle', false); return; }
    const contributionNum = parseFloat(contribution);
    if (name.trim().length < 2) { toast('Give the circle a name (at least 2 characters)', false); return; }
    if (!Number.isFinite(contributionNum) || contributionNum <= 0) {
      toast('Enter a positive contribution amount', false);
      return;
    }
    setBusy(true);
    const res = await chamaApi.create({
      name: name.trim(),
      description: description.trim(),
      contributionMlcns: contributionNum,
      memberCap: Number(memberCap),
      cycleIntervalDays: Number(cycleDays),
      walletAddress,
    });
    setBusy(false);
    if (!res.ok || !res.data) {
      toast(res.serverMessage || res.error || 'Could not create the circle', false);
      return;
    }
    const created = res.data.chama;
    setCircles((rows) => [created, ...rows]);
    setSelectedId(created.id);
    setShowCreate(false);
    setName('');
    setDescription('');
    setContribution('');
    toast('Savings circle created — share the invite code');
  };

  const handlePreview = async () => {
    const code = inviteCode.trim();
    if (!code) { toast('Enter an invite code', false); return; }
    setPreviewing(true);
    const res = await chamaApi.preview(code);
    setPreviewing(false);
    if (!res.ok || !res.data) {
      setPreview(null);
      toast(res.serverMessage || res.error || 'No circle uses that invite code', false);
      return;
    }
    setPreview(res.data.circle);
  };

  const handleJoin = async () => {
    if (!authed) { navigate('/auth?mode=login'); return; }
    if (!walletAddress) { toast('Connect a wallet before joining a circle', false); return; }
    const code = inviteCode.trim();
    if (!code) { toast('Enter an invite code', false); return; }
    setBusy(true);
    const res = await chamaApi.join({ inviteCode: code, walletAddress });
    setBusy(false);
    if (!res.ok || !res.data) {
      toast(res.serverMessage || res.error || 'Could not join the circle', false);
      return;
    }
    const joined = res.data.chama;
    setCircles((rows) => [joined, ...rows.filter((c) => c.id !== joined.id)]);
    setSelectedId(joined.id);
    setInviteCode('');
    setPreview(null);
    toast(`You joined "${joined.name}"`);
  };

  const handleStart = async () => {
    if (!selected) return;
    setBusy(true);
    const res = await chamaApi.start(selected.id);
    setBusy(false);
    if (!res.ok || !res.data) {
      toast(res.serverMessage || res.error || 'Could not start the circle', false);
      return;
    }
    const updated = res.data.chama;
    setCircles((rows) => rows.map((c) => (c.id === updated.id ? updated : c)));
    toast('Circle started — cycle 1 is collecting');
  };

  const handleCancel = async () => {
    if (!selected) return;
    setBusy(true);
    const res = await chamaApi.cancel(selected.id);
    setBusy(false);
    if (!res.ok || !res.data) {
      toast(res.serverMessage || res.error || 'Could not cancel the circle', false);
      return;
    }
    const updated = res.data.chama;
    setCircles((rows) => rows.map((c) => (c.id === updated.id ? updated : c)));
    toast('Circle cancelled');
  };

  const handleLeave = async () => {
    if (!selected) return;
    setBusy(true);
    const res = await chamaApi.leave(selected.id);
    setBusy(false);
    if (!res.ok) {
      toast(res.serverMessage || res.error || 'Could not leave the circle', false);
      return;
    }
    setCircles((rows) => rows.filter((c) => c.id !== selected.id));
    setSelectedId('');
    toast('You left the circle');
  };

  const handleSubmitHash = async () => {
    if (!selected) return;
    const txHash = txHashInput.trim();
    if (!/^[0-9a-fA-F]{64}$/.test(txHash.replace(/^0x/i, ''))) {
      toast('Paste the 64-character transaction hash of your transfer', false);
      return;
    }
    if (!walletAddress) { toast('Connect the wallet you paid from', false); return; }
    setSubmittingHash(true);
    const res = await chamaApi.contribute(selected.id, { fromAddress: walletAddress, txHash });
    setSubmittingHash(false);
    if (!res.ok || !res.data) {
      toast(res.serverMessage || res.error || 'Could not verify that transfer', false);
      return;
    }
    const updated = res.data.chama;
    setCircles((rows) => rows.map((c) => (c.id === updated.id ? updated : c)));
    setTxHashInput('');
    toast(res.data.cycleComplete ? 'Contribution verified — cycle complete, rotation advanced' : 'Contribution verified');
  };

  const sendContribution = () => {
    if (!selected || !selected.currentRecipientAddress) return;
    const qs = new URLSearchParams({
      to: selected.currentRecipientAddress,
      amount: String(selected.contributionMlcns),
      memo: `Chama: ${selected.name}`,
    });
    navigate(`/wallet/send?${qs.toString()}`);
  };

  const copyInvite = async () => {
    if (!selected?.inviteCode) return;
    const ok = await copyText(selected.inviteCode);
    toast(ok ? 'Invite code copied' : 'Could not copy the code', ok);
  };

  const myMember = selected?.members.find((m) => m.isMe) || null;
  const isRecipient = !!(selected && myMember && selected.currentRecipientAddress === myMember.address);
  const myContribution = selected?.cycleContributions.some((c) => c.memberAddress === myMember?.address) || false;
  const isCreator = !!selected?.members.find((m) => m.isCreator && m.isMe);

  return (
    <div>
      <div className="view-head">
        <h1 className="text-gradient">Chamas</h1>
        <span className="sub">Rotating savings circles — members pay the cycle recipient directly on-chain, verified by transaction hash</span>
      </div>

      {error && (
        <div className="wallet-error-card" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <AlertTriangle size={16} style={{ color: 'var(--red)', flexShrink: 0 }} />
          <span style={{ color: 'var(--red)', fontSize: 13, flex: 1 }}>{error}</span>
          <button onClick={() => void load()} className="sec-link-btn" style={{ color: 'var(--red)' }}>Retry</button>
        </div>
      )}

      <div className="chama-grid">
        <div className="chama-col">
          <div className="card chama-panel">
            <div className="chama-panel-head">
              <h2><Users size={15} /> My circles</h2>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setShowCreate((v) => !v)}
              >
                <Plus size={13} /> New circle
              </button>
            </div>

            {showCreate && (
              <div className="chama-form">
                <div className="field">
                  <label htmlFor="chama-name">Circle name</label>
                  <input id="chama-name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="Umoja Savings" maxLength={80} />
                </div>
                <div className="field">
                  <label htmlFor="chama-desc">Description (optional)</label>
                  <input id="chama-desc" className="input" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Monthly savings for school fees" maxLength={200} />
                </div>
                <div className="chama-form-row">
                  <div className="field">
                    <label htmlFor="chama-contribution">Contribution (MALL)</label>
                    <input id="chama-contribution" className="input" type="number" min="0" step="any" value={contribution} onChange={(e) => setContribution(e.target.value)} placeholder="10" />
                  </div>
                  <div className="field">
                    <label htmlFor="chama-cap">Member cap</label>
                    <input id="chama-cap" className="input" type="number" min="2" max="50" value={memberCap} onChange={(e) => setMemberCap(e.target.value)} />
                  </div>
                  <div className="field">
                    <label htmlFor="chama-days">Cycle (days)</label>
                    <input id="chama-days" className="input" type="number" min="1" max="90" value={cycleDays} onChange={(e) => setCycleDays(e.target.value)} />
                  </div>
                </div>
                {!walletAddress && <div className="chama-hint chama-hint--warn"><Wallet size={12} /> Connect a wallet to create a circle.</div>}
                <button type="button" className="btn btn-primary" onClick={() => void handleCreate()} disabled={busy}>
                  {busy ? <Loader2 size={13} className="chama-spin" /> : <Plus size={13} />} Create circle
                </button>
              </div>
            )}

            {loading ? (
              <div className="chama-empty"><Loader2 size={16} className="chama-spin" /> Loading your circles…</div>
            ) : circles.length === 0 ? (
              <div className="chama-empty">
                You are not in a savings circle yet. Create one or join with an invite code.
              </div>
            ) : (
              <ul className="chama-list">
                {circles.map((c) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      className={`chama-list-item${c.id === selectedId ? ' is-active' : ''}`}
                      onClick={() => setSelectedId(c.id)}
                    >
                      <span className="chama-list-title">{c.name}</span>
                      <span className="chama-list-meta">
                        {fmtNum(c.contributionMlcns)} MALL · {c.memberCount}/{c.memberCap} members · <span className={`chama-status chama-status--${c.status}`}>{c.status}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="card chama-panel">
            <div className="chama-panel-head">
              <h2><LogIn size={15} /> Join with an invite code</h2>
            </div>
            <div className="chama-form-row chama-form-row--inline">
              <div className="field" style={{ flex: 1 }}>
                <label htmlFor="chama-invite">Invite code</label>
                <input id="chama-invite" className="input" value={inviteCode} onChange={(e) => { setInviteCode(e.target.value); setPreview(null); }} placeholder="Paste invite code" />
              </div>
              <button type="button" className="btn btn-ghost" onClick={() => void handlePreview()} disabled={previewing}>
                {previewing ? <Loader2 size={13} className="chama-spin" /> : <ArrowRight size={13} />} Preview
              </button>
            </div>
            {preview && (
              <div className="chama-preview">
                <div className="chama-preview-name">{preview.name}</div>
                {preview.description && <div className="chama-preview-desc">{preview.description}</div>}
                <div className="chama-preview-facts">
                  {fmtNum(preview.contributionMlcns)} MALL every {preview.cycleIntervalDays} days · {preview.memberCount}/{preview.memberCap} members · by {preview.creatorName}
                </div>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => (authed ? void handleJoin() : navigate('/auth?mode=login'))}
                  disabled={busy || preview.status !== 'open' || (authed && (!walletAddress || preview.memberCount >= preview.memberCap))}
                >
                  <LogIn size={13} /> {authed ? 'Join this circle' : 'Sign in to join'}
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="chama-col">
          {!selected ? (
            <div className="card chama-panel chama-detail-empty">
              <Receipt size={22} />
              <p>Select a circle to see its rotation, members, and what you owe this cycle.</p>
            </div>
          ) : (
            <div className="card chama-panel">
              <div className="chama-panel-head">
                <h2>{selected.name}</h2>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => void refreshSelected(selected.id)} aria-label="Refresh circle">
                  <RefreshCw size={12} />
                </button>
              </div>
              {selected.description && <p className="chama-desc">{selected.description}</p>}
              <div className="chama-facts">
                <span className={`chip chama-status chama-status--${selected.status}`}>{STATUS_LABEL[selected.status]}</span>
                <span className="chip">{fmtNum(selected.contributionMlcns)} MALL / cycle</span>
                <span className="chip">{selected.cycleIntervalDays}-day cycles</span>
                <span className="chip">{selected.memberCount}/{selected.memberCap} members</span>
              </div>

              {selected.status === 'open' && (
                <div className="chama-invite-row">
                  <div>
                    <div className="tiny muted">Invite code</div>
                    <code className="chama-invite-code">{selected.inviteCode || '—'}</code>
                  </div>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copyInvite()} disabled={!selected.inviteCode}>
                    <Copy size={12} /> Copy code
                  </button>
                </div>
              )}

              <div className="chama-section">
                <h3>Members ({selected.memberCount})</h3>
                <ul className="chama-members">
                  {selected.members.map((m, idx) => (
                    <li key={m.address}>
                      <span className="chama-member-order">{idx + 1}</span>
                      <span className="chama-member-name">
                        {m.name}{m.isMe ? ' (you)' : ''}
                        {m.isCreator && <span className="chama-tag">creator</span>}
                        {selected.status === 'active' && selected.currentRecipientAddress === m.address && <span className="chama-tag chama-tag--gold">receiving now</span>}
                      </span>
                      <span className="chama-member-addr">{shortAddr(m.address)}</span>
                    </li>
                  ))}
                </ul>
              </div>

              {selected.status === 'active' && (
                <div className="chama-section">
                  <h3>Cycle {selected.currentCycle} of {selected.totalCycles}</h3>
                  <div className="chama-cycle-box">
                    <div className="chama-cycle-row">
                      <span className="muted">Recipient this cycle</span>
                      <b>{shortAddr(selected.currentRecipientAddress)}</b>
                    </div>
                    <div className="chama-cycle-row">
                      <span className="muted">Contributions in</span>
                      <b>{selected.paidCount}/{selected.requiredCount}</b>
                    </div>
                    <div className="chama-progress" aria-hidden="true">
                      <div
                        className="chama-progress-fill"
                        style={{ width: `${selected.requiredCount > 0 ? Math.min(100, (selected.paidCount / selected.requiredCount) * 100) : 0}%` }}
                      />
                    </div>
                  </div>

                  {myMember && isRecipient ? (
                    <div className="chama-hint">
                      <CheckCircle2 size={13} /> This cycle pays you — {selected.requiredCount} member{selected.requiredCount === 1 ? '' : 's'} owe you {fmtNum(selected.contributionMlcns)} MALL each.
                    </div>
                  ) : myMember && myContribution ? (
                    <div className="chama-hint">
                      <CheckCircle2 size={13} /> Your contribution for this cycle is verified.
                    </div>
                  ) : myMember ? (
                    <div className="chama-pay">
                      <div className="chama-hint">
                        <Send size={13} /> Send {fmtNum(selected.contributionMlcns)} MALL directly to the recipient, then paste the transaction hash below.
                      </div>
                      <button type="button" className="btn btn-primary" onClick={sendContribution}>
                        <Send size={13} /> Pay {fmtNum(selected.contributionMlcns)} MALL to {shortAddr(selected.currentRecipientAddress)}
                      </button>
                      <div className="chama-form-row chama-form-row--inline">
                        <div className="field" style={{ flex: 1 }}>
                          <label htmlFor="chama-txhash">Transaction hash</label>
                          <input
                            id="chama-txhash"
                            className="input"
                            value={txHashInput}
                            onChange={(e) => setTxHashInput(e.target.value)}
                            placeholder="64-character transaction hash"
                          />
                        </div>
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={() => void handleSubmitHash()}
                          disabled={submittingHash}
                        >
                          {submittingHash ? <Loader2 size={13} className="chama-spin" /> : <CheckCircle2 size={13} />} Verify & submit
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="chama-hint"><Clock3 size={13} /> Contributions are being collected for this cycle.</div>
                  )}

                  {selected.cycleContributions.length > 0 && (
                    <ul className="chama-contribs">
                      {selected.cycleContributions.map((c) => (
                        <li key={c.txHash}>
                          <CheckCircle2 size={12} style={{ color: 'var(--green)' }} />
                          <span>{shortAddr(c.memberAddress)} paid {fmtNum(c.amount)} MALL</span>
                          <button
                            type="button"
                            className="sec-link-btn"
                            onClick={() => navigate(`/receipt/${c.txHash}`)}
                          >
                            receipt
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {selected.status === 'completed' && (
                <div className="chama-hint"><CheckCircle2 size={13} /> Every member has received a payout — this circle is complete.</div>
              )}
              {selected.status === 'cancelled' && (
                <div className="chama-hint"><XCircle size={13} /> This circle was cancelled before it started.</div>
              )}

              <div className="chama-actions">
                {selected.status === 'open' && isCreator && (
                  <>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void handleStart()}
                      disabled={busy || selected.memberCount < 2}
                      title={selected.memberCount < 2 ? 'At least two members are needed to start' : 'Start the rotation'}
                    >
                      <Play size={13} /> Start circle
                    </button>
                    <button type="button" className="btn btn-ghost" onClick={() => void handleCancel()} disabled={busy}>
                      Cancel circle
                    </button>
                    {selected.memberCount < 2 && <span className="tiny muted">Share the invite code — at least 2 members are needed to start.</span>}
                  </>
                )}
                {selected.status === 'open' && !isCreator && (
                  <button type="button" className="btn btn-ghost" onClick={() => void handleLeave()} disabled={busy}>
                    Leave circle
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
