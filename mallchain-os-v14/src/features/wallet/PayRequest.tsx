/**
 * #/pay/<token> — the page behind a shared payment request link.
 *
 * Public by design: the payer may not have an account yet. It prints only what
 * the request names — amount, note, requester handle, the address that gets
 * paid — and hands the payer to the ordinary Send flow with the amount and note
 * filled in. Settlement is proven by the Send screen reading the tx back from
 * the chain (callback to POST /token/:token/confirm), never assumed here.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  HandCoins, CheckCircle2, XCircle, Clock3, Wallet, ArrowRight,
  Loader2, Copy, ExternalLink, Shield, RefreshCw, User,
} from 'lucide-react';
import { store } from '../../store/store';
import { useStoreVersion, toast } from '../../components/ui';
import { ThemeToggle } from '../../components/ThemeToggle';
import { paymentRequestsApi, type PaymentRequestView } from '../../services/paymentRequestsApi';
import { rememberAppIntent } from '../../services/appLinks';
import './PayRequest.css';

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

function shortAddress(address: string): string {
  return address.length > 18 ? `${address.slice(0, 10)}…${address.slice(-6)}` : address;
}

export default function PayRequest({ navigate, token }: { navigate: (p: string) => void; token: string }) {
  useStoreVersion();
  const st = store.state;

  const [request, setRequest] = useState<PaymentRequestView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notFound, setNotFound] = useState(false);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    if (!token) {
      setLoading(false);
      setNotFound(true);
      return;
    }
    setLoading(true);
    const result = await paymentRequestsApi.byToken(token);
    setLoading(false);
    if (!result.ok) {
      if (result.code === 404) {
        setNotFound(true);
        return;
      }
      setError(result.serverMessage || result.error || 'Could not load this payment request');
      return;
    }
    setError('');
    setRequest(result.data?.request || null);
  }, [token]);

  useEffect(() => { void load(); }, [load]);

  const guest = !st.user.authed;
  const isRequester = !!request?.requester?.id && request.requester.id === st.user.id;
  const addressedElsewhere = !!(request?.payerId && request.payerId !== st.user.id);
  const walletIsPayee = !!st.wallet.address && st.wallet.address === request?.payTo;
  const open = request?.status === 'open';

  const signIn = () => {
    // Keep the request as the destination: App resumes stashed intents after
    // the password, passkey or registration door closes.
    rememberAppIntent(`/pay/${token}`);
    navigate('/auth?mode=login');
  };

  const startPayment = () => {
    if (!request) return;
    const qs = new URLSearchParams({
      to: request.payTo,
      amount: String(request.amount),
      pr: request.token,
    });
    if (request.memo) qs.set('memo', request.memo);
    navigate(`/wallet/send?${qs.toString()}`);
  };

  const copyLink = async () => {
    const link = `${window.location.origin}${window.location.pathname}#/pay/${token}`;
    const ok = await copyText(link);
    setCopied(ok);
    toast(ok ? 'Link copied' : 'Could not copy the link', ok);
  };

  let body: ReactNode;
  if (loading) {
    body = (
      <div className="pay-card pay-card--state">
        <Loader2 size={22} className="pay-spin" aria-hidden="true" />
        <p>Reading this payment request…</p>
      </div>
    );
  } else if (notFound) {
    body = (
      <div className="pay-card pay-card--state">
        <XCircle size={26} style={{ color: 'var(--red-2)' }} aria-hidden="true" />
        <h1>This request does not exist</h1>
        <p>The link may have been mistyped, or the request it named has been removed.</p>
        <button type="button" className="btn btn-ghost" onClick={() => navigate(guest ? '/landing' : '/wallet')}>
          {guest ? 'Go to Mallchain' : 'Back to Wallet'}
        </button>
      </div>
    );
  } else if (error) {
    body = (
      <div className="pay-card pay-card--state">
        <XCircle size={26} style={{ color: 'var(--red-2)' }} aria-hidden="true" />
        <h1>Could not load the request</h1>
        <p>{error}</p>
        <button type="button" className="btn btn-ghost" onClick={() => void load()}>
          <RefreshCw size={13} style={{ marginRight: 6 }} /> Try again
        </button>
      </div>
    );
  } else if (request) {
    const requesterName = request.requester?.username
      ? `@${request.requester.username}`
      : (request.requester?.name || 'A Mallchain user');
    const requesterHandle = request.requester?.username && request.requester.username !== request.requester.name
      ? `@${request.requester.username}`
      : null;

    if (request.status === 'paid') {
      body = (
        <div className="pay-card">
          <div className="pay-state-icon pay-state-icon--paid">
            <CheckCircle2 size={26} aria-hidden="true" />
          </div>
          <h1 className="pay-title">This request is paid</h1>
          <div className="pay-amount">{request.amount} MALL</div>
          {request.memo && <p className="pay-memo">“{request.memo}”</p>}
          <p className="pay-copy">
            {requesterName} received the payment{request.paidAt ? ` on ${new Date(request.paidAt).toLocaleString()}` : ''}.
            A request settles once, so this link can no longer be paid again.
          </p>
          {request.paidTxHash && (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => navigate(`/receipt/${request.paidTxHash}`)}
            >
              <ExternalLink size={13} style={{ marginRight: 6 }} /> View the receipt
            </button>
          )}
        </div>
      );
    } else if (request.status === 'cancelled' || request.status === 'expired') {
      body = (
        <div className="pay-card">
          <div className="pay-state-icon pay-state-icon--closed">
            <Clock3 size={26} aria-hidden="true" />
          </div>
          <h1 className="pay-title">
            {request.status === 'cancelled' ? 'This request was cancelled' : 'This request has expired'}
          </h1>
          <div className="pay-amount pay-amount--muted">{request.amount} MALL</div>
          {request.memo && <p className="pay-memo">“{request.memo}”</p>}
          <p className="pay-copy">
            {requesterName} asked for this amount, but the link is no longer payable.
            Ask them for a fresh link if you still owe it.
          </p>
        </div>
      );
    } else {
      body = (
        <div className="pay-card">
          <div className="pay-state-icon">
            <HandCoins size={26} aria-hidden="true" />
          </div>
          <p className="pay-kicker">Payment request</p>
          <h1 className="pay-title">{requesterName} is asking for</h1>
          <div className="pay-amount">{request.amount} MALL</div>
          {request.memo && <p className="pay-memo">“{request.memo}”</p>}

          <div className="pay-facts">
            <div className="pay-fact">
              <span className="pay-fact-label"><User size={12} /> Requested by</span>
              <span className="pay-fact-value">
                {requesterName}{requesterHandle ? ` · ${requesterHandle}` : ''}
              </span>
            </div>
            <div className="pay-fact">
              <span className="pay-fact-label"><Wallet size={12} /> Pays to</span>
              <span className="pay-fact-value mono" title={request.payTo}>{shortAddress(request.payTo)}</span>
            </div>
            <div className="pay-fact">
              <span className="pay-fact-label"><CalendarIcon /> Expires</span>
              <span className="pay-fact-value">{new Date(request.expiresAt).toLocaleDateString()}</span>
            </div>
          </div>

          <div className="pay-hint">
            <Shield size={13} aria-hidden="true" />
            <span>
              Settlement is verified against the chain: the payment must be a MALL transfer from
              your wallet to the address above, for at least this amount, mined after the request
              was created. One transfer settles one request.
            </span>
          </div>

          {guest && (
            <div className="pay-actions">
              <button type="button" className="btn btn-primary btn-block" onClick={signIn}>
                Sign in to pay <ArrowRight size={14} style={{ marginLeft: 4 }} />
              </button>
              <p className="pay-foot">
                No account yet? <a href="#/auth?mode=register" onClick={(e) => { e.preventDefault(); rememberAppIntent(`/pay/${token}`); navigate('/auth?mode=register'); }}>Create one</a> — your wallet moves the money either way.
              </p>
            </div>
          )}

          {!guest && isRequester && (
            <div className="pay-actions">
              <div className="pay-note">This is your own request. Share the link instead of paying it.</div>
              <button type="button" className="btn btn-primary" onClick={() => void copyLink()}>
                <Copy size={13} style={{ marginRight: 6 }} /> {copied ? 'Link copied' : 'Copy request link'}
              </button>
            </div>
          )}

          {!guest && !isRequester && addressedElsewhere && (
            <div className="pay-actions">
              <div className="pay-note">
                This request was addressed to someone else, so it can only be settled by them.
              </div>
            </div>
          )}

          {!guest && !isRequester && !addressedElsewhere && (
            <div className="pay-actions">
              {walletIsPayee ? (
                <div className="pay-note">
                  This request pays your own wallet — paying it would move nothing.
                </div>
              ) : !st.wallet.address ? (
                <>
                  <div className="pay-note">
                    <Wallet size={13} style={{ marginRight: 6, verticalAlign: -2 }} />
                    This device holds no wallet yet. Connect or create one to pay this request.
                  </div>
                  <button type="button" className="btn btn-primary btn-block" onClick={() => navigate('/wallet/connect')}>
                    Connect wallet <ArrowRight size={14} style={{ marginLeft: 4 }} />
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className="btn btn-primary btn-block" onClick={startPayment}>
                    Continue to payment <ArrowRight size={14} style={{ marginLeft: 4 }} />
                  </button>
                  <p className="pay-foot">
                    Opens the Send screen with the amount and note filled in — you still review and
                    authorize the transfer.
                  </p>
                </>
              )}
            </div>
          )}

          {!guest && open && (
            <button type="button" className="btn btn-ghost btn-sm pay-refresh" onClick={() => void load()}>
              <RefreshCw size={12} style={{ marginRight: 4 }} /> Refresh status
            </button>
          )}
        </div>
      );
    }
  } else {
    body = null;
  }

  return (
    <div className={'pay-page' + (guest ? ' public-folio' : '')}>
      {guest && (
        <header className="public-folio-header">
          <div className="public-folio-header-inner">
            <a className="public-folio-brand" href="#/landing" aria-label="Mallchain home">
              <img src="/mallchain.svg" alt="" width={30} height={30} />
              <span>Mallchain</span>
            </a>
            <div className="public-folio-top-nav">
              <ThemeToggle />
              <a className="btn btn-ghost public-folio-account" href="#/auth?mode=login">Sign in</a>
            </div>
          </div>
        </header>
      )}
      <main className="pay-main">{body}</main>
    </div>
  );
}

/** Small inline calendar so the page does not pull another icon family. */
function CalendarIcon() {
  return <Clock3 size={12} />;
}
