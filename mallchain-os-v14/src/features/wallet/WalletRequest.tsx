/**
 * #/wallet/request — ask someone for a specific amount of MALL.
 *
 * The form mints a request on the server; the share card below it prints the
 * `#/pay/<token>` link and its QR. Nothing is custodied here: the payer settles
 * through the ordinary Send flow and the backend proves the transfer by reading
 * that tx back from the chain.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  HandCoins, Copy, Share2, CheckCircle2, Clock3, XCircle, ExternalLink,
  Loader2, Coins, CalendarDays, RefreshCw, User, Link2, Wallet,
} from 'lucide-react';
import { store } from '../../store/store';
import { useStoreVersion, toast } from '../../components/ui';
import { paymentRequestsApi, type PaymentRequestView } from '../../services/paymentRequestsApi';
import { appLink } from '../../services/appLinks';
import './WalletRequest.css';

const EXPIRY_OPTIONS = [1, 3, 7, 14, 30];

function statusLabel(status: PaymentRequestView['status']): string {
  if (status === 'paid') return 'Paid';
  if (status === 'cancelled') return 'Cancelled';
  if (status === 'expired') return 'Expired';
  return 'Waiting';
}

function statusIcon(status: PaymentRequestView['status']) {
  if (status === 'paid') return <CheckCircle2 size={12} />;
  if (status === 'cancelled' || status === 'expired') return <XCircle size={12} />;
  return <Clock3 size={12} />;
}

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

export default function WalletRequest({ navigate }: { navigate: (p: string) => void }) {
  useStoreVersion();
  const st = store.state;

  const [amount, setAmount] = useState('');
  const [memo, setMemo] = useState('');
  const [payerUsername, setPayerUsername] = useState('');
  const [expiresInDays, setExpiresInDays] = useState(7);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [walletRequired, setWalletRequired] = useState(false);
  const [created, setCreated] = useState<PaymentRequestView | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const [sent, setSent] = useState<PaymentRequestView[]>([]);
  const [received, setReceived] = useState<PaymentRequestView[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [cancelling, setCancelling] = useState<string | null>(null);

  const shareLink = useMemo(
    () => (created ? appLink(`pay/${created.token}`) : ''),
    [created],
  );
  const shareLinkRef = useRef(shareLink);
  shareLinkRef.current = shareLink;

  const loadList = useCallback(async () => {
    const result = await paymentRequestsApi.mine();
    setListLoading(false);
    if (!result.ok) {
      setListError(result.serverMessage || result.error || 'Could not load your payment requests');
      return;
    }
    setListError('');
    setSent(result.data?.sent || []);
    setReceived(result.data?.received || []);
  }, []);

  useEffect(() => { void loadList(); }, [loadList]);

  useEffect(() => {
    if (!shareLink) { setQrDataUrl(null); return; }
    let cancelled = false;
    QRCode.toDataURL(shareLink, { width: 200, margin: 1 })
      .then((url) => { if (!cancelled) setQrDataUrl(url); })
      .catch(() => { if (!cancelled) setQrDataUrl(null); });
    return () => { cancelled = true; };
  }, [shareLink]);

  const create = async () => {
    setError('');
    setWalletRequired(false);
    const value = parseFloat(amount);
    if (!Number.isFinite(value) || value <= 0) {
      setError('Enter the amount you want to receive.');
      return;
    }
    if (Math.abs(Math.round(value * 1e6) - value * 1e6) > 1e-6) {
      setError('Amount supports at most 6 decimal places.');
      return;
    }
    setCreating(true);
    const result = await paymentRequestsApi.create({
      amount: value,
      memo: memo.trim() || undefined,
      payerUsername: payerUsername.trim().replace(/^@/, '') || undefined,
      expiresInDays,
    });
    setCreating(false);
    if (!result.ok) {
      if (result.error === 'wallet_required') {
        setWalletRequired(true);
        setError(result.serverMessage || 'Link a Mallchain wallet before requesting money.');
        return;
      }
      setError(result.serverMessage || result.error || 'Could not create the request');
      return;
    }
    const request = result.data?.request || null;
    setCreated(request);
    setAmount('');
    setMemo('');
    setPayerUsername('');
    setCopied(false);
    toast('Payment request created — share the link');
    void loadList();
  };

  const copyLink = async () => {
    if (!shareLinkRef.current) return;
    const ok = await copyText(shareLinkRef.current);
    setCopied(ok);
    toast(ok ? 'Link copied' : 'Could not copy — select the link and copy it', ok);
  };

  const share = async () => {
    if (!shareLinkRef.current || !created) return;
    const requesterLabel = created.requester?.username
      ? `@${created.requester.username}`
      : (created.requester?.name || 'Someone');
    const text = `${requesterLabel} requested ${created.amount} MALL on Mallchain${created.memo ? ` — "${created.memo}"` : ''}`;
    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: 'Mallchain payment request', text, url: shareLinkRef.current });
        return;
      } catch {
        /* user cancelled — fall through to copy */
      }
    }
    await copyLink();
  };

  const cancelRequest = async (token: string) => {
    if (cancelling) return;
    setCancelling(token);
    const result = await paymentRequestsApi.cancel(token);
    setCancelling(null);
    if (!result.ok) {
      toast(result.serverMessage || result.error || 'Could not cancel the request', false);
      return;
    }
    toast('Request cancelled');
    setCreated((prev) => (prev && prev.token === token ? result.data?.request || prev : prev));
    void loadList();
  };

  const signedWallet = st.wallet.address;

  const renderRow = (request: PaymentRequestView, mode: 'sent' | 'received') => {
    const open = request.status === 'open';
    const link = appLink(`pay/${request.token}`);
    return (
      <div className="pr-row" key={request.token}>
        <div className="pr-row-main">
          <div className="pr-row-title">
            <strong>{request.amount} MALL</strong>
            <span className={`pr-status pr-status--${request.status}`}>
              {statusIcon(request.status)} {statusLabel(request.status)}
            </span>
          </div>
          <div className="pr-row-sub">
            {mode === 'sent'
              ? (request.payerId ? 'Addressed to one payer' : 'Open to anyone with the link')
              : `From ${request.requester?.username ? `@${request.requester.username}` : (request.requester?.name || 'a Mallchain user')}`}
            {request.memo ? ` — "${request.memo}"` : ''}
          </div>
          <div className="pr-row-meta">
            <span>Created {new Date(request.createdAt).toLocaleDateString()}</span>
            <span>{open ? `Expires ${new Date(request.expiresAt).toLocaleDateString()}` : (request.paidAt ? `Paid ${new Date(request.paidAt).toLocaleDateString()}` : `Ended ${new Date(request.expiresAt).toLocaleDateString()}`)}</span>
          </div>
        </div>
        <div className="pr-row-actions">
          {mode === 'sent' && open && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copyText(link).then((ok) => toast(ok ? 'Link copied' : 'Could not copy', ok))}>
              <Copy size={12} style={{ marginRight: 4 }} /> Copy link
            </button>
          )}
          {mode === 'sent' && open && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={cancelling === request.token}
              onClick={() => void cancelRequest(request.token)}
            >
              {cancelling === request.token ? <Loader2 size={12} className="pr-spin" /> : <XCircle size={12} style={{ marginRight: 4 }} />}
              Cancel
            </button>
          )}
          {mode === 'received' && open && (
            <button type="button" className="btn btn-primary btn-sm" onClick={() => navigate(`/pay/${request.token}`)}>
              Pay
            </button>
          )}
          {request.status === 'paid' && request.paidTxHash && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => navigate(`/explorer?tx=${request.paidTxHash}`)}>
              <ExternalLink size={12} style={{ marginRight: 4 }} /> View tx
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="wo-page">
      <div className="wo-hero">
        <div className="wo-hero-icon" style={{ background: 'rgba(250, 204, 21, 0.12)' }}>
          <HandCoins size={24} style={{ color: 'var(--gold)' }} />
        </div>
        <div className="wo-hero-body">
          <h1 className="wo-hero-title text-gradient">Request MALL</h1>
          <div className="wo-hero-sub">Share a link that names the amount and the address that gets paid</div>
        </div>
      </div>

      <div className="wo-card">
        <div className="field">
          <label htmlFor="pr-amount">
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Coins size={13} style={{ color: 'var(--txt-3)' }} />
              Amount (MALL)
            </span>
          </label>
          <input
            id="pr-amount"
            className="input"
            type="number"
            inputMode="decimal"
            min={0}
            step="any"
            placeholder="0.00"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </div>

        <div className="field">
          <label htmlFor="pr-memo">
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Link2 size={13} style={{ color: 'var(--txt-3)' }} />
              What is it for? (optional)
            </span>
          </label>
          <input
            id="pr-memo"
            className="input"
            type="text"
            maxLength={140}
            placeholder="Dinner split, design work, airtime…"
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
          />
        </div>

        <div className="field">
          <label htmlFor="pr-payer">
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <User size={13} style={{ color: 'var(--txt-3)' }} />
              Address it to one person (optional)
            </span>
          </label>
          <input
            id="pr-payer"
            className="input"
            type="text"
            placeholder="@username — leave empty for anyone with the link"
            value={payerUsername}
            onChange={(e) => setPayerUsername(e.target.value)}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
          />
        </div>

        <div className="field">
          <label htmlFor="pr-expiry">
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <CalendarDays size={13} style={{ color: 'var(--txt-3)' }} />
              Expires after
            </span>
          </label>
          <select
            id="pr-expiry"
            className="input"
            value={expiresInDays}
            onChange={(e) => setExpiresInDays(Number(e.target.value))}
          >
            {EXPIRY_OPTIONS.map((days) => (
              <option key={days} value={days}>{days} day{days === 1 ? '' : 's'}</option>
            ))}
          </select>
        </div>

        {!signedWallet && (
          <div className="wo-info wo-info--tip" style={{ marginBottom: 12 }}>
            <Wallet size={14} className="wo-info-icon" />
            <span>
              This device holds no wallet. You can create a request once this account has a linked wallet —
              the link has to name the address that gets paid.
            </span>
          </div>
        )}

        {walletRequired && (
          <div className="wo-info wo-info--error" style={{ marginBottom: 12 }}>
            <Wallet size={14} className="wo-info-icon" />
            <span>
              {error}{' '}
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => navigate('/wallet/connect')}>
                Connect wallet
              </button>
            </span>
          </div>
        )}

        {error && !walletRequired && (
          <div className="wo-info wo-info--error" style={{ marginBottom: 12 }}>
            <XCircle size={14} className="wo-info-icon" />
            <span>{error}</span>
          </div>
        )}

        <div className="wo-actions">
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => navigate('/wallet')}
          >
            Back to Wallet
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={creating}
            onClick={() => void create()}
          >
            {creating && <Loader2 size={14} className="pr-spin" style={{ marginRight: 6 }} />}
            <HandCoins size={14} style={{ marginRight: 6 }} /> Create request
          </button>
        </div>
      </div>

      {created && (
        <div className="wo-card" style={{ marginTop: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
            <CheckCircle2 size={16} style={{ color: 'var(--green-2)' }} />
            <h2 style={{ fontSize: 16, fontWeight: 700 }}>Share this request</h2>
          </div>
          <div className="pr-share">
            {qrDataUrl && (
              <img className="pr-share-qr" src={qrDataUrl} alt={`QR code for the ${created.amount} MALL payment request`} width={200} height={200} />
            )}
            <div className="pr-share-body">
              <div className="pr-share-amount">{created.amount} MALL</div>
              {created.memo && <div className="pr-share-memo">“{created.memo}”</div>}
              <div className="pr-share-link mono">{shareLink}</div>
              <div className="pr-share-note">
                The link stays valid until {new Date(created.expiresAt).toLocaleDateString()}, or until it is paid once.
              </div>
              <div className="pr-share-actions">
                <button type="button" className="btn btn-primary btn-sm" onClick={() => void copyLink()}>
                  <Copy size={13} style={{ marginRight: 4 }} /> {copied ? 'Copied' : 'Copy link'}
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => void share()}>
                  <Share2 size={13} style={{ marginRight: 4 }} /> Share
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => navigate(`/pay/${created.token}`)}>
                  <ExternalLink size={13} style={{ marginRight: 4 }} /> Open link
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <div className="pr-section-head">
        <h2>Requests I sent</h2>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void loadList()} disabled={listLoading}>
          {listLoading ? <Loader2 size={12} className="pr-spin" /> : <RefreshCw size={12} style={{ marginRight: 4 }} />}
          Refresh
        </button>
      </div>
      {listError && (
        <div className="wo-info wo-info--error" style={{ marginBottom: 12 }}>
          <XCircle size={14} className="wo-info-icon" />
          <span>{listError}</span>
        </div>
      )}
      <div className="pr-list">
        {listLoading ? (
          <div className="pr-empty"><Loader2 size={16} className="pr-spin" /> Loading…</div>
        ) : sent.length === 0 ? (
          <div className="pr-empty">No requests sent yet — the first one appears here with its link.</div>
        ) : sent.map((row) => renderRow(row, 'sent'))}
      </div>

      <div className="pr-section-head">
        <h2>Requests for me</h2>
      </div>
      <div className="pr-list">
        {listLoading ? (
          <div className="pr-empty"><Loader2 size={16} className="pr-spin" /> Loading…</div>
        ) : received.length === 0 ? (
          <div className="pr-empty">Nothing addressed to you right now.</div>
        ) : received.map((row) => renderRow(row, 'received'))}
      </div>
    </div>
  );
}
