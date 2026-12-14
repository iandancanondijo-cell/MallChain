import { useEffect, useRef, useState } from 'react';
import { CreditCard, Phone, Coins, CheckCircle2, Loader2, Smartphone, AlertTriangle, Lock, ArrowRight, Banknote } from 'lucide-react';
import { store } from '../../store/store';
import { useStoreVersion, toast } from '../../components/ui';
import { buyApi, type BuyConfig, type PaymentStatus } from '../../services/buyApi';
import { normalizeBuyPriceKes } from '../../services/marketPrice';
import { useLivePrice } from '../../hooks/useLivePrice';

type Step = 'form' | 'awaiting_payment' | 'stalled' | 'crediting' | 'credit_failed' | 'done';

const STEP_META: { label: string; icon: typeof CreditCard }[] = [
  { label: 'Details', icon: CreditCard },
  { label: 'Pay', icon: Smartphone },
  { label: 'Credit', icon: Loader2 },
  { label: 'Done', icon: CheckCircle2 },
];

const STEP_INDEX: Record<Step, number> = { form: 0, awaiting_payment: 1, stalled: 1, crediting: 2, credit_failed: 2, done: 3 };

// Safaricom never calls back when a prompt is left unanswered, so a quote can
// sit in `payment_initiated` forever. Stop polling before the buyer thinks the
// push is simply slow.
const STALL_SECONDS = 120;
const POLL_MS = 3000;

