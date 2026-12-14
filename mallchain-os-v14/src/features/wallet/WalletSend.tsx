import { useEffect, useMemo, useRef, useState } from 'react';
import { store } from '../../store/store';
import { useStoreVersion, toast, fmtMoney, fmtUnitPrice } from '../../components/ui';
import { sendMallcoinTransfer, MallcoinTxError } from '../../services/mallcoinTx';
import { receiveApi, ReceiveAmountMismatchError, type ReceiveIntentView } from '../../services/receiveApi';
import { paymentRequestsApi } from '../../services/paymentRequestsApi';
import { RateLimitError, markPinChallengeLocked } from '../../services/api';
import { isValidMallAddress } from '../../services/wallet';
import { faucetApi } from '../../services/faucetApi';
import { requestMnemonic } from '../../services/mnemonicAccess';
import { useTxGate } from '../../hooks/useTxGate';
import { TxVerificationRequiredError } from '../../services/txGate';
import WalletGateNotice from './WalletGateNotice';
import { authService } from '../../services/auth';
import { useWizard } from '../../hooks/useWizard';
import { useWalletData } from '../../hooks/useWalletData';
import { useLivePrice } from '../../hooks/useLivePrice';
import { useCurrencyConverter } from '../../services/currency';
import { AddressIdentity } from '../../components/WalletIdentity';
import { useAddressBook } from '../../hooks/useAddressBook';
import { RecipientPicker } from '../../components/RecipientPicker';
import AddressScanner, { type ScannedWallet } from '../../components/AddressScanner';
import {
  ArrowUpRight, Send, CheckCircle2, AlertTriangle, Shield,
  ArrowRight, User, Hash, Coins, Zap, ChevronRight, ExternalLink, QrCode, FileText
} from 'lucide-react';

const SEND_STEPS = ['recipient', 'review', 'authorize', 'broadcast'] as const;
type SendStep = typeof SEND_STEPS[number];

type SendData = {
  addr: string;
  amount: string;
  fee: number;
  memo: string;
};
const INITIAL_SEND_DATA: SendData = { addr: '', amount: '', fee: 0.05, memo: '' };

const STEP_META = [
  { key: 'recipient', label: 'Recipient', icon: User },
  { key: 'review', label: 'Review', icon: Hash },
  { key: 'authorize', label: 'Sign', icon: Shield },
  { key: 'broadcast', label: 'Sent', icon: CheckCircle2 },
] as const;

