/**
 * WalletUnlockGate — hides a wallet surface until this tab has unlocked it.
 *
 * Wraps the routes that show or move funds (see `requiresWalletUnlock` in
 * router.tsx). The decision itself lives in services/walletUnlock.ts; this is
 * the state a person sees when that answer is "not yet".
 *
 * A device with no key material here (`hasLocalWalletKeys()` false) is passed
 * straight through: it is showing its account's linked address read-only,
 * which is the same information the dashboard already carries, and there is no
 * local secret to verify — the cipher wall would answer "no wallet on this
 * device" and the page would become unreachable rather than protected.
 */
import { useEffect, useRef, useState } from 'react';
import { Lock, ShieldCheck, Wallet } from 'lucide-react';
import { store } from '../store/store';
import { useStoreVersion } from '../components/ui';
import { DisconnectWalletButton } from '../features/wallet/DisconnectWalletButton';
import { unlockWalletSession, useWalletUnlocked } from '../services/walletUnlock';

export default function WalletUnlockGate({
  children,
  navigate,
}: {
  children: React.ReactNode;
  navigate: (p: string) => void;
}) {
  useStoreVersion();
  const unlocked = useWalletUnlocked();
  const needsSecret = store.hasLocalWalletKeys();
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!unlocked && needsSecret) buttonRef.current?.focus();
  }, [unlocked, needsSecret]);

  if (!needsSecret || unlocked) return <>{children}</>;

  const retry = async () => {
    setBusy(true);
    setRefused(false);
    const ok = await unlockWalletSession();
    setBusy(false);
    if (!ok) setRefused(true);
  };

  // Name the secret this device actually holds. A wallet enrolled with only a
  // numeric PIN is not enrolled in a cipher, and promising it one reads as a
  // lockout to the person standing at the gate.
  const enrolled = store.getEnrolledWalletMethods();
  const secretLabel = enrolled.length === 1
    ? (enrolled[0] === 'pin' ? 'PIN' : 'cipher')
    : enrolled.length >= 2 ? 'PIN or cipher' : 'cipher';

  return (
    <div>
      <div className="wo-hero">
        <div className="wo-hero-icon" style={{ background: 'rgba(243, 186, 47, 0.1)', color: 'var(--gold)' }}>
          <Lock size={22} />
        </div>
        <div className="wo-hero-body">
          <div className="wo-hero-title text-gradient">Unlock your wallet</div>
          <div className="wo-hero-sub">This device holds the signing keys, so the wallet stays sealed until you confirm your {secretLabel}</div>
        </div>
      </div>

      <div className="wo-card" style={{ maxWidth: 560 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
          <Wallet size={15} style={{ color: 'var(--cyan)' }} />
          <strong style={{ fontSize: 14 }}>What unlocking shows you</strong>
        </div>
        <ul style={{ margin: '0 0 14px', paddingLeft: 18, fontSize: 12.5, color: 'var(--txt-2)', lineHeight: 1.7 }}>
          <li>Your full wallet address and the receive QR</li>
          <li>Balances and transaction history on this account</li>
          <li>Send, swap, withdraw and Mallpoints actions</li>
        </ul>
        <p style={{ margin: '0 0 14px', fontSize: 12.5, color: 'var(--txt-3)', lineHeight: 1.6 }}>
          Until then this page shows nothing — not a masked address, not a balance. Cancelling the {secretLabel}
          leaves it that way, and reloading locks it again.
        </p>
        {refused && (
          <div className="wo-info" style={{ marginBottom: 12 }}>
            <ShieldCheck size={14} style={{ color: 'var(--gold)' }} />
            <span style={{ fontSize: 12.5 }}>
              Still locked — the wallet was not opened, and nothing about it is shown.
            </span>
          </div>
        )}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button ref={buttonRef} className="btn btn-primary" onClick={retry} disabled={busy} style={{ gap: 6, display: 'inline-flex', alignItems: 'center' }}>
            <Lock size={13} /> {busy ? `Waiting for your ${secretLabel}…` : `Unlock with your ${secretLabel}`}
          </button>
          <button
            className="btn btn-ghost"
            onClick={() => navigate('/wallet/connect')}
            style={{ gap: 6, display: 'inline-flex', alignItems: 'center' }}
          >
            Connect a different wallet
          </button>
        </div>

        {/* The page this gate replaced used to be the only way to remove a wallet
            from a device, so sealing it had to leave its own exit: someone who
            has lost the cipher still has to be able to take the keys off this
            browser. Removal needs no secret — the phrase does the restoring. */}
        <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
          <div style={{ fontSize: 12, color: 'var(--txt-3)', marginBottom: 8 }}>
            Lost your cipher? You can remove this wallet from this device without it. Your account stays signed in and
            your funds stay on-chain under the wallet address.
          </div>
          <DisconnectWalletButton className="btn btn-ghost btn-sm" />
        </div>
      </div>
    </div>
  );
}
