import { useCallback, useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import { useStoreVersion, fmtNum, toast } from '../../components/ui';
import { referralsApi, type ReferralHistoryItem, type ReferralStats } from '../../services/referralsApi';
import { appLink } from '../../services/appLinks';
import { useWalletGate } from '../wallet/walletGate';
import WalletGateNotice from '../wallet/WalletGateNotice';
import { Users, Gift, Copy, Share2, Sparkles, AlertTriangle, TrendingUp } from 'lucide-react';

/** Referrals — growth/social glassmorphism layout with real invite code + claimable commission. */
export default function Referrals() {
  useStoreVersion();

  const [stats, setStats] = useState<ReferralStats | null>(null);
  const [history, setHistory] = useState<ReferralHistoryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [claiming, setClaiming] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);

  // The code is earned by connecting a wallet, and a wallet is gated behind
  // verification — so this page needs the same verdict every other door uses,
  // not a guess. It is the reason shown when `stats.code` comes back null.
  const { gate, refresh } = useWalletGate();

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [res, historyRes] = await Promise.all([referralsApi.get(), referralsApi.getHistory()]);
    if (res.ok && res.data) setStats(res.data);
    else setError(res.error || 'Failed to load referral stats');
    if (historyRes.ok && historyRes.data) setHistory(historyRes.data);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  // Null is the server saying "this account has no code yet", and it is the only
  // honest answer before a wallet is connected. Copying a null used to build
  // `#/auth?ref=null` — an invite link that silently referred nobody.
  const code = stats?.code ?? null;

  // One link, three uses (QR, copy, share) so they can never disagree. `?ref=`
  // is what the sign-up page already reads: it switches to the Register tab and
  // writes the code into the referral field, so scanning is enough — the person
  // only fills their own details and confirms age and terms. The link names the
  // public app host, so a code printed here scans open on any phone.
  const inviteLink = useMemo(() => {
    if (!code) return '';
    return appLink('auth', { ref: code });
  }, [code]);

  useEffect(() => {
    if (!inviteLink) { setQrDataUrl(null); return; }
    let cancelled = false;
    QRCode.toDataURL(inviteLink, { width: 200, margin: 1 })
      .then((url) => { if (!cancelled) setQrDataUrl(url); })
      .catch((err) => console.error('[Referrals] Failed to generate invite QR:', err));
    return () => { cancelled = true; };
  }, [inviteLink]);

  const copyCode = async () => {
    if (!inviteLink) return;
    try {
      await navigator.clipboard.writeText(inviteLink);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = inviteLink;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('Referral link copied');
  };

  // Scanning face to face is the common case, and on a phone the share sheet is
  // how a QR becomes a WhatsApp or Messages invite without a screenshot.
  const shareInvite = async () => {
    if (!inviteLink || !code) return;
    if (navigator.share) {
      try {
        await navigator.share({
          title: 'Join me on Mallchain',
          text: `Sign up with my referral code ${code}.`,
          url: inviteLink,
        });
        return;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
      }
    }
    await copyCode();
  };

  const claim = async () => {
    setClaiming(true);
    const res = await referralsApi.claim();
    setClaiming(false);
    if (res.ok && res.data) {
      toast(res.data.message);
      load();
    } else {
      toast(res.error || 'Nothing to claim', false);
    }
  };

  const claimable = stats ? stats.earned - stats.claimed : 0;

  return (
    <div>
      <div className="view-head">
        <h1 className="text-gradient">Referrals</h1>
        <span className="sub">Earn 10 MLPTS for every friend who signs up with your code and completes KYC verification</span>
      </div>

      {error && (
        <div className="wallet-error-card" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <AlertTriangle size={16} style={{ color: 'var(--red)', flexShrink: 0 }} />
          <span style={{ color: 'var(--red)', fontSize: 13, flex: 1 }}>{error}</span>
          <button onClick={load} className="sec-link-btn" style={{ color: 'var(--red)' }}>Retry</button>
        </div>
      )}

      {/* Hero panel */}
      <div className="wallet-hero">
        <div className="wallet-hero-left">
          <div className="wallet-hero-label">Your referral code</div>
          <div className="wallet-hero-balance">
            <div className="wallet-hero-num" style={{ fontFamily: 'var(--font-mono)', letterSpacing: '2px' }}>
              {loading ? '—' : code}
            </div>
          </div>
          <div className="wallet-hero-meta">
            <span className="chip"><Users size={12} style={{ marginRight: 4 }} />{loading ? '—' : stats?.count ?? 0} referrals</span>
            <span className="chip"><TrendingUp size={12} style={{ marginRight: 4 }} />{loading ? '—' : fmtNum(stats?.earned ?? 0)} MLPTS earned</span>
            <button className="btn btn-ghost btn-sm" onClick={copyCode} disabled={!code} style={{ marginLeft: 'auto' }} title={code ? 'Copy your invite link' : 'Connect a wallet to get your code'}>
              <Copy size={12} /> Copy invite link
            </button>
          </div>
        </div>
        <div className="wallet-hero-right" style={{ justifyContent: 'center' }}>
          {code ? (
            <div style={{ textAlign: 'center', padding: '4px 0' }}>
              <div style={{ display: 'inline-block', padding: 8, background: '#fff', borderRadius: 12, lineHeight: 0 }}>
                {qrDataUrl ? (
                  <img
                    src={qrDataUrl}
                    alt={`Invite QR for referral code ${code}`}
                    width={184}
                    height={184}
                    style={{ borderRadius: 6 }}
                  />
                ) : (
                  <div style={{ width: 184, height: 184, opacity: 0.35 }} />
                )}
              </div>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--txt-2)', marginTop: 8 }}>Scan to join with your code</div>
              <div style={{ fontSize: 11, color: 'var(--txt-3)', marginTop: 2 }}>
                It opens sign-up on the Register tab with <span className="mono">{code}</span> already filled in
              </div>
              <button className="btn btn-ghost btn-sm" onClick={shareInvite} style={{ marginTop: 8, gap: 6, display: 'inline-flex', alignItems: 'center' }}>
                <Share2 size={12} /> Share invite
              </button>
            </div>
          ) : (
            <div style={{ textAlign: 'center', padding: '12px 0' }}>
              <Gift size={36} style={{ color: 'rgb(var(--section-accent-rgb))', marginBottom: 8 }} />
              <div style={{ fontSize: 12, color: 'var(--txt-3)' }}>10 MLPTS per referral</div>
              <div style={{ fontSize: 11, color: 'var(--txt-3)', marginTop: 2 }}>Credited once their KYC is verified</div>
            </div>
          )}
        </div>
      </div>

      {/* The unearned-code state: what it means, and the one step that changes it. */}
      {!loading && !code && !error && (
        <div className="card" style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
          <Gift size={18} style={{ color: 'var(--txt-3)', flexShrink: 0, marginTop: 2 }} />
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--txt-2)', marginBottom: 4 }}>No code yet</div>
            <div className="tiny" style={{ color: 'var(--txt-3)' }}>
              A referral code is issued the moment this account connects a wallet, because commissions are claimed into
              your Mallpoints balance and that needs a wallet. Until then there is nothing to share, and this page says
              so instead of showing a code that would credit nobody.
            </div>
            {!gate.allowed && (
              <div style={{ marginTop: 10 }}>
                <WalletGateNotice gate={gate} onRetry={refresh} />
              </div>
            )}
            {gate.allowed && stats?.walletConnected !== true && (
              <a className="btn btn-primary btn-sm" href="#/wallet/connect" style={{ marginTop: 10 }}>Connect a wallet</a>
            )}
            {gate.allowed && stats?.walletConnected === true && (
              <button className="btn btn-ghost btn-sm" onClick={() => { refresh(); load(); }} style={{ marginTop: 10 }}>
                Wallet is connected — check again
              </button>
            )}
          </div>
        </div>
      )}

      {/* Stat cards */}
      <div className="stat-grid stagger">
        <div className="card card-glow bg-gradient-card" style={{ display: 'flex', alignItems: 'center', gap: 14, padding: 16 }}>
          <div style={{ width: 40, height: 40, borderRadius: 12, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(var(--section-accent-rgb),0.12)', color: 'rgb(var(--section-accent-rgb))' }}>
            <Users size={20} />
          </div>
          <div>
            <div className="card-label">Referrals</div>
            <div className="card-value">{loading ? '—' : stats?.count ?? 0}</div>
            <div className="card-sub">friends who joined and verified KYC</div>
          </div>
        </div>
        <div className="card card-glow bg-gradient-card" style={{ display: 'flex', alignItems: 'center', gap: 14, padding: 16 }}>
          <div style={{ width: 40, height: 40, borderRadius: 12, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(34,197,94,0.12)', color: 'var(--green-2)' }}>
            <TrendingUp size={20} />
          </div>
          <div>
            <div className="card-label">Total earned</div>
            <div className="card-value" style={{ color: 'var(--green-2)' }}>{loading ? '—' : fmtNum(stats?.earned ?? 0)} <span className="unit">MLPTS</span></div>
            <div className="card-sub">lifetime commission</div>
          </div>
        </div>
        <div className="card card-glow bg-gradient-card card-hover" style={{ display: 'flex', alignItems: 'center', gap: 14, padding: 16 }}>
          <div style={{ width: 40, height: 40, borderRadius: 12, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(var(--section-accent-rgb),0.10)', color: 'rgb(var(--section-accent-rgb))' }}>
            <Sparkles size={20} />
          </div>
          <div>
            <div className="card-label">Claimable</div>
            <div className="card-value" style={{ color: 'rgb(var(--section-accent-rgb))' }}>{loading ? '—' : fmtNum(claimable)} <span className="unit">MLPTS</span></div>
            <div className="card-sub">
              <button className="btn btn-primary btn-sm" onClick={claim} disabled={claiming || claimable <= 0}>
                {claiming && <span className="spin" />} Claim commission
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="card card-glow bg-gradient-card" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <Gift size={18} style={{ color: 'rgb(var(--section-accent-rgb))', flexShrink: 0 }} />
        <div className="tiny" style={{ color: 'var(--txt-2)' }}>
          Scanning the QR (or opening the copied link) takes a new person straight to sign-up with your code attached, so
          there is nothing for them to type twice. They confirm they are 18 and accept the terms, then verify their
          identity — and once that verification passes, 10 MLPTS is credited to you, exactly once per person. Claim moves
          it into your Mallpoints balance; a connected wallet is required to claim.
        </div>
      </div>

      <div className="card card-glow bg-gradient-card" style={{ marginTop: 16 }}>
        <div className="card-label" style={{ marginBottom: 10 }}>Referral history</div>
        {loading ? (
          <div className="tiny" style={{ color: 'var(--txt-3)' }}>Loading…</div>
        ) : history.length === 0 ? (
          <div className="tiny" style={{ color: 'var(--txt-3)' }}>
            No one has signed up with your code yet. Once a referred account verifies, it will appear here.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {history.map((item) => (
              <div
                key={item.id}
                style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '8px 0', borderBottom: '1px solid var(--border)' }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--txt-1)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {item.username || 'Mallchain user'}
                  </div>
                  <div className="tiny" style={{ color: 'var(--txt-3)' }}>
                    {item.joinedAt ? new Date(item.joinedAt).toLocaleDateString() : '—'}
                  </div>
                </div>
                <span
                  className="chip"
                  style={{
                    color: item.status === 'rewarded' ? 'var(--green-2)' : 'var(--txt-3)',
                    flexShrink: 0,
                  }}
                >
                  {item.status === 'rewarded' ? `+${fmtNum(item.reward)} ${item.currency}` : 'Pending KYC'}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
