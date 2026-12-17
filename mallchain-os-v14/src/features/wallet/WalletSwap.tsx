/**
 * Swap — Mallcoin → Mallpoints.
 *
 * This is the direction the wallet could not go before: Mallcoin back into
 * Mallpoints. It is not the on-chain DEX. x/dex trades bank coins while wallet
 * Mallcoin lives in the x/mlcoin ledger (the two are not linked), so a pool
 * created today would hold coins no wallet can see — that state is reported
 * truthfully in the "On-chain market" panel below rather than papered over.
 *
 * What happens here instead, in three steps the holder authorises:
 *   1. POST /swap/quote  — the server prices the swap off the same rate oracle
 *      the convert screen uses, less its entry spread, and books a quote row.
 *   2. A real MsgTransferMallcoin from this wallet to the pool address, signed
 *      locally and broadcast like any Send. The platform never moves the holder's
 *      coins for them.
 *   3. POST /swap/settle — the server reads that transfer back off the chain and
 *      credits Mallpoints only if the sender, the recipient and the amount all
 *      match the quote. One transfer credits one quote, ever.
 *
 * The rate is therefore not a form-field number: it is locked to the quote, which
 * expires, and a step that fails partway leaves a recoverable record rather than
 * lost coins.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Repeat, AlertTriangle, CheckCircle2, Droplets, Zap, Info, Clock, ArrowRight, RefreshCw, History, Wallet, ShieldCheck } from 'lucide-react';
import { store } from '../../store/store';
import { useStoreVersion, fmtNum, toast } from '../../components/ui';
import { requestMnemonic } from '../../services/mnemonicAccess';
import { useTxGate } from '../../hooks/useTxGate';
import WalletGateNotice from './WalletGateNotice';
import { swapApi, type SwapQuote, type SwapRecord, type SwapStatus } from '../../services/swapApi';
import { sendMallcoinTransfer } from '../../services/mallcoinTx';
import { walletApi } from '../../services/walletApi';
import { listPools, getParams, type DexPool, type DexParams } from '../../services/dexApi';
import { Tooltip } from '../../components/Tooltip';

const MICRO = 1_000_000;
const DECIMALS = 6;

/**
 * Mirrors the keeper (x/mlcoin msg_server_transfer_mallcoin.go): the sender is
 * debited amount + fee, the pool is credited exactly amount, and the fee is
 * 97/10,000,000 of it — floored, never zero for a non-zero transfer. Display and
 * affordability arithmetic must use the debit, or a "Max" swap fails on chain.
 */
function transferFeeBase(amountBase: number): number {
  if (!(amountBase > 0)) return 0;
  const fee = Number((BigInt(Math.floor(amountBase)) * 97n) / 10_000_000n);
  return fee === 0 ? 1 : fee;
}

/** Largest transfer whose amount + fee still fits in the balance. */
function maxAffordableBase(availableBase: number): number {
  let base = Math.floor((availableBase * 10_000_000) / 10_000_097);
  while (base > 0 && base + transferFeeBase(base) > availableBase) base -= 1;
  return Math.max(base, 0);
}

/** The quote engine's own arithmetic: gross at the chain rate, floored after the spread. */
function pointsEstimate(mlcns: number, mlcnsPerPoint: number, spreadBps: number): number {
  if (!(mlcnsPerPoint > 0)) return 0;
  return Math.floor((mlcns / mlcnsPerPoint) * 10_000 / (10_000 + spreadBps));
}

function toBaseUnits(amount: string): number {
  const n = parseFloat(amount);
  return Number.isFinite(n) && n > 0 ? Math.floor(n * MICRO) : 0;
}

function fmtMlcns(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '0';
  return n.toFixed(DECIMALS).replace(/\.?0+$/, '');
}

