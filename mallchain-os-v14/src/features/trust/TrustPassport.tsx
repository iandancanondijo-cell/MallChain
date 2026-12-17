import { useCallback, useEffect, useState } from 'react';
import {
  ShieldCheck, Share2, Copy, Link2, Ban, Loader2, AlertTriangle, CheckCircle2,
  XCircle, Users, Award, Clock3, Activity, ExternalLink,
} from 'lucide-react';
import { store } from '../../store/store';
import { useStoreVersion, toast } from '../../components/ui';
import {
  trustPassportApi, type OwnTrustPassport, type PublicTrustPassport, type TrustClaims,
} from '../../services/trustPassportApi';
import './TrustPassport.css';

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

function ClaimGrid({ claims }: { claims: TrustClaims }) {
  return (
    <div className="tp-claims">
      <div className="tp-claim">
        <ShieldCheck size={16} />
        <div>
          <div className="tp-claim-label">Identity</div>
          <div className="tp-claim-value">{claims.verifiedKyc ? 'KYC verified' : `KYC level ${claims.kycLevel}`}</div>
        </div>
      </div>
      <div className="tp-claim">
        <Award size={16} />
        <div>
          <div className="tp-claim-label">Badges</div>
          <div className="tp-claim-value">{claims.badgeCount} badge{claims.badgeCount === 1 ? '' : 's'}</div>
        </div>
      </div>
      <div className="tp-claim">
        <Activity size={16} />
        <div>
          <div className="tp-claim-label">Completed tasks</div>
          <div className="tp-claim-value">{claims.tasksCompleted}</div>
        </div>
      </div>
      <div className="tp-claim">
        <Users size={16} />
        <div>
          <div className="tp-claim-label">Proof reviewer</div>
          <div className="tp-claim-value">
            {claims.reviewer
              ? `${claims.reviewer.reputation}/100 reputation · ${claims.reviewer.votes} votes`
              : 'Not a reviewer'}
          </div>
        </div>
      </div>
      <div className="tp-claim">
        <Clock3 size={16} />
        <div>
          <div className="tp-claim-label">Account age</div>
          <div className="tp-claim-value">{claims.accountAgeDays} day{claims.accountAgeDays === 1 ? '' : 's'}</div>
        </div>
      </div>
      <div className="tp-claim">
        {claims.fraudStatusClear
          ? <CheckCircle2 size={16} />
          : <XCircle size={16} />}
        <div>
          <div className="tp-claim-label">Fraud status</div>
          <div className="tp-claim-value">{claims.fraudStatusClear ? 'Clear' : 'Under review'}</div>
        </div>
      </div>
    </div>
  );
}

function ScoreRing({ score, basis }: { score: number; basis: string }) {
  return (
    <div className="tp-score-wrap">
      <div className="tp-score" aria-label={`Trust score ${score} out of 100`}>
        <span className="tp-score-num">{score}</span>
        <span className="tp-score-den">/ 100</span>
      </div>
      <div className="tp-basis">
        <b>Trust score</b>
        <span>{basis}</span>
      </div>
    </div>
  );
}