/** Buy Mallcoin with real money via M-Pesa STK push (real API: reserve -> STK -> poll -> on-chain credit). */
export default function WalletBuy({ navigate }: { navigate: (p: string) => void }) {
  useStoreVersion();
  const st = store.state;
  // Purchases credit the account-linked wallet after M-Pesa confirmation.
  // The destination comes from account state, never from a stale local
  // "linked" flag — but funding a wallet this device cannot sign for only
  // moves money to a key it does not hold, so read-only sessions are refused
  // below instead of being shown a working form.
  const address = store.getServerLinkedAddress();
  const canSign = store.hasLocalWalletKeys();

  const [config, setConfig] = useState<BuyConfig | null>(null);
  const [amount, setAmount] = useState('100');
  const [fiat, setFiat] = useState('0');
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<Step>('form');
  const [quote, setQuote] = useState<PaymentStatus | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(STALL_SECONDS);
  const [stallNote, setStallNote] = useState('');
  // The paid-but-uncredited quote. A credit failure must never send the buyer
  // back to the form — a fresh form submission reserves a NEW quote and would
  // take the payment a second time. Retry always targets this same quote.
  const [activeCredit, setActiveCredit] = useState<{ quoteId: string; paymentId: string } | null>(null);
  const [creditFailNote, setCreditFailNote] = useState('');
  const pollRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);

  const stopPolling = () => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = undefined;
    }
  };

  // /buy/config is authoritative for a purchase. The shared live feed can
  // supply an honest preview while config loads, but only an explicitly
  // on-chain config quote may enable the financial action.
  const { buyKes, loading: priceLoading, error: priceError, estimating: priceEstimating } = useLivePrice();
  const configuredBuyRateKes = config?.rates && !config.rates.fallback && config.rates.source === 'onchain'
    ? normalizeBuyPriceKes(config.rates.buyPriceKes)
    : null;
  const liveBuyRateKes = !priceLoading && !priceError && !priceEstimating ? buyKes : null;
  const buyRateKes = configuredBuyRateKes ?? liveBuyRateKes;
  const purchaseRateVerified = configuredBuyRateKes !== null;
  const directBuyLocked = config?.directBuy?.locked ?? false;

  useEffect(() => {
    buyApi.getConfig().then((r) => {
      if (r.ok && r.data) setConfig(r.data);
    });
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Recompute the fiat preview whenever the live/configured rate or the amount
  // changes, so the quote tracks live rate movements.
  useEffect(() => {
    const n = parseFloat(amount);
    if (Number.isFinite(n) && buyRateKes !== null) setFiat(String(Math.round(n * buyRateKes)));
    else if (buyRateKes === null) setFiat('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buyRateKes]);

  const onAmountChange = (v: string) => {
    setAmount(v);
    const n = parseFloat(v);
    if (Number.isFinite(n) && buyRateKes !== null) setFiat(String(Math.round(n * buyRateKes)));
    else setFiat('');
  };

  const pollStatus = (
    paymentId: string,
    handlers: { onConfirmed: () => void; onCredited: () => void; onStalled: () => void },
  ) => {
    stopPolling();
    let remaining = STALL_SECONDS;
    setSecondsLeft(remaining);
    pollRef.current = setInterval(async () => {
      remaining -= POLL_MS / 1000;
      setSecondsLeft(Math.max(0, remaining));

      const res = await buyApi.getStatus(paymentId);
      if (res.ok && res.data) {
        setQuote(res.data);
        if (res.data.status === 'confirmed') {
          handlers.onConfirmed();
          return;
        }
        if (res.data.status === 'credited') {
          handlers.onCredited();
          return;
        }
        if (res.data.status === 'failed') {
          stopPolling();
          toast(res.data.reason || 'Payment failed', false);
          setStep('form');
          setBusy(false);
          return;
        }
      }

      if (remaining <= 0) {
        stopPolling();
        handlers.onStalled();
      }
    }, POLL_MS);
  };

  const cancelPayment = () => {
    stopPolling();
    setBusy(false);
    setActiveCredit(null);
    setCreditFailNote('');
    setStep('form');
  };

  // Re-run POST /credit against the SAME quote. Safe to repeat: the backend
  // rolls a failed credit claim back to 'confirmed' for exactly this path, and
  // a credit that actually landed answers ok with the original txHash instead
  // of double-paying.
  const retryCredit = async () => {
    if (!activeCredit) return;
    const { quoteId, paymentId } = activeCredit;
    setBusy(true);
    setStep('crediting');
    const creditRes = await buyApi.credit({ quoteId });
    if (!creditRes.ok) {
      setCreditFailNote(creditRes.error || 'The on-chain credit could not be completed.');
      setStep('credit_failed');
      setBusy(false);
      return;
    }
    pollStatus(paymentId, {
      onConfirmed: () => {},
      onCredited: () => {
        stopPolling();
        setStep('done');
        setBusy(false);
        toast('Mallcoin credited to your wallet!');
      },
      onStalled: () => {
        // Money taken, credit not landed — the retry-credit panel is the only
        // safe next action; the form would start a second payment.
        setCreditFailNote('');
        setStep('credit_failed');
        setBusy(false);
      },
    });
  };

  const submit = async () => {
    if (!address) {
      toast('Connect a wallet first', false);
      return;
    }
    if (!purchaseRateVerified || buyRateKes === null) {
      toast('Live buy rate unavailable — wait for a verified chain quote before purchasing.', false);
      return;
    }
    const mlcns = parseFloat(amount);
    if (!mlcns || mlcns <= 0) {
      toast('Enter a valid MALL amount', false);
      return;
    }
    if (!/^254\d{9}$/.test(phone)) {
      toast('Enter phone as 254XXXXXXXXX', false);
      return;
    }

    setBusy(true);

    const reserveRes = await buyApi.reserve({
      amount: mlcns,
      fiat,
      currency: 'KES',
      walletAddress: address,
      phone,
    });

    if (!reserveRes.ok || !reserveRes.data) {
      toast(reserveRes.error || 'Failed to reserve quote', false);
      setBusy(false);
      return;
    }

    setQuote(reserveRes.data.quote);

    // The mount-time config fetch may have failed while the backend was down;
    // re-check once before declaring M-Pesa unavailable.
    let stkOk = Boolean(config?.configured.stkPush);
    if (!stkOk) {
      const cfgRes = await buyApi.getConfig();
      if (cfgRes.ok && cfgRes.data?.configured.stkPush) {
        setConfig(cfgRes.data);
        stkOk = true;
      }
    }
    if (!stkOk) {
      toast('Quote reserved, but M-Pesa STK push is not configured in this environment.', false);
      setBusy(false);
      return;
    }

    const quoteId = reserveRes.data.quoteId;
    const mpesaRes = await buyApi.initiateMpesa({ quoteId, phone, amount: mlcns, description: `Buy ${mlcns} MALL` });

    if (!mpesaRes.ok || !mpesaRes.data) {
      toast(mpesaRes.error || 'Failed to start M-Pesa payment', false);
      setBusy(false);
      return;
    }

    setStallNote('');
    setActiveCredit({ quoteId, paymentId: mpesaRes.data.paymentId });
    setStep('awaiting_payment');
    toast('Check your phone for the M-Pesa prompt');

    pollStatus(mpesaRes.data.paymentId, {
      onConfirmed: async () => {
        stopPolling();
        setStep('crediting');
        const creditRes = await buyApi.credit({ quoteId });
        if (!creditRes.ok) {
          // The money has been taken; the credit against THIS quote can be
          // retried (the backend rolls the claim back to 'confirmed'). Going
          // back to the form would start a second payment for the same coins.
          setCreditFailNote(creditRes.error || 'The on-chain credit could not be completed.');
          setStep('credit_failed');
          setBusy(false);
          return;
        }
        pollStatus(mpesaRes.data!.paymentId, {
          onConfirmed: () => {},
          onCredited: () => {
            stopPolling();
            setStep('done');
            setBusy(false);
            toast('Mallcoin credited to your wallet!');
          },
          onStalled: () => {
            // The money left the buyer's phone but the credit never landed —
            // the retry-credit panel is the only safe next action here, since
            // the form would start a second payment for the same coins.
            setCreditFailNote('');
            setStep('credit_failed');
            setBusy(false);
          },
        });
      },
      onCredited: () => {
        stopPolling();
        setStep('done');
        setBusy(false);
      },
      onStalled: () => {
        setStallNote(`No payment was received from ${phone}. The prompt may have expired or been missed — check the handset and try again.`);
        setStep('stalled');
        setBusy(false);
      },
    });
  };

  if (!address) {
    return (
      <div>
        <div className="wo-hero">
          <div className="wo-hero-icon" style={{ background: 'color-mix(in srgb, var(--section-accent) 10%, transparent)', color: 'var(--section-accent)' }}>
            <CreditCard size={22} />
          </div>
          <div className="wo-hero-body">
            <div className="wo-hero-title text-gradient">Buy Mallcoin</div>
            <div className="wo-hero-sub">Pay with M-Pesa — Mallcoin credited on-chain</div>
          </div>
        </div>
        <div className="wo-card" style={{ maxWidth: 520 }}>
          <div style={{ textAlign: 'center', padding: '32px 16px' }}>
            <div style={{ width: 56, height: 56, borderRadius: '50%', background: 'color-mix(in srgb, var(--section-accent) 8%, transparent)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginBottom: 16 }}>
              <Coins size={24} style={{ color: 'var(--section-accent)', opacity: 0.5 }} />
            </div>
            <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 6 }}>No account wallet linked</div>
            <div style={{ fontSize: 13, color: 'var(--txt-3)' }}>Connect and link a wallet so Mallcoin purchases can be credited to it.</div>
            <button className="btn btn-primary" style={{ marginTop: 20 }} onClick={() => navigate('/wallet/connect')}>
              Connect a wallet
            </button>
          </div>
        </div>
      </div>
    );
  }

  // The account holds a linked wallet, but this device has no signing keys
  // for it (another device set it up, or this one deliberately disconnected).
  // Buying here would credit a key this browser cannot use, so stop before
  // the form and point at the only action that fixes it.
  if (!canSign) {
    return (
      <div>
        <div className="wo-hero">
          <div className="wo-hero-icon" style={{ background: 'color-mix(in srgb, var(--section-accent) 10%, transparent)', color: 'var(--section-accent)' }}>
            <Lock size={22} />
          </div>
          <div className="wo-hero-body">
            <div className="wo-hero-title text-gradient">Buy Mallcoin</div>
            <div className="wo-hero-sub">This device can only view this wallet</div>
          </div>
        </div>
        <div className="wo-card" style={{ maxWidth: 520 }}>
          <div style={{ textAlign: 'center', padding: '32px 16px' }}>
            <div style={{ width: 56, height: 56, borderRadius: '50%', background: 'color-mix(in srgb, var(--section-accent) 8%, transparent)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginBottom: 16 }}>
              <Lock size={24} style={{ color: 'var(--section-accent)', opacity: 0.7 }} />
            </div>
            <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 6 }}>Read-only on this device</div>
            <div style={{ fontSize: 13, color: 'var(--txt-3)', lineHeight: 1.6, maxWidth: 380, margin: '0 auto' }}>
              Your account wallet <span className="mono">{address.slice(0, 10)}…{address.slice(-6)}</span> is linked, but this
              device does not hold its signing keys. Buying here would add Mallcoin to a wallet you cannot spend from on this device.
              Connect the account wallet here first.
            </div>
            <button className="btn btn-primary" style={{ marginTop: 20 }} onClick={() => navigate('/wallet/connect')}>
              Connect this device
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (directBuyLocked) {
    return (
      <div>
        <div className="wo-hero">
          <div className="wo-hero-icon" style={{ background: 'rgba(239, 68, 68, 0.1)', color: 'var(--red)' }}>
            <Lock size={22} />
          </div>
          <div className="wo-hero-body">
            <div className="wo-hero-title text-gradient">Buy Mallcoin</div>
            <div className="wo-hero-sub">Direct purchases are currently closed</div>
          </div>
        </div>
        <div className="wo-card wo-card--warning" style={{ maxWidth: 520 }}>
          <div style={{ textAlign: 'center', padding: '24px 16px' }}>
            <div style={{ width: 56, height: 56, borderRadius: '50%', background: 'rgba(239, 68, 68, 0.08)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginBottom: 16 }}>
              <Lock size={24} style={{ color: 'var(--red)' }} />
            </div>
            <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 8 }}>Direct purchases are closed</div>
            <div style={{ fontSize: 13, color: 'var(--txt-3)', lineHeight: 1.6, maxWidth: 360, margin: '0 auto' }}>
              The MALL/KES liquidity pool has reached its threshold. You can still get MALL by converting your Mallpoints or receiving a transfer from another wallet.
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div>
      {/* ── hero ── */}
      <div className="wo-hero">
        <div className="wo-hero-icon" style={{ background: 'color-mix(in srgb, var(--section-accent) 10%, transparent)', color: 'var(--section-accent)' }}>
          <CreditCard size={22} />
        </div>
        <div className="wo-hero-body">
          <div className="wo-hero-title text-gradient">Buy Mallcoin</div>
          <div className="wo-hero-sub">Pay with M-Pesa — Mallcoin credited to your wallet on-chain</div>
        </div>
      </div>

      {/* ── step indicator ── */}
      <div className="wo-steps">
        {STEP_META.map((s, i) => {
          const cur = STEP_INDEX[step];
          const cls = i < cur ? 'done' : i === cur ? 'active' : '';
          return (
            <div key={s.label} className={`wo-step ${cls}`}>
              <div className="wo-step-dot"><s.icon size={12} /></div>
              <span>{s.label}</span>
              {i < STEP_META.length - 1 && <div className={`wo-step-line ${i < cur ? 'done' : ''}`} />}
            </div>
          );
        })}
      </div>

      {/* ── STK warning ── */}
      {config && !config.configured.stkPush && (
        <div className="wo-card wo-info--warning" style={{ maxWidth: 520, marginBottom: 12 }}>
          <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
            <AlertTriangle size={16} style={{ color: 'var(--gold)', flexShrink: 0, marginTop: 1 }} />
            <div style={{ fontSize: 12.5, color: 'var(--txt-2)', lineHeight: 1.5 }}>
              M-Pesa STK push isn't configured in this environment (missing Safaricom credentials). You can reserve a quote, but payment can't be completed here.
            </div>
          </div>
        </div>
      )}

      {/* ── main card ── */}
      <div className="wo-card card-glow bg-gradient-card" style={{ maxWidth: 520 }}>
        {step === 'form' && (
          <>
            <div className="field mb">
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Coins size={13} style={{ color: 'var(--gold)' }} /> Amount (MALL)
              </label>
              <input className="input" type="number" min="1" value={amount} onChange={(e) => onAmountChange(e.target.value)} disabled={busy} />
            </div>

            <div className="field mb">
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Banknote size={13} style={{ color: 'var(--green-2)' }} /> You pay (KES)
              </label>
              <input className="input" type="number" min="1" value={fiat} onChange={(e) => setFiat(e.target.value)} disabled={busy || buyRateKes === null} />
              <div className="hint" style={{ fontSize: 11.5, color: 'var(--txt-3)', marginTop: 4 }}>
                {buyRateKes === null ? 'Live rate unavailable' : `Rate ≈ ${buyRateKes.toFixed(2)} KES / MALL`}
              </div>
            </div>

            <div className="field mb">
              <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Phone size={13} style={{ color: 'var(--cyan)' }} /> M-Pesa phone number
              </label>
              <input
                className="input"
                type="tel"
                placeholder="254712345678"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                disabled={busy}
              />
            </div>

            {/* ── preview ── */}
            <div className="wo-summary" style={{ marginBottom: 16 }}>
              <div className="wo-summary-row">
                <span className="wo-summary-label">You receive</span>
                <span className="wo-summary-value" style={{ color: 'var(--gold)' }}>{amount || '0'} MALL</span>
              </div>
              <div className="wo-summary-row">
                <span className="wo-summary-label">You pay</span>
                <span className="wo-summary-value">{fiat || '0'} KES</span>
              </div>
              <div className="wo-summary-row">
                <span className="wo-summary-label">Phone</span>
                <span className="wo-summary-value mono">{phone || '—'}</span>
              </div>
              <div className="wo-summary-row">
                <span className="wo-summary-label">Credit to</span>
                <span className="wo-summary-value mono" title={address}>{address.slice(0, 10)}…{address.slice(-6)}</span>
              </div>
              <div className="wo-summary-row total">
                <span className="wo-summary-label">Rate</span>
                <span className="wo-summary-value">{buyRateKes === null ? 'Unavailable' : `${buyRateKes.toFixed(2)} KES / MALL`}</span>
              </div>
            </div>

            {!purchaseRateVerified && (
              <div className="wo-card wo-info--warning" style={{ padding: 12, marginBottom: 12 }}>
                <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
                  <AlertTriangle size={16} style={{ color: 'var(--gold)', flexShrink: 0, marginTop: 1 }} />
                  <div style={{ fontSize: 12.5, color: 'var(--txt-2)', lineHeight: 1.5 }}>
                    Live buy rate unavailable. Purchases are paused until the current chain quote can be verified.
                  </div>
                </div>
              </div>
            )}

            <button className="btn btn-primary btn-block" onClick={submit} disabled={busy || !purchaseRateVerified} style={{ gap: 8, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
              {busy ? <><span className="wo-spinner" /> Processing…</> : <><CreditCard size={14} /> Buy Mallcoin <ArrowRight size={14} /></>}
            </button>
          </>
        )}

        {step === 'awaiting_payment' && (
          <div className="wo-status" style={{ textAlign: 'center', padding: '24px 16px' }}>
            <div style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginBottom: 16 }}>
              <div style={{ width: 56, height: 56, borderRadius: '50%', background: 'rgba(34, 211, 238, 0.1)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <Smartphone size={24} style={{ color: 'var(--cyan)' }} />
              </div>
              <div className="wo-pulse-ring" />
            </div>
            <div className="wo-status-title">Check your phone</div>
            <div className="wo-status-text">
              Complete the M-Pesa prompt sent to <b className="mono">{phone}</b> for <b>{fiat} KES</b>.
            </div>
            <div className="wo-status-text" style={{ marginTop: 6, fontSize: 12, color: 'var(--txt-3)' }}>
              Waiting {secondsLeft}s — the prompt expires if left unanswered.
            </div>
            {quote && (
              <div className="wo-hash" style={{ marginTop: 12 }}>Quote {quote.quoteId}</div>
            )}
            <button className="btn btn-ghost" onClick={cancelPayment} style={{ marginTop: 16 }}>
              Cancel
            </button>
          </div>
        )}

        {step === 'stalled' && (
          <div className="wo-status" style={{ textAlign: 'center', padding: '24px 16px' }}>
            <div style={{ width: 56, height: 56, borderRadius: '50%', background: 'rgba(251, 191, 36, 0.1)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginBottom: 16 }}>
              <AlertTriangle size={24} style={{ color: 'var(--gold)' }} />
            </div>
            <div className="wo-status-title" style={{ color: 'var(--warning)' }}>No payment received</div>
            <div className="wo-status-text">{stallNote}</div>
            {quote && (
              <div className="wo-hash" style={{ marginTop: 12 }}>Quote {quote.quoteId}</div>
            )}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'center', marginTop: 20 }}>
              <button className="btn btn-primary" onClick={() => { setStallNote(''); setStep('form'); }}>
                Try again
              </button>
              <button className="btn btn-ghost" onClick={() => { setStallNote(''); setQuote(null); setStep('form'); }}>
                Start over
              </button>
            </div>
          </div>
        )}

        {step === 'credit_failed' && (
          <div className="wo-status" style={{ textAlign: 'center', padding: '24px 16px' }}>
            <div style={{ width: 56, height: 56, borderRadius: '50%', background: 'rgba(251, 191, 36, 0.1)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginBottom: 16 }}>
              <AlertTriangle size={24} style={{ color: 'var(--gold)' }} />
            </div>
            <div className="wo-status-title" style={{ color: 'var(--warning)' }}>Payment received — credit pending</div>
            <div className="wo-status-text" style={{ lineHeight: 1.6 }}>
              Your payment was confirmed, but the on-chain credit did not complete{creditFailNote ? `: ${creditFailNote}` : '.'} Your
              coins are still owed for this quote — retry the credit below, or contact support with the quote id.
            </div>
            {activeCredit && (
              <div className="wo-hash" style={{ marginTop: 12 }}>Quote {activeCredit.quoteId}</div>
            )}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'center', marginTop: 20 }}>
              <button className="btn btn-primary" onClick={retryCredit} disabled={busy} style={{ gap: 8, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
                {busy ? <><span className="wo-spinner" /> Retrying…</> : <><Coins size={14} /> Retry credit</>}
              </button>
              <button className="btn btn-ghost" onClick={() => { setCreditFailNote(''); setActiveCredit(null); setQuote(null); setStep('form'); }} disabled={busy}>
                Dismiss
              </button>
            </div>
          </div>
        )}

        {step === 'crediting' && (
          <div className="wo-status" style={{ textAlign: 'center', padding: '24px 16px' }}>
            <div style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginBottom: 16 }}>
              <div style={{ width: 56, height: 56, borderRadius: '50%', background: 'rgba(34, 197, 94, 0.1)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <Loader2 size={24} className="wo-spinner" style={{ color: 'var(--green)' }} />
              </div>
            </div>
            <div className="wo-status-title" style={{ color: 'var(--green)' }}>Payment confirmed</div>
            <div className="wo-status-text">Crediting Mallcoin to your wallet on-chain…</div>
          </div>
        )}

        {step === 'done' && quote && (
          <div style={{ textAlign: 'center', padding: '24px 16px' }}>
            <div style={{
              width: 56, height: 56, borderRadius: '50%',
              background: quote.status === 'credited' ? 'rgba(34, 197, 94, 0.1)' : 'rgba(251, 191, 36, 0.1)',
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginBottom: 16,
            }}>
              <CheckCircle2 size={24} style={{ color: quote.status === 'credited' ? 'var(--green)' : 'var(--warning)' }} />
            </div>
            <div className="wo-status-title" style={{ color: quote.status === 'credited' ? 'var(--green)' : undefined }}>
              {quote.status === 'credited' ? 'Mallcoin credited' : `Status: ${quote.status}`}
            </div>
            {quote.txHash && <div className="wo-hash" style={{ marginTop: 8 }}>{quote.txHash}</div>}
            {quote.reason && quote.status !== 'credited' && (
              <div className="wo-status-text" style={{ marginTop: 8 }}>{quote.reason}</div>
            )}
            <button
              className="btn btn-primary"
              onClick={() => { setStep('form'); setQuote(null); setActiveCredit(null); }}
              style={{ marginTop: 20 }}
            >
              New purchase
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