function mmss(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

const RECORD_LABEL: Record<SwapRecord['status'], { text: string; color: string }> = {
  quoted: { text: 'Awaiting your transfer', color: 'var(--gold-2, var(--gold))' },
  crediting: { text: 'Transfer seen, crediting', color: 'var(--cyan)' },
  credited: { text: 'Completed', color: 'var(--green)' },
  credit_failed: { text: 'Coins safe, credit pending', color: 'var(--red)' },
  rejected: { text: 'Transfer did not match', color: 'var(--red)' },
  expired: { text: 'Quote expired', color: 'var(--txt-3)' },
};

type Phase = 'idle' | 'quoting' | 'quoted' | 'sending' | 'settling' | 'done';

export default function WalletSwap({ navigate }: { navigate: (p: string) => void }) {
  useStoreVersion();
  const st = store.state;
  const address = st.wallet.address;

  // A swap moves Mallcoin out of the wallet, so it carries the same identity
  // rule as a send: the notice shows before the wall is offered, and the server
  // (requireVerifiedWalletOwner on /api/mallpoints/swap/*) is what actually stops
  // the value from moving.
  const { gate: txGate, refresh: refreshTxGate } = useTxGate();
  const txGateBlocked = txGate.blocked && txGate.state !== 'checking';

  const [status, setStatus] = useState<SwapStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [amount, setAmount] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [quote, setQuote] = useState<SwapQuote | null>(null);
  const [records, setRecords] = useState<SwapRecord[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<{
    points: number; mlcns: number; txHash: string; height?: number | string; balanceAfter?: number;
  } | null>(null);
  // A settle that did not finish keeps its transaction hash, because the only
  // correct next action is to re-settle *that* transfer: broadcasting a second one
  // would put more Mallcoin at the pool against a quote the first already paid for.
  const [recoverable, setRecoverable] = useState<{
    swapId: string; txHash: string; mlcns: number; cta: string;
  } | null>(null);
  const [now, setNow] = useState(Date.now());

  // The DEX is a separate market and mostly empty today; it is shown as chain
  // fact, not as a swap the holder can take.
  const [pools, setPools] = useState<DexPool[] | null>(null);
  const [dexParams, setDexParams] = useState<DexParams | null>(null);

  const load = useCallback(async () => {
    if (!address) return;
    setLoading(true);
    setStatusError(null);
    const [res, recs] = await Promise.all([swapApi.getStatus(address), swapApi.records(address, 8)]);
    if (res.ok && res.data) setStatus(res.data);
    else setStatusError(res.error || 'Could not read the swap rate from the server');
    if (recs.ok && recs.data) setRecords(recs.data.items);
    setLoading(false);
  }, [address]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    listPools().then(setPools).catch(() => setPools(null));
    getParams().then(setDexParams).catch(() => setDexParams(null));
  }, []);

  // The quote's clock is real, so the countdown is driven rather than implied.
  useEffect(() => {
    if (!quote) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [quote]);

  const quoteMsLeft = quote ? Date.parse(quote.expiresAt) - now : 0;
  const quoteExpired = !!quote && quoteMsLeft <= 0;

  const availableMlcns = useMemo(() => {
    const fromServer = status?.wallet?.available_mlcns;
    if (typeof fromServer === 'number' && Number.isFinite(fromServer)) return fromServer;
    return st.balances.MALL ?? 0;
  }, [status, st.balances.MALL]);

  const chainRate = status?.mlcns_per_point_chain_rate ?? 0;
  const spreadBps = status?.spread_bps ?? 0;
  const minMlcns = status?.limits?.min_mlcns ?? 1;
  const minForOnePoint = status?.min_mlcns_for_one_point ?? minMlcns;

  const amountNum = parseFloat(amount);
  const amountBase = toBaseUnits(amount);
  const feeBase = transferFeeBase(amountBase);
  const debitBase = amountBase + feeBase;
  const availableBase = Math.floor(availableMlcns * MICRO);
  const estimatedPoints = Number.isFinite(amountNum)
    ? pointsEstimate(amountNum, chainRate, spreadBps)
    : 0;
  const tooSmall = !!amount && Number.isFinite(amountNum) && amountNum < minForOnePoint;
  const unaffordable = amountBase > 0 && debitBase > availableBase;
  const busy = phase === 'quoting' || phase === 'sending' || phase === 'settling';

  const resetToForm = () => {
    setQuote(null);
    setPhase('idle');
    setErr(null);
  };

  const doQuote = async () => {
    if (!address || !Number.isFinite(amountNum) || amountNum <= 0) return;
    setPhase('quoting');
    setErr(null);
    setReceipt(null);
    const mnemonic = await requestMnemonic();
    if (!mnemonic) { setPhase('idle'); return; }
    const result = await swapApi.quote(address, mnemonic, amountNum);
    if (result.ok && result.data) {
      setQuote(result.data);
      setNow(Date.now());
      setPhase('quoted');
    } else {
      setErr(result.error || 'Could not price this swap');
      setPhase('idle');
    }
  };

  const settle = async (args: { swapId: string; txHash: string; mlcns: number }, mnemonic: string) => {
    setPhase('settling');
    const result = await swapApi.settle({
      address,
      mnemonic,
      swapId: args.swapId,
      txHash: args.txHash,
      mlcnsForSignature: args.mlcns,
    });
    if (result.ok && result.data) {
      setReceipt({
        points: result.data.points,
        mlcns: result.data.mlcns,
        txHash: result.data.txHash || args.txHash,
        height: result.data.blockHeight,
        balanceAfter: result.data.pointsBalanceAfter,
      });
      setQuote(null);
      setRecoverable(null);
      setAmount('');
      setErr(null);
      setPhase('done');
      toast(`Swapped ${fmtNum(result.data.mlcns)} Mallcoin → ${fmtNum(result.data.points)} Mallpoints`);
      void refreshAmounts();
      void load();
      return;
    }
    setPhase('quoted');
    if (result.serverCode === 'credit_failed') {
      setRecoverable({ ...args, cta: 'Retry the Mallpoint credit for this transfer' });
      setErr(result.error || 'The Mallcoin reached the pool but the Mallpoint credit did not complete.');
    } else if (result.serverCode === 'transfer_not_found' || result.serverCode === 'transfer_failed') {
      // The chain has not caught up with the broadcast (or the transfer was
      // rejected but may be resent). The quote is still open, so the fix is to
      // check that same hash again — never to send a second transfer.
      setRecoverable({ ...args, cta: 'Check the chain again for this transfer' });
      setErr(result.error || 'The chain has not recorded that transfer yet.');
    } else if (result.serverCode === 'quote_expired') {
      setQuote(null);
      setRecoverable(null);
      setPhase('idle');
      setErr(result.error || 'That quote expired. Request a new one for the current rate.');
    } else {
      setErr(result.error || 'The swap could not be completed');
    }
  };

  const refreshAmounts = useCallback(async () => {
    if (!address) return;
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

  const doSwap = async () => {
    if (!quote || !address) return;
    setErr(null);
    setPhase('sending');
    const mnemonic = await requestMnemonic();
    if (!mnemonic) { setPhase('quoted'); return; }
    try {
      const transfer = await sendMallcoinTransfer({
        mnemonic,
        fromAddress: address,
        toAddress: quote.poolAddress,
        // The quote's figure, not the form field: the fee is on top of this.
        amountMlcns: quote.transfer.amount_mlcns,
        memo: `mallpoints-swap:${quote.swapId}`,
      });
      await settle(
        { swapId: quote.swapId, txHash: transfer.txHash, mlcns: quote.mlcns_for_signature },
        mnemonic
      );
    } catch (e) {
      setPhase('quoted');
      const message = (e as Error).message || 'The transfer failed';
      setErr(
        /confirm/i.test(message)
          ? `${message} Your Mallcoin may still be on its way to the pool — check the list below before sending again.`
          : `${message}. No Mallpoints were credited and nothing was sent twice.`
      );
    }
  };

  if (!address) {
    return (
      <div>
        <div className="wo-hero">
          <div className="wo-hero-icon" style={{ background: 'rgba(52, 211, 153, 0.1)', color: 'var(--emerald)' }}>
            <Repeat size={22} />
          </div>
          <div className="wo-hero-body">
            <div className="wo-hero-title text-gradient">Swap</div>
            <div className="wo-hero-sub">Turn Mallcoin back into Mallpoints, at the live rate</div>
          </div>
        </div>
        <div className="wo-card" style={{ maxWidth: 560 }}>
          <div style={{ textAlign: 'center', padding: '32px 16px' }}>
            <div style={{ width: 56, height: 56, borderRadius: '50%', background: 'rgba(52, 211, 153, 0.08)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', marginBottom: 16 }}>
              <Wallet size={24} style={{ color: 'var(--emerald)', opacity: 0.5 }} />
            </div>
            <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 6 }}>No wallet connected</div>
            <div style={{ fontSize: 13, color: 'var(--txt-3)' }}>Connect a wallet to swap Mallcoin for Mallpoints.</div>
            <button className="btn btn-primary" style={{ marginTop: 20 }} onClick={() => navigate('/auth')}>
              Connect a wallet
            </button>
          </div>
        </div>
      </div>
    );
  }

  const unavailable = !!status && !status.available;
  const pointsShown = quote ? quote.points : estimatedPoints;

  return (
    <div>
      {/* ── hero ── */}
      <div className="wo-hero">
        <div className="wo-hero-icon" style={{ background: 'rgba(52, 211, 153, 0.1)', color: 'var(--emerald)' }}>
          <Repeat size={22} />
        </div>
        <div className="wo-hero-body">
          <div className="wo-hero-title text-gradient">Swap</div>
          <div className="wo-hero-sub">Mallcoin → Mallpoints at the live rate · you sign the transfer yourself</div>
        </div>
      </div>

      {/* ── rate strip ── */}
      <div className="wo-points-grid" style={{ marginBottom: 16, maxWidth: 560 }}>
        <div className="wo-points-stat card-hover">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
            <Repeat size={13} style={{ color: 'var(--emerald)' }} />
            <span className="wo-points-stat-label">Rate you get</span>
          </div>
          <div className="wo-points-stat-value" style={{ color: 'var(--emerald)' }}>
            {loading ? '—' : chainRate > 0 ? `${fmtMlcns(status?.mlcns_per_point_effective ?? chainRate)} MALL` : '—'}
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--txt-3)' }}> / point</span>
          </div>
          <div className="wo-points-stat-sub">
            {status?.rate ? `chain rate ${fmtMlcns(chainRate)} less ${(spreadBps / 100).toFixed(2)}%` : 'reading the rate…'}
          </div>
        </div>

        <div className="wo-points-stat card-hover">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
            <Zap size={13} style={{ color: 'var(--gold)' }} />
            <span className="wo-points-stat-label">Your Mallcoin</span>
          </div>
          <div className="wo-points-stat-value">{loading ? '—' : fmtNum(availableMlcns)}</div>
          <div className="wo-points-stat-sub">
            {status?.wallet && status.wallet.available_mlcns === null ? 'balance unreadable' : 'available to swap'}
          </div>
        </div>

        <div className="wo-points-stat card-hover">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
            <History size={13} style={{ color: 'var(--cyan)' }} />
            <span className="wo-points-stat-label">Swapped</span>
          </div>
          <div className="wo-points-stat-value">{records.length ? fmtNum(records.reduce((s, r) => s + (r.status === 'credited' ? r.points : 0), 0)) : '—'}</div>
          <div className="wo-points-stat-sub">Mallpoints from {records.filter((r) => r.status === 'credited').length} completed swap{records.filter((r) => r.status === 'credited').length === 1 ? '' : 's'}</div>
        </div>
      </div>

      {statusError && (
        <div className="wo-card wo-card--error" style={{ maxWidth: 560, marginBottom: 12, display: 'flex', alignItems: 'center', gap: 10 }}>
          <AlertTriangle size={14} style={{ color: 'var(--red)', flexShrink: 0 }} />
          <div style={{ fontSize: 13, color: 'var(--red)', flex: 1 }}>{statusError}</div>
          <button onClick={load} style={{ cursor: 'pointer', color: 'var(--cyan)', background: 'none', border: 'none', padding: '4px 8px', fontSize: 12, display: 'flex', alignItems: 'center', gap: 4 }}>
            <RefreshCw size={11} /> Retry
          </button>
        </div>
      )}

      {/* ── the swap itself ── */}
      <div className="wo-card card-glow bg-gradient-card" style={{ maxWidth: 560 }}>
        {unavailable ? (
          <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
            <AlertTriangle size={16} style={{ color: 'var(--gold-2, var(--gold))', flexShrink: 0, marginTop: 2 }} />
            <div>
              <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 4 }}>Swaps are closed right now</div>
              <div style={{ fontSize: 12.5, color: 'var(--txt-2)', lineHeight: 1.55, wordBreak: 'break-word' }}>
                {status?.reason || 'The swap pool or its rate could not be read.'}
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
                <button className="btn btn-ghost btn-sm" onClick={load}>Try again</button>
                <button className="btn btn-ghost btn-sm" onClick={() => navigate('/wallet/buy')}>Buy Mallcoin</button>
                <button className="btn btn-ghost btn-sm" onClick={() => navigate('/wallet/send')}>Send Mallcoin</button>
              </div>
            </div>
          </div>
        ) : (
          <>
            {/* ── step 1: amount ── */}
            <div className="field mb">
              <label htmlFor="swap-amount" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Zap size={13} style={{ color: 'var(--gold)' }} /> Mallcoin to swap
                <span className="tiny muted" style={{ marginLeft: 'auto', fontWeight: 400 }}>
                  Available {fmtNum(availableMlcns)}
                </span>
              </label>
              <div style={{ display: 'flex', gap: 8, alignItems: 'stretch' }}>
                <input
                  id="swap-amount"
                  className="input"
                  inputMode="decimal"
                  placeholder="0.00"
                  value={amount}
                  disabled={busy || !!quote}
                  onChange={(e) => { setAmount(e.target.value); resetToForm(); }}
                  style={unaffordable || tooSmall ? { borderColor: 'var(--red)' } : undefined}
                />
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ whiteSpace: 'nowrap' }}
                  disabled={busy || !!quote || availableMlcns <= 0}
                  onClick={() => {
                    const base = maxAffordableBase(availableBase);
                    setAmount(fmtMlcns(base / MICRO));
                    resetToForm();
                  }}
                >
                  Max
                </button>
              </div>
              {tooSmall && !unaffordable && (
                <div style={{ fontSize: 11.5, color: 'var(--red)', marginTop: 4, display: 'flex', alignItems: 'center', gap: 4 }}>
                  <AlertTriangle size={11} /> At least {fmtMlcns(minForOnePoint)} MALL — below that a swap is worth under one Mallpoint.
                </div>
              )}
              {unaffordable && (
                <div style={{ fontSize: 11.5, color: 'var(--red)', marginTop: 4, display: 'flex', alignItems: 'center', gap: 4 }}>
                  <AlertTriangle size={11} /> Needs {fmtMlcns(debitBase / MICRO)} including the transfer fee; you have {fmtNum(availableMlcns)}.
                </div>
              )}
              {!tooSmall && !unaffordable && !!amount && estimatedPoints > 0 && (
                <div className="tiny muted" style={{ marginTop: 4 }}>
                  ≈ {fmtNum(estimatedPoints)} Mallpoints at the current rate, plus a {fmtMlcns(feeBase / MICRO)} MALL transfer fee.
                </div>
              )}
              <div className="tiny muted" style={{ marginTop: 4 }}>
                Swapped Mallpoints count as purchased — spend them to fund campaigns on Mines or Creator Space; they cannot be converted back to Mallcoin.
              </div>
            </div>

            {/* ── step 2: the quote, once taken ── */}
            {quote && (
              <div
                style={{
                  marginBottom: 14, padding: '12px 14px', borderRadius: 'var(--radius-sm, 10px)',
                  border: `1px solid ${quoteExpired ? 'rgba(239,68,68,0.35)' : 'rgba(52,211,153,0.3)'}`,
                  background: quoteExpired ? 'rgba(239,68,68,0.06)' : 'rgba(52,211,153,0.05)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                  <Clock size={13} style={{ color: quoteExpired ? 'var(--red)' : 'var(--emerald)' }} />
                  <span style={{ fontSize: 13, fontWeight: 700 }}>
                    {quoteExpired ? 'This quote expired' : `Price locked for ${mmss(quoteMsLeft)}`}
                  </span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12.5, color: 'var(--txt-2)' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>You send</span>
                    <span className="mono">{fmtMlcns(quote.transfer.amount_mlcns)} MALL</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>Transfer fee</span>
                    <span className="mono">{fmtMlcns(quote.transfer.fee_mlcns)} MALL</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>Leaves your wallet</span>
                    <span className="mono">{fmtMlcns(quote.transfer.total_debit_mlcns)} MALL</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700, color: 'var(--emerald)' }}>
                    <span>You receive</span>
                    <span className="mono">{fmtNum(quote.points)} MLPTS</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>Rate applied</span>
                    <span className="mono">{fmtMlcns(quote.mlcns_per_point_quoted)} MALL / point</span>
                  </div>
                  {quote.points_lost_to_spread > 0 && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--txt-3)' }}>
                      <span>Entry spread ({(quote.spread_bps / 100).toFixed(2)}%)</span>
                      <span className="mono">−{fmtNum(quote.points_lost_to_spread)} points</span>
                    </div>
                  )}
                </div>
                <div className="tiny muted" style={{ marginTop: 8, wordBreak: 'break-all' }}>
                  Custody: <span className="mono">{quote.poolAddress}</span>
                </div>
              </div>
            )}

            {/* ── what the two legs mean to each other ── */}
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 11.5, color: 'var(--txt-3)', marginBottom: 14 }}>
              <Info size={12} style={{ flexShrink: 0, marginTop: 2 }} />
              <span>
                Points → Mallcoin is a <button className="btn btn-link" style={{ padding: 0, border: 'none', cursor: 'pointer', color: 'var(--cyan)', fontSize: 11.5 }} onClick={() => navigate('/wallet/points')}>scheduled conversion</button>{' '}
                because it draws on the till; Mallcoin → points is open any day, priced with the spread above.
              </span>
            </div>

            {err && (
              <div className="wo-card wo-card--error" style={{ padding: 12, marginBottom: 12, fontSize: 12.5, wordBreak: 'break-word' }}>
                {err}
              </div>
            )}

            {receipt ? (
              <div className="wo-card wo-card--success" style={{ padding: 14 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                  <CheckCircle2 size={16} style={{ color: 'var(--green)' }} />
                  <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--green)' }}>
                    {fmtNum(receipt.points)} Mallpoints added
                  </span>
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--txt-2)', lineHeight: 1.55 }}>
                  {fmtMlcns(receipt.mlcns)} MALL left your wallet and was verified on-chain before the credit.
                  {receipt.balanceAfter != null && <> Your Mallpoints balance is now {fmtNum(receipt.balanceAfter)}.</>}
                </div>
                <div className="tiny muted" style={{ marginTop: 6, fontFamily: 'var(--font-mono, monospace)', wordBreak: 'break-all' }}>
                  Transaction: {receipt.txHash}{receipt.height ? ` · block ${receipt.height}` : ''}
                </div>
                <button className="btn btn-secondary btn-sm" style={{ marginTop: 12 }} onClick={() => { setReceipt(null); resetToForm(); }}>
                  Swap again
                </button>
              </div>
            ) : (
              <>
                {/* A settle that did not finish keeps its transfer attached to the
                    quote, so the only correct next action is to re-settle that hash.
                    Offering Confirm alongside it would invite a second transfer for
                    points the first one already bought. */}
                <WalletGateNotice gate={txGate} onRetry={refreshTxGate} />
                {recoverable ? (
                  <button
                    className="btn btn-primary btn-block"
                    style={{ gap: 8, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
                    disabled={busy || txGateBlocked}
                    onClick={async () => {
                      const mnemonic = await requestMnemonic();
                      if (!mnemonic) return;
                      void settle(recoverable, mnemonic);
                    }}
                  >
                    {busy
                      ? <><span className="wo-spinner" /> Verifying on-chain and crediting…</>
                      : <>{recoverable.cta.startsWith('Check')
                        ? <RefreshCw size={14} />
                        : <ShieldCheck size={14} />} {recoverable.cta}</>}
                  </button>
                ) : (
                  <>
                    <button
                      className="btn btn-primary btn-block"
                      onClick={quote && !quoteExpired ? doSwap : doQuote}
                      disabled={txGateBlocked || busy || (!quote && (!Number.isFinite(amountNum) || amountNum <= 0 || tooSmall || unaffordable)) || quoteExpired}
                      style={{ gap: 8, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
                    >
                      {phase === 'quoting' && <><span className="wo-spinner" /> Pricing your quote…</>}
                      {phase === 'sending' && <><span className="wo-spinner" /> Broadcasting your transfer…</>}
                      {phase === 'settling' && <><span className="wo-spinner" /> Verifying on-chain and crediting…</>}
                      {!busy && quote && !quoteExpired && <><ShieldCheck size={14} /> Confirm swap of {fmtNum(pointsShown)} Mallpoints</>}
                      {!busy && (quoteExpired || !quote) && <><Repeat size={14} /> {quoteExpired ? 'New quote' : 'Get a quote'}</>}
                    </button>
                    {quote && !busy && (
                      <button className="btn btn-ghost btn-sm btn-block" style={{ marginTop: 8 }} onClick={() => { setAmount(''); resetToForm(); }}>
                        Cancel this quote
                      </button>
                    )}
                  </>
                )}
              </>
            )}
          </>
        )}
      </div>

      {/* ── the holder's own swap records ── */}
      {records.length > 0 && (
        <div className="wo-card" style={{ maxWidth: 560, marginTop: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
            <History size={14} style={{ color: 'var(--cyan)' }} />
            <span style={{ fontSize: 14, fontWeight: 700 }}>Your swaps</span>
          </div>
          {records.map((r) => {
            const label = RECORD_LABEL[r.status] || { text: r.status, color: 'var(--txt-3)' };
            return (
              <div key={r._id} style={{ display: 'flex', gap: 10, alignItems: 'baseline', padding: '8px 0', borderTop: '1px solid var(--border, rgba(255,255,255,0.08))' }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>
                    {fmtMlcns(r.mlcns)} MALL <ArrowRight size={11} style={{ display: 'inline' }} /> {fmtNum(r.points)} MLPTS
                  </div>
                  <div className="tiny muted">
                    {new Date(r.settledAt || r.createdAt).toLocaleString()}
                    {r.txHash ? ` · ${String(r.txHash).slice(0, 12)}…` : ''}
                  </div>
                  {(r.creditError || r.rejectReason) && (
                    <div className="tiny" style={{ color: 'var(--txt-3)', marginTop: 2, wordBreak: 'break-word' }}>{r.creditError || r.rejectReason}</div>
                  )}
                </div>
                <span style={{ fontSize: 11.5, fontWeight: 700, color: label.color, whiteSpace: 'nowrap' }}>{label.text}</span>
              </div>
            );
          })}
        </div>
      )}

      {/* ── the on-chain market, stated as chain fact ── */}
      <div className="wo-card" style={{ maxWidth: 560, marginTop: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
          <Droplets size={14} style={{ color: 'var(--emerald)' }} />
          <span style={{ fontSize: 14, fontWeight: 700 }}>On-chain market (x/dex)</span>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12, color: 'var(--txt-3)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span>Pools on chain</span>
            <span className="mono">{pools === null ? 'Reading…' : String(pools.length)}</span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span>Trading</span>
            <span style={{ color: dexParams ? (dexParams.paused ? 'var(--red)' : 'var(--emerald)') : 'var(--txt-3)' }}>
              {dexParams ? (dexParams.paused ? 'Paused by governance' : 'Open') : 'Checking chain…'}
            </span>
          </div>
          {dexParams && (
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>Pool fee the chain accepts</span>
              <span className="mono">{(Number(dexParams.minFee) * 100).toFixed(2)}% – {(Number(dexParams.maxFee) * 100).toFixed(2)}%</span>
            </div>
          )}
        </div>
        <div className="tiny muted" style={{ marginTop: 10, lineHeight: 1.55 }}>
          x/dex moves bank coins while your Mallcoin is held in the chain's Mallcoin ledger, so a pool opened today would trade
          coins no wallet can see. Swapping above does not touch it: your Mallcoin goes to the swap pool as an ordinary transfer
          you sign, and the Mallpoints come back once that transfer is read off the chain.
        </div>
      </div>
    </div>
  );
}