export default function TrustPassport({ navigate, token }: { navigate: (p: string) => void; token?: string }) {
  useStoreVersion();
  const st = store.state;
  const authed = st.user.authed;

  const [own, setOwn] = useState<OwnTrustPassport | null>(null);
  const [pub, setPub] = useState<PublicTrustPassport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadOwn = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await trustPassportApi.me();
    setLoading(false);
    if (!res.ok || !res.data) {
      setError(res.serverMessage || res.error || 'Failed to load your trust passport');
      return;
    }
    setOwn(res.data);
  }, []);

  const loadPublic = useCallback(async (t: string) => {
    setLoading(true);
    setError(null);
    const res = await trustPassportApi.public(t);
    setLoading(false);
    if (!res.ok || !res.data) {
      setError(res.serverMessage || res.error || 'This trust passport was not found or has been revoked');
      return;
    }
    setPub(res.data.passport);
  }, []);

  useEffect(() => {
    if (token) {
      void loadPublic(token);
      return;
    }
    if (!authed) {
      setLoading(false);
      return;
    }
    void loadOwn();
  }, [token, authed, loadOwn, loadPublic]);

  const sharePath = own?.sharePath || '';
  const shareUrl = sharePath
    ? `${window.location.origin}${window.location.pathname}#${sharePath}`
    : '';

  const createShare = async () => {
    setBusy(true);
    const res = await trustPassportApi.share();
    setBusy(false);
    if (!res.ok || !res.data) {
      toast(res.serverMessage || res.error || 'Could not create a share link', false);
      return;
    }
    setOwn((prev) => (prev ? { ...prev, sharePath: res.data!.sharePath, sharedAt: res.data!.sharedAt } : prev));
    toast('Share link created');
  };

  const revokeShare = async () => {
    setBusy(true);
    const res = await trustPassportApi.revoke();
    setBusy(false);
    if (!res.ok) {
      toast(res.serverMessage || res.error || 'Could not revoke the link', false);
      return;
    }
    setOwn((prev) => (prev ? { ...prev, sharePath: null, sharedAt: null } : prev));
    toast('Share link revoked');
  };

  const copyLink = async () => {
    if (!shareUrl) return;
    const ok = await copyText(shareUrl);
    toast(ok ? 'Share link copied' : 'Could not copy the link', ok);
  };

  if (token) {
    return (
      <div>
        <div className="view-head">
          <h1 className="text-gradient">Trust Passport</h1>
          <span className="sub">A revocable, aggregate-only proof of standing on Mallchain</span>
        </div>
        {loading ? (
          <div className="card tp-panel tp-state"><Loader2 size={18} className="tp-spin" /> Loading passport…</div>
        ) : error || !pub ? (
          <div className="card tp-panel tp-state">
            <AlertTriangle size={20} style={{ color: 'var(--red)' }} />
            <p>{error || 'This trust passport was not found or has been revoked.'}</p>
            <button type="button" className="btn btn-ghost" onClick={() => navigate(authed ? '/trust' : '/landing')}>
              {authed ? 'Open my passport' : 'Go to Mallchain'}
            </button>
          </div>
        ) : (
          <div className="card tp-panel">
            <ScoreRing score={pub.trustScore} basis={pub.scoreBasis} />
            <ClaimGrid claims={pub} />
            <p className="tp-scope">{pub.scope}</p>
            <div className="tp-meta">
              <span>Views: {pub.views}</span>
              {pub.sharedAt && <span>Shared {new Date(pub.sharedAt).toLocaleDateString()}</span>}
            </div>
          </div>
        )}
      </div>
    );
  }

  if (!authed) {
    return (
      <div>
        <div className="view-head">
          <h1 className="text-gradient">Trust Passport</h1>
          <span className="sub">Share a revocable proof of your KYC, badge, work and reviewer standing</span>
        </div>
        <div className="card tp-panel tp-state">
          <Link2 size={20} />
          <p>Sign in to view your trust passport and create a share link.</p>
          <button type="button" className="btn btn-primary" onClick={() => navigate('/auth?mode=login')}>
            Sign in
          </button>
        </div>
      </div>
    );
  }

  return (
    <div>
      <div className="view-head">
        <h1 className="text-gradient">Trust Passport</h1>
        <span className="sub">Share a revocable proof of your KYC, badge, work and reviewer standing — never your name or wallet</span>
      </div>

      {error && (
        <div className="wallet-error-card" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <AlertTriangle size={16} style={{ color: 'var(--red)', flexShrink: 0 }} />
          <span style={{ color: 'var(--red)', fontSize: 13, flex: 1 }}>{error}</span>
          <button type="button" onClick={() => void loadOwn()} className="sec-link-btn" style={{ color: 'var(--red)' }}>Retry</button>
        </div>
      )}

      {loading ? (
        <div className="card tp-panel tp-state"><Loader2 size={18} className="tp-spin" /> Loading your passport…</div>
      ) : own ? (
        <div className="tp-grid">
          <div className="card tp-panel">
            <ScoreRing score={own.claims.trustScore} basis={own.claims.scoreBasis} />
            <ClaimGrid claims={own.claims} />
          </div>
          <div className="card tp-panel">
            <h2 className="tp-title"><Share2 size={15} /> Public share link</h2>
            <p className="tp-copy">
              Anyone with the link sees the aggregate claims only. Rotating or revoking it invalidates the old link immediately.
            </p>
            {shareUrl ? (
              <>
                <div className="tp-link-row">
                  <code className="tp-link">{shareUrl}</code>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copyLink()}>
                    <Copy size={12} /> Copy
                  </button>
                </div>
                <div className="tp-meta">
                  <span>Views: {own.views}</span>
                  {own.sharedAt && <span>Shared {new Date(own.sharedAt).toLocaleDateString()}</span>}
                </div>
                <div className="tp-actions">
                  <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void createShare()}>
                    <Share2 size={12} /> Rotate link
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void revokeShare()}>
                    <Ban size={12} /> Revoke link
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => navigate(`/trust/${sharePath.split('/').pop()}`)}>
                    <ExternalLink size={12} /> Preview
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="tp-copy">No active share link.</p>
                <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void createShare()}>
                  {busy ? <Loader2 size={13} className="tp-spin" /> : <Share2 size={13} />} Create share link
                </button>
              </>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
