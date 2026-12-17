import { useCallback, useEffect, useState } from 'react';
import { Sparkles, Lock, Unlock, Coins, ArrowRight, CheckCircle2, Loader2, Wallet, RefreshCw } from 'lucide-react';
import { store } from '../../store/store';
import { useStoreVersion, fmtNum, toast } from '../../components/ui';
import { mallpointsApi, type MallpointsBalance, type MallpointsPrice } from '../../services/mallpointsApi';
import { walletApi } from '../../services/walletApi';
import { requestMnemonic } from '../../services/mnemonicAccess';
import { useTxGate } from '../../hooks/useTxGate';
import WalletGateNotice from './WalletGateNotice';

/** Mallpoints balance + convert-to-Mallcoin (real API, gated by the on-chain conversion window). */
export default function WalletPoints({ navigate }: { navigate: (p: string) => void }) {
  useStoreVersion();
  const st = store.state;
  const address = st.wallet.address;

  // Converting spends Mallpoints and has the platform move Mallcoin, so it is a
  // transaction under the identity rule like any other.
  const { gate: txGate, refresh: refreshTxGate } = useTxGate();
  const txGateBlocked = txGate.blocked && txGate.state !== 'checking';

  const [data, setData] = useState<MallpointsBalance | null>(null);
  // The rate a conversion actually settles at, read from the same oracle the
  // server uses. Previewing it from the live MALL buy price instead (the old
  // (points × pointPrice) ÷ buyKes) quoted ≈3.23 MALL per point while
  // /convert paid 3.33, because the oracle settles on the mid price.
  const [quote, setQuote] = useState<MallpointsPrice | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [converting, setConverting] = useState(false);
  // A failed conversion is not transient — the server debits the points,
  // credits MALL, and rolls the debit back if the credit fails. The toast
  // disappears long before a user can act on it, so the reason stays on card.
  const [failure, setFailure] = useState<string | null>(null);
  // Held as text so clearing the field while editing doesn't fight the input.
  const [amount, setAmount] = useState('');
  // Persistent receipt of the last successful conversion — shown after the
  // toast disappears so the user can see exactly what they received and the
  // credit reference (tx hash).
  const [success, setSuccess] = useState<{ points: number; mallcoins: number; reference: string; remaining: number; nextAllowed: string | null } | null>(null);

  // ── how much this conversion spends ──────────────────────────────────────
  // One payout is capped server-side, so a balance above it cannot convert in
  // one go, and /convert refuses to pick silently: conversion is once per
  // window, and quietly spending a month's window on the first tranche would be
  // the server's decision, not the holder's. Below the ceiling the whole
  // balance still converts, so most screens never see the field.
  const convertiblePoints = data?.convertiblePoints ?? 0;
  const earnedPoints = data?.earnedPoints ?? convertiblePoints;
  const purchasedPoints = data?.purchasedPoints ?? 0;
  const pointsCap = quote?.conversion?.maxPointsPerConversion ?? null;
  const mustChoose = pointsCap != null && convertiblePoints > pointsCap;
  const cap = pointsCap ?? convertiblePoints;
  const parsedAmount = Number(amount);
  const selectedPoints = mustChoose
    ? (Number.isInteger(parsedAmount) && parsedAmount > 0 ? Math.min(parsedAmount, cap) : cap)
    : convertiblePoints;
  const leftoverPoints = Math.max(convertiblePoints - selectedPoints, 0);

  const load = useCallback(async () => {
    if (!address) return;
    setLoading(true);
    setError(null);
    const [result, price] = await Promise.all([
      mallpointsApi.getBalance(address),
      mallpointsApi.getPrice(),
    ]);
    if (result.ok && result.data) {
      setData(result.data);
    } else {
      setError(result.error || 'Failed to load Mallpoints balance');
    }
    // A missing quote costs only the preview line. The balance above stays
    // readable, and the rate is never replaced with a guessed number.
    setQuote(price.ok && price.data?.conversion ? price.data : null);
    setLoading(false);
  }, [address]);

  useEffect(() => {
    load();
  }, [load]);

  const refreshWalletAmounts = useCallback(async () => {
    if (!address) return;
    // The credit is already broadcast by the time /convert returns, but the
    // block containing it may not be queryable yet — refetch now and again
    // after the next block or two so TopBar + Wallet Hub amounts never stay
    // stale within the session.
    const bal = await walletApi.getBalance(address);
    if (bal.ok && bal.data) {
      store.state.balances = {
        MALL: bal.data.MALL || 0,
        MLPTS: bal.data.MLPTS || 0,
        USD_M: bal.data.USD_M || 0,
        KES: bal.data.KES || 0,
        EUR: bal.data.EUR || 0,
        GBP: bal.data.GBP || 0,
      };
      store.commit();
    }
  }, [address]);

  // The MLCNS credit lands on-chain a block or two AFTER /convert responds,
  // so one immediate refetch can still read the pre-conversion balance. Poll
  // until the shared store actually shows a different MALL amount (max ~30s).
  const waitForCredit = useCallback(async (prevMall: number) => {
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      await refreshWalletAmounts();
      if (store.state.balances.MALL !== prevMall) return;
    }
  }, [refreshWalletAmounts]);

  const doConvert = async () => {
    if (!address) return;
    if (!st.wallet.pinEncryptedMnemonic) {
      toast('Unlock your wallet to sign this conversion');
      return;
    }
    const mnemonic = await requestMnemonic();
    if (!mnemonic) return;
    setConverting(true);
    setSuccess(null);
    setFailure(null);
    try {
      // Only send an amount when the balance does not fit in one payout; below
      // the ceiling the server's own default (the whole balance) is what the
      // screen shows, so there is nothing to override.
      const result = await mallpointsApi.convert(address, mnemonic, mustChoose ? selectedPoints : undefined);
      if (result.ok && result.data) {
        const reference =
          (result.data.credit as { transfer?: { txHash?: string } } | null | undefined)?.transfer?.txHash ?? 'pending';
        setSuccess({
          points: result.data.convertedPoints,
          mallcoins: result.data.mallcoins,
          reference,
          remaining: result.data.remainingPoints ?? 0,
          nextAllowed: result.data.nextAllowedConversionAt ?? null,
        });
        toast(`Converted ${fmtNum(result.data.convertedPoints)} Mallpoints → ${fmtNum(result.data.mallcoins)} Mallcoin`);
        setAmount('');
        const prevMall = store.state.balances.MALL;
        await refreshWalletAmounts();
        void waitForCredit(prevMall);
      } else {
        const message = result.error || 'Conversion failed';
        setFailure(`${message} Your Mallpoints were not deducted.`);
        toast(message, false);
      }
    } catch (err) {
      const message = (err as Error).message || 'Conversion failed';
      setFailure(`${message} Your Mallpoints were not deducted.`);
      toast(message, false);
    } finally {
      setConverting(false);
      load();
    }
  };

  if (!address) {
    return (
      <div>
        <div className="wo-hero">
          <div className="wo-hero-icon" style={{ background: 'rgba(34, 211, 238, 0.1)', color: 'var(--cyan)' }}>
            <Sparkles size={22} />
          </div>
          <div className="wo-hero-body">
            <div className="wo-hero-title text-gradient">Mallpoints</div>
            <div className="wo-hero-sub">Earned from marketplace interactions · convert to Mallcoin</div>
          </div>
        </div>
        <div className="wo-card" style={{ maxWidth: 560 }}>
          <div style={{ textAlign: 'center', padding: '32px 16px' }}>
            <div style={{ width: 56, height: 56, borderRadius: '50%', background: 'rgba(34, 211, 238, 0.08)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginBottom: 16 }}>
              <Wallet size={24} style={{ color: 'var(--cyan)', opacity: 0.5 }} />
            </div>
            <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 6 }}>No wallet connected</div>
            <div style={{ fontSize: 13, color: 'var(--txt-3)' }}>Connect a wallet to view your Mallpoints.</div>
            <button className="btn btn-primary" style={{ marginTop: 20 }} onClick={() => navigate('/auth')}>
              Connect a wallet
            </button>
          </div>
        </div>
      </div>
    );
  }

  const status = data?.conversionStatus;

  return (
    <div>
      {/* ── hero ── */}
      <div className="wo-hero">
        <div className="wo-hero-icon" style={{ background: 'rgba(34, 211, 238, 0.1)', color: 'var(--cyan)' }}>
          <Sparkles size={22} />
        </div>
        <div className="wo-hero-body">
          <div className="wo-hero-title text-gradient">Mallpoints</div>
          <div className="wo-hero-sub">Earned points convert to Mallcoin on the eligible window · purchased points fund campaigns</div>
        </div>
      </div>

      {/* ── error ── */}
      {error && (
        <div className="wo-card wo-card--error" style={{ maxWidth: 560, marginBottom: 12, display: 'flex', alignItems: 'center', gap: 10 }}>
          <Lock size={14} style={{ color: 'var(--red)', flexShrink: 0 }} />
          <div style={{ fontSize: 13, color: 'var(--red)', flex: 1 }}>{error}</div>
          <button onClick={load} style={{ cursor: 'pointer', color: 'var(--cyan)', background: 'none', border: 'none', padding: '4px 8px', fontSize: 12, display: 'flex', alignItems: 'center', gap: 4 }}>
            <RefreshCw size={11} /> Retry
          </button>
        </div>
      )}

      {/* ── stat cards ── */}
      <div className="wo-points-grid" style={{ marginBottom: 16, maxWidth: 560 }}>
        <div className="wo-points-stat card-hover">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
            <Sparkles size={13} style={{ color: 'var(--cyan)' }} />
            <span className="wo-points-stat-label">Total</span>
          </div>
          <div className="wo-points-stat-value" style={{ color: 'var(--cyan)' }}>{loading ? '—' : fmtNum(data?.balance ?? 0)}</div>
          <div className="wo-points-stat-sub">{data ? `≈ ${data.pointPrice} KES / point` : ''}</div>
        </div>

        <div className="wo-points-stat card-hover">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
            <CheckCircle2 size={13} style={{ color: 'var(--green)' }} />
            <span className="wo-points-stat-label">On-chain</span>
          </div>
          <div className="wo-points-stat-value">{loading ? '—' : fmtNum(data?.chainPoints ?? 0)}</div>
          <div className="wo-points-stat-sub">confirmed on Mallchain</div>
        </div>

        <div className="wo-points-stat card-hover">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
            <Loader2 size={13} style={{ color: 'var(--gold)' }} />
            <span className="wo-points-stat-label">Pending</span>
          </div>
          <div className="wo-points-stat-value">{loading ? '—' : fmtNum(data?.dbPoints ?? 0)}</div>
          <div className="wo-points-stat-sub">not yet synced on-chain</div>
        </div>
      </div>

      {/* ── Convert section ── */}
      <div className="wo-card card-glow bg-gradient-card" style={{ maxWidth: 560 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16 }}>
          <div style={{ width: 32, height: 32, borderRadius: '50%', background: 'color-mix(in srgb, var(--section-accent) 10%, transparent)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <Coins size={15} style={{ color: 'var(--section-accent)' }} />
          </div>
          <div>
            <div style={{ fontSize: 15, fontWeight: 700 }}>Convert to Mallcoin</div>
            <div style={{ fontSize: 11.5, color: 'var(--txt-3)' }}>Exchange your Mallpoints for MALL</div>
          </div>
        </div>

        {/* ── bucket split ── */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 16 }}>
          <div
            style={{
              padding: '10px 12px', borderRadius: 'var(--radius-sm, 10px)',
              border: '1px solid rgba(34, 211, 238, 0.25)', background: 'rgba(34, 211, 238, 0.05)',
            }}
          >
            <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--txt-3)', textTransform: 'uppercase', letterSpacing: 0.3 }}>
              Earned · convertible
            </div>
            <div style={{ fontSize: 18, fontWeight: 800, color: 'var(--cyan)', marginTop: 2 }}>
              {loading ? '—' : fmtNum(earnedPoints)}
            </div>
            <div style={{ fontSize: 11, color: 'var(--txt-3)', marginTop: 2 }}>from tasks &amp; rewards · converts to Mallcoin</div>
          </div>
          <div
            style={{
              padding: '10px 12px', borderRadius: 'var(--radius-sm, 10px)',
              border: '1px solid rgba(234, 179, 8, 0.25)', background: 'rgba(234, 179, 8, 0.05)',
            }}
          >
            <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--txt-3)', textTransform: 'uppercase', letterSpacing: 0.3 }}>
              Purchased · campaigns only
            </div>
            <div style={{ fontSize: 18, fontWeight: 800, color: 'var(--gold)', marginTop: 2 }}>
              {loading ? '—' : fmtNum(purchasedPoints)}
            </div>
            <div style={{ fontSize: 11, color: 'var(--txt-3)', marginTop: 2 }}>bought with M-Pesa or MLCNS · funds campaigns</div>
          </div>
        </div>

        {!loading && purchasedPoints > 0 && earnedPoints <= 0 && (
          <div
            style={{
              marginBottom: 14, display: 'flex', gap: 10, alignItems: 'flex-start',
              padding: '12px 14px', borderRadius: 'var(--radius-sm, 10px)',
              background: 'rgba(234, 179, 8, 0.08)', border: '1px solid rgba(234, 179, 8, 0.25)',
            }}
          >
            <Lock size={16} style={{ color: 'var(--gold)', flexShrink: 0, marginTop: 2 }} />
            <div style={{ fontSize: 12.5, color: 'var(--txt-2)', minWidth: 0 }}>
              Your {fmtNum(purchasedPoints)} Mallpoints were purchased and cannot be converted to Mallcoin.
              Use them to fund campaigns on Mines or Creator Space; earned Mallpoints are the ones that convert.
            </div>
          </div>
        )}

        {/* ── Conversion window status ── */}
        {status && (
          <div className={`wo-conversion-window ${status.canConvert ? 'open' : 'closed'}`} style={{ marginBottom: 16 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
              {status.canConvert ? (
                <div className="wo-conversion-icon"><Unlock size={16} /></div>
              ) : (
                <div className="wo-conversion-icon"><Lock size={16} /></div>
              )}
              <span style={{ fontSize: 13, fontWeight: 600, color: status.canConvert ? 'var(--green)' : 'var(--txt-2)' }}>
                {status.canConvert ? 'Conversion window is open' : 'Conversion window is closed'}
              </span>
            </div>
            <div style={{ fontSize: 12, color: 'var(--txt-3)', marginLeft: 22 }}>{status.windowRule}</div>
            {status.reason && (
              <div style={{ fontSize: 12, color: 'var(--txt-2)', marginLeft: 22, marginTop: 4 }}>{status.reason}</div>
            )}
            {status.nextAllowedConversionAt && !status.canConvert && (
              <div style={{ fontSize: 12, color: 'var(--txt-3)', marginLeft: 22, marginTop: 4 }}>
                Next eligible: {new Date(status.nextAllowedConversionAt).toLocaleDateString()}
              </div>
            )}
          </div>
        )}

        {/* ── amount chooser: only when the balance is bigger than one payout ── */}
        {mustChoose && (
          <div
            style={{
              marginBottom: 14, padding: '12px 14px', borderRadius: 'var(--radius-sm, 10px)',
              border: '1px solid rgba(34, 211, 238, 0.25)', background: 'rgba(34, 211, 238, 0.05)',
            }}
          >
            <label htmlFor="mlpts-convert-amount" style={{ display: 'block', fontSize: 12.5, fontWeight: 700, marginBottom: 8 }}>
              Mallpoints to convert now
            </label>
            <div style={{ display: 'flex', gap: 8, alignItems: 'stretch' }}>
              <input
                id="mlpts-convert-amount"
                type="number"
                inputMode="numeric"
                min={1}
                max={cap}
                step={1}
                value={amount}
                placeholder={String(cap)}
                onChange={(e) => setAmount(e.target.value.replace(/[^\d]/g, ''))}
                aria-describedby="mlpts-convert-amount-hint"
                style={{
                  flex: 1, minWidth: 0, padding: '10px 12px', fontSize: 15, fontWeight: 600,
                  borderRadius: 'var(--radius-sm, 10px)', border: '1px solid var(--border, rgba(255,255,255,0.12))',
                  background: 'rgba(0,0,0,0.25)', color: 'var(--txt-1)', minHeight: 44,
                }}
              />
              <button
                type="button"
                onClick={() => setAmount(String(cap))}
                style={{
                  cursor: 'pointer', padding: '0 14px', minHeight: 44, fontSize: 12.5, fontWeight: 700,
                  borderRadius: 'var(--radius-sm, 10px)', border: '1px solid rgba(34,211,238,0.4)',
                  background: 'transparent', color: 'var(--cyan)', whiteSpace: 'nowrap',
                }}
              >
                Maximum
              </button>
            </div>
            <div id="mlpts-convert-amount-hint" style={{ fontSize: 11.5, color: 'var(--txt-3)', marginTop: 8, lineHeight: 1.5 }}>
              One conversion pays out at most {fmtNum(quote?.conversion?.payoutMaxMlcns ?? 0)} Mallcoin
              {' '}— about {fmtNum(cap)} Mallpoints at today's rate.{' '}
              {leftoverPoints > 0
                ? `${fmtNum(leftoverPoints)} Mallpoints stay unused for the next window.`
                : 'This uses the whole balance.'}
            </div>
          </div>
        )}

        {failure && (
          <div
            style={{
              marginBottom: 14, display: 'flex', gap: 10, alignItems: 'flex-start',
              padding: '12px 14px', borderRadius: 'var(--radius-sm, 10px)',
              background: 'rgba(239, 68, 68, 0.08)', border: '1px solid rgba(239, 68, 68, 0.25)',
            }}
          >
            <Lock size={16} style={{ color: 'var(--red)', flexShrink: 0, marginTop: 2 }} />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--red)' }}>Conversion did not complete</div>
              <div style={{ fontSize: 12, color: 'var(--txt-2)', marginTop: 3, wordBreak: 'break-word' }}>{failure}</div>
            </div>
          </div>
        )}

        <WalletGateNotice gate={txGate} onRetry={refreshTxGate} />

        <button
          className="btn btn-primary btn-block"
          onClick={doConvert}
          disabled={txGateBlocked || converting || loading || !data || !status?.canConvert || selectedPoints <= 0}
          style={{ gap: 8, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
        >
          {converting ? (
            <><span className="wo-spinner" /> Converting…</>
          ) : (
            <><Sparkles size={14} /> Convert {data ? fmtNum(selectedPoints) : ''} Mallpoints <ArrowRight size={14} /> Mallcoin</>
          )}
        </button>

        {success && (
          <div
            style={{
              marginTop: 14, display: 'flex', gap: 10, alignItems: 'flex-start',
              padding: '12px 14px', borderRadius: 'var(--radius-sm, 10px)',
              background: 'rgba(34, 197, 94, 0.08)', border: '1px solid rgba(34, 197, 94, 0.25)',
            }}
          >
            <CheckCircle2 size={16} style={{ color: 'var(--green)', flexShrink: 0, marginTop: 2 }} />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--green)' }}>
                {fmtNum(success.mallcoins)} MALL received
              </div>
              <div style={{ fontSize: 12, color: 'var(--txt-2)', marginTop: 3 }}>
                {fmtNum(success.points)} Mallpoints converted at the live rate and credited to{' '}
                <span style={{ fontFamily: 'var(--font-mono, monospace)' }}>{address.slice(0, 12)}…{address.slice(-6)}</span>.
                Your wallet balance and Mallpoints amount above are updated.
              </div>
              {success.remaining > 0 && (
                <div style={{ fontSize: 12, color: 'var(--txt-2)', marginTop: 4 }}>
                  {fmtNum(success.remaining)} Mallpoints were left unconverted and stay in your balance.
                  {success.nextAllowed
                    ? <> Convert them once the window opens again, {new Date(success.nextAllowed).toLocaleDateString()}.</>
                    : ' Conversion is once per eligibility window.'}
                </div>
              )}
              <div style={{ fontSize: 11.5, color: 'var(--txt-3)', marginTop: 4, fontFamily: 'var(--font-mono, monospace)', wordBreak: 'break-all' }}>
                Reference: {success.reference}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