/** Send MALL — full flow with glassmorphism step wizard. */
export default function WalletSend() {
  useStoreVersion();
  const st = store.state;
  useWalletData(st.wallet.address || null);

  // Spending requires a verified identity, and the app says so before it asks for
  // a cipher rather than after: this notice is what the Authorize button is
  // waiting on. The server enforces the same rule (requireVerifiedKyc on
  // /api/send/mallcoins), so this is explanation, not the gate itself.
  const { gate: txGate, refresh: refreshTxGate } = useTxGate();
  const txGateBlocked = txGate.blocked && txGate.state !== 'checking';

  // Live MLCNS market price (KES midpoint from the on-chain oracle, the one
  // canonical source via useLivePrice) converted into the user's display
  // currency — the Send page shows the real-world value of what's being sent.
  const price = useLivePrice();
  const midKes = price.midKes;
  const toDisplay = useCurrencyConverter(st.prefs.currency);

  const wizard = useWizard<SendStep, SendData>({
    key: 'walletSend',
    tier: 'durable',
    steps: SEND_STEPS,
    initialData: INITIAL_SEND_DATA,
  });
  const step = wizard.step;
  const addr = wizard.data.addr;
  const setAddr = (a: string) => wizard.setData({ addr: a });
  const amount = wizard.data.amount;
  const setAmount = (a: string) => wizard.setData({ amount: a });
  const fee = wizard.data.fee;
  const setFee = (f: number) => wizard.setData({ fee: f });
  const memo = wizard.data.memo ?? '';
  const setMemo = (m: string) => wizard.setData({ memo: m });

  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [txHash, setTxHash] = useState('');
  const [scanning, setScanning] = useState(false);
  const [gasError, setGasError] = useState(false);
  // Confirmation truth for the Sent step: what waitForConfirmation actually
  // resolved with (block height / timestamp), or that the broadcast settled
  // but confirmation timed out (confirmed: false — honest "still pending"
  // copy, never a failure).
  const [confirmation, setConfirmation] = useState<{
    confirmed: boolean;
    height?: string;
    timestamp?: string;
  } | null>(null);
  // Backend 429 (limiters.financial / readLimiter): epoch ms until which the
  // send is refused. Since the identity gate replaced the send allowances, a
  // 429 here is the abuse ceiling rather than a throttled free tier, so it is
  // very rarely reached — but while one is running the Authorize button is
  // disabled with a live countdown and the cipher wall must NOT open, since
  // answering it would decrypt the phrase for a request that cannot succeed.
  const [rateLimitedUntil, setRateLimitedUntil] = useState(0);
  const [rateLimitRemaining, setRateLimitRemaining] = useState(0);

  useEffect(() => {
    if (rateLimitedUntil <= Date.now()) {
      setRateLimitRemaining(0);
      return;
    }
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((rateLimitedUntil - Date.now()) / 1000));
      setRateLimitRemaining(remaining);
      if (remaining === 0) {
        setRateLimitedUntil(0);
        markPinChallengeLocked(0, '');
      }
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [rateLimitedUntil]);

  const rateLimitClock = (seconds: number) =>
    `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  // Sign-step link handling: since the multi-wallet update, the account↔
  // wallet link is NOT a hard gate — the backend authorizes any broadcast
  // whose txBytes are signed by the sender's own key. Linking stays as a
  // best-effort so the dashboard/badge surfaces keep tracking this wallet;
  // linkRetriedRef caps the automatic link-and-retry after a 403 at exactly
  // ONE attempt.
  const linkRetriedRef = useRef(false);

  const validAddr = isValidMallAddress(addr);
  const max = st.balances.MALL;
  const { contacts: addressBook } = useAddressBook();

  // Live value of what's being inserted (amount + network fee), same
  // KES-oracle → display-currency path as the Wallet asset cards. Null
  // until the price/rate loads — the UI shows "…" rather than a guess.
  const amtNum = parseFloat(amount);
  const totalMlcns = Number.isFinite(amtNum) && amtNum > 0 ? amtNum + fee : 0;
  const totalKes = midKes !== null && totalMlcns > 0 ? totalMlcns * midKes : null;
  const totalDisplay = toDisplay(totalKes, 'KES');
  // Rate calculation: the canonical live KES midpoint converted into the
  // user's display currency, so every MALL figure on this page has its
  // real-world counterpart visible (1 MALL = X, amount = Y, total = Z).
  const rateDisplay = midKes !== null ? toDisplay(midKes, 'KES') : null;
  const amountDisplay = midKes !== null && Number.isFinite(amtNum) && amtNum > 0
    ? toDisplay(amtNum * midKes, 'KES')
    : null;
  const feeDisplay = midKes !== null ? toDisplay(fee * midKes, 'KES') : null;
  // The value box is ALWAYS rendered, so it must be able to explain WHY a fiat
  // figure is absent. Three different things can be missing and each reads
  // differently to the user: the price feed is still loading, the price feed
  // failed (midKes stays null forever — useLivePrice sets error, not a value),
  // or the price is known but the KES→display-currency FX rate has not arrived
  // yet (only possible when the display currency is not KES).
  const priceState: 'ready' | 'loading' | 'unavailable' =
    midKes !== null ? 'ready' : price.loading ? 'loading' : 'unavailable';
  const fxPending = midKes !== null && st.prefs.currency !== 'KES' && rateDisplay === null;

  const stepIdx = SEND_STEPS.indexOf(step);

  // Deep links from Receive QR codes / session links:
  // #/wallet/send?to=mall1…&amount=X opens the live network and pre-fills
  // this form. The URL always wins over whatever the persisted wizard held.
  //
  // A one-time receive code rides along as &scan=<token> and must be claimed
  // before anything is pre-filled: the code is spent by its first scanner and
  // is bound to that account, so a reload re-claims silently while a second
  // holder of the same code gets the refusal and a blank form. The address is
  // still typeable — what is refused is this link as a payment instruction.
  const [scanBlocked, setScanBlocked] = useState<string | null>(null);

  // A shared payment request rides along as &pr=<token>, with the note it names
  // arriving as &memo=. The token changes nothing about this screen's own
  // checks — it is only how the ask gets settled, by reading the transfer back
  // from the chain, the moment the broadcast lands.
  const [payRequestToken] = useState<string | null>(() => {
    const match = window.location.hash.match(/[?&]pr=([A-Za-z0-9_-]{16,64})/);
    return match ? match[1] : null;
  });
  const [payConfirm, setPayConfirm] = useState<{
    state: 'idle' | 'pending' | 'settled' | 'failed';
    message?: string;
  }>({ state: 'idle' });

  useEffect(() => {
    const h = window.location.hash;
    const linkTo = h.match(/[?&]to=(mall1[a-z0-9]{38,58})/)?.[1];
    const linkAmt = h.match(/[?&]amount=([0-9]+(?:\.[0-9]+)?)/)?.[1];
    const linkScan = h.match(/[?&]scan=([0-9a-f]{24})/i)?.[1] ?? null;
    const rawMemo = h.match(/[?&]memo=([^&]*)/)?.[1];
    const linkMemo = rawMemo
      ? (() => { try { return decodeURIComponent(rawMemo.replace(/\+/g, ' ')); } catch { return rawMemo; } })()
      : '';
    let cancelled = false;

    const prefill = (patch: Partial<SendData>) => {
      if (Object.keys(patch).length) wizard.setData(patch);
    };

    if (!linkScan) {
      prefill({
        ...(linkTo ? { addr: linkTo } : {}),
        ...(linkAmt && parseFloat(linkAmt) > 0 ? { amount: linkAmt } : {}),
        ...(linkMemo ? { memo: linkMemo.slice(0, 140) } : {}),
      });
      return;
    }

    receiveApi.claimCode(linkScan.toLowerCase()).then((r) => {
      if (cancelled) return;
      if (!r.ok) {
        setScanBlocked(r.serverMessage || r.error || 'This payment code can no longer be used. Ask the receiver to generate a new one, or type their address.');
        return;
      }
      const amt = linkAmt && parseFloat(linkAmt) > 0 ? linkAmt : r.data?.amountMlcns ? String(r.data.amountMlcns) : null;
      prefill({
        ...(linkTo ? { addr: linkTo } : {}),
        ...(amt ? { amount: amt } : {}),
        ...(linkMemo ? { memo: linkMemo.slice(0, 140) } : {}),
      });
    }).catch(() => {
      if (!cancelled) setScanBlocked("The payment code could not be checked. Type the receiver's address instead.");
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Receiver-stated amount: when the recipient activated receive with a
  // specific figure, the backend will REJECT any other amount (failing the
  // session for both sides). Surface that contract before the sender commits.
  const [recipientIntent, setRecipientIntent] = useState<ReceiveIntentView | null>(null);
  useEffect(() => {
    if (!validAddr) { setRecipientIntent(null); return; }
    let cancelled = false;
    receiveApi.getActive(addr.trim().toLowerCase())
      .then((r) => { if (!cancelled) setRecipientIntent(r.ok ? (r.data?.active ?? null) : null); })
      .catch(() => { if (!cancelled) setRecipientIntent(null); });
    return () => { cancelled = true; };
  }, [addr, validAddr]);
  const intentKes = recipientIntent && midKes !== null ? recipientIntent.amountMlcns * midKes : null;
  const intentDisplay = intentKes !== null ? toDisplay(intentKes, 'KES') : null;
  const amountMatchesIntent = !recipientIntent
    || Math.abs((Number.isFinite(amtNum) ? amtNum : -1) - recipientIntent.amountMlcns) < 1e-9;

  const review = () => {
    setErr('');
    const amt = parseFloat(amount);
    if (!validAddr) { setErr('Invalid address — expected a mall1… bech32 address.'); return; }
    if (!amt || amt <= 0) { setErr('Enter a valid amount.'); return; }
    if (amt + fee > max) { setErr(`Insufficient balance — you have ${max.toFixed(2)} MALL.`); return; }
    wizard.next();
  };

  /**
   * A scanned code fills the same fields the deep link does, so scanning on this
   * device and being scanned by another one reach the identical form state. The
   * scanned recipient is still an input, not an instruction: it goes through
   * Review (which prints the full address) and the cipher before a signature.
   */
  const applyScan = async (scan: ScannedWallet) => {
    // A one-time receive code must be spent by its first scanner — the same
    // gate the deep-link path applies — or scanning the QR inside the app
    // would leave it reusable by whoever scans next. A bare address or an
    // old link without &scan= stays claim-free.
    if (scan.scanToken) {
      try {
        const r = await receiveApi.claimCode(scan.scanToken);
        if (!r.ok) {
          setScanning(false);
          setScanBlocked(r.serverMessage || r.error || 'This payment code can no longer be used. Ask the receiver to generate a new one, or type their address.');
          return;
        }
      } catch {
        setScanning(false);
        setScanBlocked("The payment code could not be checked. Type the receiver's address instead.");
        return;
      }
    }
    const amt = scan.amount ? parseFloat(scan.amount) : NaN;
    wizard.setData(Number.isFinite(amt) && amt > 0 ? { addr: scan.address, amount: scan.amount! } : { addr: scan.address });
    setScanning(false);
    setErr('');
    toast(Number.isFinite(amt) && amt > 0
      ? `Recipient and ${scan.amount} MALL loaded from the code`
      : 'Recipient loaded from the code');
  };

  /** True for the backend's requireWalletOwnership 403 (send.js `wallet_not_linked`). */
  const isWalletNotLinkedError = (e: unknown): boolean =>
    e instanceof MallcoinTxError &&
    (e.code === 'wallet_not_linked' || /wallet_not_linked|not linked/i.test(e.message));

  /**
   * Settle the shared request this send came from.
   *
   * The chain may take a few seconds to index the new tx, so a `tx_not_found`
   * answer is retried — the broadcast hash is final, and the verification
   * itself only passes once the chain actually shows the transfer. Failure
   * here does not taint the send: the money has already moved, and the
   * requester can still confirm from their own link.
   */
  const settlePaymentRequest = async (hash: string) => {
    if (!payRequestToken) return;
    setPayConfirm({ state: 'pending' });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const result = await paymentRequestsApi.confirm(payRequestToken, hash);
      if (result.ok) {
        setPayConfirm({
          state: 'settled',
          message: result.data?.alreadySettled
            ? 'This request was already marked paid.'
            : 'The requester has been told this request is paid.',
        });
        toast('Payment request settled');
        return;
      }
      if (result.error === 'tx_not_found') {
        await new Promise((resolve) => setTimeout(resolve, 2500 * (attempt + 1)));
        continue;
      }
      setPayConfirm({
        state: 'failed',
        message: result.serverMessage || result.error || 'The request could not be marked paid',
      });
      toast('Payment sent — the request could not be marked paid automatically; the requester can verify it on chain', false);
      return;
    }
    setPayConfirm({
      state: 'failed',
      message: 'The chain has not indexed this transfer yet. The payment is on chain; the request can be confirmed from its link in a moment.',
    });
  };

  /** Signs + broadcasts + records the transfer. Throws on failure; caller handles it. */
  const broadcast = async (mnemonic: string) => {
    const result = await sendMallcoinTransfer({
      mnemonic,
      fromAddress: st.wallet.address,
      toAddress: addr,
      amountMlcns: parseFloat(amount),
      memo: memo.trim() || undefined,
    });
    store.applyTx({
      type: 'send', amount: parseFloat(amount), asset: 'MALL', kind: 'debit', to: addr, fee,
      note: `Sent ${amount} MALL to ${addr.slice(0, 10)}…`,
      notifTitle: `Sent ${amount} MALL`, notifKind: 'transaction', notifCategory: 'transactions',
      activityText: `Sent ${amount} MALL to ${addr.slice(0, 10)}…`,
    });
    setTxHash(result.txHash);
    setConfirmation({ confirmed: result.confirmed !== false, height: result.height, timestamp: result.timestamp });
    // Settlement of a shared request runs behind the Sent screen; the transfer
    // itself never waits on it.
    void settlePaymentRequest(result.txHash);
    // A send that got this far proves the limiter window has passed — clear any
    // stale rate-limit state so the next authorize isn't gated.
    setRateLimitedUntil(0);
    setRateLimitRemaining(0);
    markPinChallengeLocked(0, '');
    setBusy(false);
    toast(
      result.confirmed === false
        ? 'Broadcast succeeded — confirmation still pending'
        : result.height
          ? `Confirmed on-chain at height ${result.height}`
          : 'Transaction confirmed on-chain'
    );
    wizard.next();
  };

  const authorize = async () => {
    if (!st.wallet.address) {
      toast('No wallet connected yet — open Connect wallet to import or create one first', false);
      return;
    }
    // NOTE: deliberately NOT gated on pinEncryptedMnemonic anymore. When the
    // account is signed in but this device holds no wallet keys (post-logout
    // store.reset(), or a second device — /me seeds the address only), the
    // CipherChallenge host detects the missing ciphertext and shows an
    // actionable "no wallet keys on this device → connect wallet" card,
    // instead of the old vague "no wallet connected" toast that made
    // connected users think the send itself failed.
    // Hard gate: while the backend rate limit runs, the cipher wall must
    // not even open — no re-prompting, no burned unlock attempts on requests
    // that cannot succeed.
    if (rateLimitedUntil > Date.now()) return;
    const mnemonic = await requestMnemonic();
    if (!mnemonic) return;

    setBusy(true);
    setErr('');
    setGasError(false);
    linkRetriedRef.current = false;

    const address = st.wallet.address;

    // Multi-wallet: the backend now authorizes any broadcast whose txBytes
    // are signed by the sender's own key, so the account↔wallet link is
    // best-effort, never a gate. If this wallet isn't the account's linked
    // one, complete the link quietly (reusing the PIN-decrypted mnemonic —
    // no second prompt) so dashboards/badges keep tracking it; any failure
    // there just logs and the send proceeds regardless.
    if (!st.wallet.linkedOnServer) {
      const me = await authService.getServerWalletLink();
      if (me.ok && me.address === address) {
        store.state.wallet.linkedOnServer = true;
        store.commit();
      } else {
        const link = await authService.linkWallet(address, { mnemonic });
        if (!link.ok && link.reason !== 'pin_cancelled') {
          // Refusing the link does not stop this send — the broadcast is
          // authorized by the signature, and an account that held this wallet
          // before the verification rule keeps spending from it. What it does
          // mean is the account never records the address, so say which of the
          // two it was rather than logging one line for both.
          console.info('[WalletSend] best-effort link skipped:',
            link.reason === 'kyc_verification_required'
              ? 'this account needs identity verification before the link can continue'
              : link.reason === 'wallet_owner_verification_required'
                ? 'the current wallet owner must verify before approving a cross-account link'
                : link.reason);
        }
      }
    }

    try {
      await broadcast(mnemonic);
    } catch (e) {
      if (e instanceof TxVerificationRequiredError) {
        // The server's identity gate answered 403 mid-flight. reportKycRejection
        // has already refreshed the client verdict, so the notice above the
        // buttons now explains it; repeating it as a generic failure would
        // imply the send was tried and rejected for some other reason.
        setBusy(false);
        return;
      }
      if (e instanceof RateLimitError) {
        // 429 (broadcast limiter or persistent status-limiter 429s): show the
        // exact cool-down window and gate the PIN UI — this is NOT a failure
        // and must not render like one.
        setBusy(false);
        const until = Date.now() + e.retryAfterSeconds * 1000;
        setRateLimitedUntil(until);
        markPinChallengeLocked(until, e.message);
        return;
      }
      if (e instanceof ReceiveAmountMismatchError) {
        // The receiver had stated an exact amount and this send deviated —
        // both the sender's send and the receiver's session are now failed
        // server-side. Say exactly that, with the figure to match next time.
        setBusy(false);
        const message = e.message;
        setErr(message);
        toast(message, false);
        wizard.goTo('recipient');
        return;
      }
      if (e instanceof MallcoinTxError && e.code === 'NO_ON_CHAIN_HISTORY') {
        setBusy(false);
        setGasError(true);
        return;
      }
      if (isWalletNotLinkedError(e)) {
        // The best-effort link passed but the server still says unlinked
        // (e.g. the /me read raced a link rotation). Exactly ONE explicit
        // link-and-retry; if that still fails, surface it as a plain error —
        // with signed-tx authorization the link is a bookkeeping nicety, not
        // a spending gate, so there's no separate "link required" state.
        if (!linkRetriedRef.current) {
          linkRetriedRef.current = true;
          store.state.wallet.linkedOnServer = false;
          store.commit();
          const link = await authService.linkWallet(address, { mnemonic });
          if (link.ok) {
            try {
              await broadcast(mnemonic);
              return;
            } catch {
              // retry's broadcast failed again — fall through to the message
            }
          }
        }
        setBusy(false);
        const message = "Couldn't complete this send — the network didn't accept your wallet's signature for this address. Double-check you're sending from the wallet that holds the funds.";
        setErr(message);
        toast(message, false);
        return;
      }
      setBusy(false);
      const message = e instanceof MallcoinTxError || e instanceof Error ? e.message : 'Failed to send';
      setErr(message);
      toast(message, false);
    }
  };

  const [gettingGas, setGettingGas] = useState(false);
  const getGas = async () => {
    if (!st.wallet.address) return;
    setGettingGas(true);
    const res = await faucetApi.fundGas(st.wallet.address);
    setGettingGas(false);
    if (res.ok) {
      toast('Network fee tokens received — you can retry now');
      setGasError(false);
    } else {
      toast(res.error || 'Could not get network fee tokens right now', false);
    }
  };

  if (step === 'broadcast') {
    const amt = parseFloat(amount);
    const confirmed = !!confirmation?.confirmed;
    const height = confirmation?.height;
    const heroTitle = confirmed
      ? height
        ? `Sent — confirmed on-chain at height ${height}`
        : 'Sent — confirmed on-chain'
      : 'Sent — broadcast to network';
    return (
      <div className="wo-page">
        <div className="wo-hero">
          <div className="wo-hero-icon" style={{ background: 'rgba(34, 197, 94, 0.12)' }}>
            <CheckCircle2 size={24} style={{ color: 'var(--green)' }} />
          </div>
          <div className="wo-hero-body">
            <h1 className="wo-hero-title text-gradient">{heroTitle}</h1>
            <div className="wo-hero-sub">
              {confirmed
                ? height
                  ? `Block ${height}${confirmation?.timestamp ? ` · ${confirmation.timestamp}` : ''}`
                  : 'Your transfer is included in a block'
                : 'Confirmation is still pending — the last block has not sealed yet'}
            </div>
          </div>
        </div>

        <div className="wo-card wo-card--success">
          <div className="wo-status">
            <div className="wo-status-icon wo-status-icon--success">
              <CheckCircle2 size={28} />
            </div>
            <div className="wo-status-title">Sent {amt} MALL</div>
            {confirmed ? (
              <div className="wo-status-text">
                {height
                  ? `Your transaction was included in block ${height} and is confirmed on-chain.`
                  : 'Your transaction is confirmed on-chain.'}
              </div>
            ) : (
              <div className="wo-info wo-info--tip" role="status" style={{ maxWidth: 460 }}>
                <AlertTriangle size={14} className="wo-info-icon" />
                <span>
                  Broadcast succeeded — confirmation still pending; funds may already have
                  arrived. Check Transactions.
                </span>
              </div>
            )}
            {txHash && (
              <div className="wo-hash" style={{ maxWidth: 360 }}>
                {txHash}
              </div>
            )}
            {payRequestToken && (
              <div
                className={'wo-info ' + (payConfirm.state === 'failed' ? 'wo-info--error' : 'wo-info--tip')}
                style={{ marginTop: 12, maxWidth: 460 }}
                role="status"
              >
                {payConfirm.state === 'settled' ? (
                  <CheckCircle2 size={14} className="wo-info-icon" />
                ) : payConfirm.state === 'failed' ? (
                  <AlertTriangle size={14} className="wo-info-icon" />
                ) : (
                  <Zap size={14} className="wo-info-icon" />
                )}
                <span>
                  {payConfirm.state === 'idle' && 'This send answers a shared payment request.'}
                  {payConfirm.state === 'pending' && 'Marking the payment request as paid…'}
                  {payConfirm.state === 'settled' && (payConfirm.message || 'Payment request settled.')}
                  {payConfirm.state === 'failed' && (payConfirm.message || 'The request could not be marked paid automatically.')}
                </span>
              </div>
            )}
          </div>
          <div className="wo-actions" style={{ marginTop: 16 }}>
            <button className="btn btn-ghost" onClick={() => { wizard.reset(); navigate(txHash ? `/receipt/${txHash}` : '/explorer'); }}>
              <ExternalLink size={13} style={{ marginRight: 6 }} />
              {txHash ? 'View receipt' : 'Explorer'}
            </button>
            <button className="btn btn-ghost" onClick={() => { wizard.reset(); navigate('/transactions'); }}>
              Transactions
            </button>
            <button className="btn btn-primary" onClick={() => { wizard.reset(); navigate('/wallet'); }}>
              Back to Wallet
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="wo-page">
      {/* Hero */}
      <div className="wo-hero">
        <div className="wo-hero-icon" style={{ background: 'rgba(74, 222, 128, 0.12)' }}>
          <ArrowUpRight size={24} style={{ color: 'var(--green-2)' }} />
        </div>
        <div className="wo-hero-body">
          <h1 className="wo-hero-title text-gradient">Send MALL</h1>
          <div className="wo-hero-sub">Transfer Mallcoins to any bech32 address</div>
        </div>
      </div>

      {/* Step Indicator */}
      <div className="wo-steps">
        {STEP_META.map((s, i) => {
          const isActive = i === stepIdx;
          const isDone = i < stepIdx;
          const cls = isDone ? 'done' : isActive ? 'active' : '';
          return (
            <div key={s.key} style={{ display: 'contents' }}>
              <div className={`wo-step ${cls}`}>
                <div className="wo-step-dot">
                  {isDone ? <CheckCircle2 size={13} /> : <s.icon size={13} />}
                </div>
                <span>{s.label}</span>
              </div>
              {i < STEP_META.length - 1 && (
                <div className={`wo-step-line ${isDone ? 'done' : ''}`} />
              )}
            </div>
          );
        })}
      </div>

      {/* Step Content */}
      <div className="wo-card card-glow bg-gradient-card">
        {step === 'recipient' && (
          <>
            {scanBlocked && (
              <div
                role="alert"
                style={{
                  display: 'flex', gap: 8, alignItems: 'flex-start', padding: 12, borderRadius: 10,
                  background: 'rgba(193, 88, 77, 0.08)', border: '1px solid rgba(193, 88, 77, 0.35)',
                  color: 'var(--red-2)', fontSize: 13, lineHeight: 1.5, marginBottom: 12,
                }}
              >
                <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                <span>{scanBlocked}</span>
              </div>
            )}
            <div className="field">
              <label htmlFor="send-recipient">
                <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <User size={13} style={{ color: 'var(--txt-3)' }} />
                  Recipient address
                </span>
              </label>
              <input
                id="send-recipient"
                className={'input mono' + (addr && !validAddr ? ' err' : '')}
                placeholder="mall1… (bech32 address)"
                value={addr}
                onChange={(e) => setAddr(e.target.value)}
                aria-invalid={addr ? !validAddr : undefined}
                aria-describedby="send-recipient-hint"
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
              />
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setScanning(true)}
                  style={{ gap: 6, display: 'inline-flex', alignItems: 'center' }}
                >
                  <QrCode size={13} /> Scan a wallet
                </button>
                <RecipientPicker contacts={addressBook} value={addr} onChange={setAddr} label="Choose contact" />
              </div>
              {scanning && (
                <AddressScanner open={scanning} onClose={() => setScanning(false)} onScanned={applyScan} />
              )}
              <div id="send-recipient-hint">
                {addr && !validAddr && (
                  <div className="hint" style={{ color: 'var(--red-2)', display: 'flex', alignItems: 'center', gap: 4 }} role="alert">
                    <AlertTriangle size={11} /> Invalid address format
                  </div>
                )}
                {validAddr && (
                  <div className="hint" style={{ color: 'var(--green-2)', display: 'flex', alignItems: 'center', gap: 4 }}>
                    <CheckCircle2 size={11} /> Valid address
                  </div>
                )}
              </div>
            </div>

            <div className="field">
              <label htmlFor="send-amount">
                <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Coins size={13} style={{ color: 'var(--txt-3)' }} />
                  Amount (MALL)
                </span>
                <span className="tiny muted" style={{ float: 'right', fontWeight: 400 }}>
                  Balance: {max.toFixed(2)}
                </span>
              </label>
              <input
                id="send-amount"
                className="input"
                type="number"
                inputMode="decimal"
                min={0}
                step="any"
                placeholder="0.00"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
              />
              <button
                className="btn btn-ghost btn-sm mt"
                onClick={() => setAmount(String(Math.max(0, max - fee)))}
                style={{ alignSelf: 'flex-start' }}
              >
                <Zap size={11} style={{ marginRight: 4 }} /> Max
              </button>
              <div className="wo-value-box" data-state={priceState}>
                <div className="wo-value-top">
                  <div className="wo-value-figure">
                    {amountDisplay !== null
                      ? fmtMoney(amountDisplay, st.prefs.currency)
                      : <span className="wo-value-dash">—</span>}
                  </div>
                  <div className="wo-value-caption">
                    {Number.isFinite(amtNum) && amtNum > 0
                      ? <>real-world value of <b>{amtNum} MALL</b> at the live price</>
                      : 'The fiat value of what you type appears here'}
                  </div>
                </div>
                <div className="wo-value-lines">
                  <div className="wo-value-line">
                    <span>Live rate</span>
                    <b>{rateDisplay !== null ? `1 MALL ≈ ${fmtUnitPrice(rateDisplay, st.prefs.currency)}` : 'not loaded'}</b>
                  </div>
                  <div className="wo-value-line">
                    <span>Network fee</span>
                    <b>
                      {fee.toFixed(2)} MALL
                      {feeDisplay !== null && <> ≈ {fmtUnitPrice(feeDisplay, st.prefs.currency)}</>}
                    </b>
                  </div>
                  <div className="wo-value-line wo-value-line--total">
                    <span>Total incl. fee</span>
                    <b>
                      {totalMlcns > 0 ? totalMlcns.toFixed(2) : '0.00'} MALL
                      {totalDisplay !== null && <> ≈ {fmtMoney(totalDisplay, st.prefs.currency)}</>}
                    </b>
                  </div>
                </div>
                <div className="wo-value-state" role="status">
                  {priceState === 'ready' && !fxPending && (
                    <>Midpoint of the on-chain buy/sell prices · refreshed every 30&nbsp;s.</>
                  )}
                  {priceState === 'ready' && fxPending && (
                    <>Live price loaded · waiting on the KES → {st.prefs.currency} exchange rate to show fiat.</>
                  )}
                  {priceState === 'loading' && (
                    <>Loading the live MALL price from the on-chain market feed…</>
                  )}
                  {priceState === 'unavailable' && (
                    <>
                      <AlertTriangle size={11} style={{ marginRight: 4, verticalAlign: -1 }} />
                      Live price unavailable — the market feed could not be read, so no fiat figure is
                      guessed. Token amounts stay exact; the page re-reads the feed every 30&nbsp;s and
                      fills these figures as soon as it answers.
                    </>
                  )}
                </div>
              </div>
            </div>

            <div className="field">
              <label htmlFor="send-memo">
                <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <FileText size={13} style={{ color: 'var(--txt-3)' }} />
                  Note (optional)
                </span>
                <span className="tiny muted" style={{ float: 'right', fontWeight: 400 }}>
                  {memo.length}/140
                </span>
              </label>
              <input
                id="send-memo"
                className="input"
                type="text"
                maxLength={140}
                placeholder="What is this for? Travels on chain with the transfer"
                value={memo}
                onChange={(e) => setMemo(e.target.value)}
              />
              <div className="hint">
                Written into the transaction itself, so both sides and the explorer see the same note.
              </div>
            </div>

            <div className="field">
              <label htmlFor="send-fee">
                <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Zap size={13} style={{ color: 'var(--txt-3)' }} />
                  Network fee
                </span>
                <span className="tiny muted" style={{ float: 'right', fontWeight: 400 }}>
                  {fee.toFixed(2)} MALL
                </span>
              </label>
              <input
                id="send-fee"
                type="range"
                min={0.01}
                max={0.5}
                step={0.01}
                value={fee}
                aria-valuetext={`${fee.toFixed(2)} MALL`}
                onChange={(e) => setFee(parseFloat(e.target.value))}
                style={{ width: '100%', accentColor: 'var(--section-accent)' }}
              />
            </div>

            {recipientIntent && (
              <div
                className={amountMatchesIntent ? 'wo-info wo-info--tip' : 'wo-info wo-info--error'}
                style={{ marginBottom: 12 }}
                role="status"
              >
                <Shield size={14} className="wo-info-icon" />
                <span>
                  <b>Receiver stated an exact amount:</b> {recipientIntent.amountMlcns} MALL
                  {intentDisplay !== null && <> (≈ {fmtMoney(intentDisplay, st.prefs.currency)} at live rate)</>}
                  {recipientIntent.note ? ` — "${recipientIntent.note}"` : ''}.
                  {amountMatchesIntent
                    ? ' Your amount matches — this send will be accepted.'
                    : ' Sending any other amount will FAIL for both parties — tap "Use exact amount" to match.'}
                </span>
                {!amountMatchesIntent && (
                  <button
                    className="btn btn-ghost btn-sm"
                    style={{ marginLeft: 8 }}
                    onClick={() => setAmount(String(recipientIntent.amountMlcns))}
                  >
                    Use exact amount
                  </button>
                )}
              </div>
            )}

            {err && (
              <div className="wo-info wo-info--error" style={{ marginBottom: 12 }}>
                <AlertTriangle size={14} className="wo-info-icon" />
                <span>{err}</span>
              </div>
            )}

            {/* Shown before the cipher wall is ever offered, so the reason a send
                stops is visible in the form rather than only as a toast. */}
            <WalletGateNotice gate={txGate} onRetry={refreshTxGate} />

            <div className="wo-actions">
              <button className="btn btn-primary btn-block" onClick={review}>
                Review transaction <ChevronRight size={14} style={{ marginLeft: 4 }} />
              </button>
            </div>
          </>
        )}

        {step === 'review' && (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16 }}>
              <Hash size={16} style={{ color: 'var(--section-accent)' }} />
              <h2 style={{ fontSize: 16, fontWeight: 700 }}>Transaction Summary</h2>
            </div>

            <div className="wo-summary">
              <div className="wo-summary-row">
                <span className="wo-summary-label">
                  <User size={13} /> To
                </span>
                <span className="wo-summary-value mono" style={{ fontSize: 12 }}>
                  {/* Who is about to be paid, when their account is public —
                      the last chance to notice it is the wrong person. */}
                  <AddressIdentity address={addr} label="To" size={18} />
                </span>
              </div>
              <div className="wo-summary-row">
                <span className="wo-summary-label">
                  <Send size={13} /> Amount
                </span>
                <span className="wo-summary-value">{amount} MALL{amountDisplay !== null && (
                    <span className="muted" style={{ fontWeight: 400, marginLeft: 8 }}>
                      ≈ {fmtMoney(amountDisplay, st.prefs.currency)}
                    </span>
                  )}</span>
              </div>
              {memo.trim() && (
                <div className="wo-summary-row">
                  <span className="wo-summary-label">
                    <FileText size={13} /> Note
                  </span>
                  <span className="wo-summary-value" style={{ maxWidth: '60%' }}>“{memo.trim()}”</span>
                </div>
              )}
              <div className="wo-summary-row">
                <span className="wo-summary-label">
                  <Zap size={13} /> Network fee
                </span>
                <span className="wo-summary-value">{fee.toFixed(2)} MALL</span>
              </div>
              <div className="wo-summary-row total">
                <span className="wo-summary-label">Total</span>
                <span className="wo-summary-value">
                  {(parseFloat(amount) + fee).toFixed(2)} MALL
                  {totalDisplay !== null && (
                    <span className="muted" style={{ fontWeight: 400, marginLeft: 8 }}>
                      ≈ {fmtMoney(totalDisplay, st.prefs.currency)}
                    </span>
                  )}
                </span>
              </div>
              {midKes !== null && (
                <div className="wo-summary-row">
                  <span className="wo-summary-label">
                    <Coins size={13} /> Live rate applied
                  </span>
                  <span className="wo-summary-value">
                    1 MALL ≈ {fmtUnitPrice(rateDisplay!, st.prefs.currency)}
                  </span>
                </div>
              )}
              {midKes === null && (
                <div className="wo-summary-row">
                  <span className="wo-summary-label">
                    <Coins size={13} /> Fiat value
                  </span>
                  <span className="wo-summary-value muted" style={{ fontWeight: 400 }}>
                    {priceState === 'loading'
                      ? 'price still loading — token amounts only'
                      : 'live price unavailable — token amounts only'}
                  </span>
                </div>
              )}
              {recipientIntent && (
                <div className="wo-summary-row" style={amountMatchesIntent ? undefined : { background: 'rgba(193, 88, 77, 0.12)', borderRadius: 8 }}>
                  <span className="wo-summary-label">
                    <Shield size={13} /> Receiver stated
                  </span>
                  <span className="wo-summary-value">
                    {recipientIntent.amountMlcns} MALL
                    <span className="muted" style={{ fontWeight: 400, marginLeft: 8 }}>
                      {amountMatchesIntent
                        ? '· amount matches ✓'
                        : `· YOU ENTERED ${amtNum} — this send will be REJECTED and the receiver's session will fail`}
                    </span>
                  </span>
                </div>
              )}
            </div>

            <div className="wo-actions" style={{ marginTop: 16 }}>
              <button className="btn btn-ghost" onClick={() => wizard.back()}>
                Back
              </button>
              <button className="btn btn-primary" onClick={() => wizard.next()}>
                Continue to sign <ArrowRight size={14} style={{ marginLeft: 4 }} />
              </button>
            </div>
          </>
        )}

        {step === 'authorize' && (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16 }}>
              <Shield size={16} style={{ color: 'var(--section-accent)' }} />
              <h2 style={{ fontSize: 16, fontWeight: 700 }}>Authorize Transaction</h2>
            </div>

            <div className="wo-info wo-info--tip" style={{ marginBottom: 16 }}>
              <Shield size={14} className="wo-info-icon" />
              <span>Tap your cipher glyphs on the wall and confirm — the instant your cipher verifies, this transaction is signed and broadcast, no further steps.</span>
            </div>

            {rateLimitRemaining > 0 && (
              <div className="wo-info wo-info--error" style={{ marginBottom: 12 }} role="alert">
                <AlertTriangle size={14} className="wo-info-icon" />
                <span>Too many sends — try again in {rateLimitClock(rateLimitRemaining)}</span>
              </div>
            )}

            {busy && (
              <div className="wo-info wo-info--tip" style={{ marginBottom: 12 }} role="status">
                <Zap size={14} className="wo-info-icon" />
                <span>Broadcast — validating in next block (~5s)</span>
              </div>
            )}

            {err && (
              <div className="wo-info wo-info--error" style={{ marginBottom: 12 }}>
                <AlertTriangle size={14} className="wo-info-icon" />
                <span>{err}</span>
              </div>
            )}

            {gasError && (
              <div className="wo-card wo-card--warning" style={{ marginBottom: 12, padding: 14 }}>
                <div style={{ fontSize: 13, color: 'var(--txt-2)', marginBottom: 10 }}>
                  Your wallet needs network fee tokens before it can send — separate from your MALL balance and only needed once.
                </div>
                <button className="btn btn-primary btn-sm" disabled={gettingGas} onClick={getGas}>
                  {gettingGas && <span className="wo-spinner" style={{ width: 14, height: 14, marginRight: 6, display: 'inline-block' }} />}
                  <Zap size={12} style={{ marginRight: 4 }} /> Get fee tokens
                </button>
              </div>
            )}

            <WalletGateNotice gate={txGate} onRetry={refreshTxGate} />

            <div className="wo-actions">
              <button className="btn btn-ghost" onClick={() => wizard.back()}>Back</button>
              <button
                className="btn btn-primary"
                disabled={busy || rateLimitRemaining > 0 || txGateBlocked}
                onClick={authorize}
              >
                {busy && <span className="wo-spinner" style={{ width: 14, height: 14, marginRight: 6, display: 'inline-block' }} />}
                <Shield size={14} style={{ marginRight: 6 }} /> Authorize & broadcast
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function navigate(p: string) {
  window.location.hash = '#' + p;
}
