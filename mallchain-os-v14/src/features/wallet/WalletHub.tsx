import { useEffect, useState } from 'react';
import { store } from '../../store/store';
import { useStoreVersion, fmtNum, fmtMoney, toast } from '../../components/ui';
import { useWalletData } from '../../hooks/useWalletData';
import { useLivePrice } from '../../hooks/useLivePrice';
import { useCurrencyConverter, type FiatUnit } from '../../services/currency';
import { authService } from '../../services/auth';
import { LoadingState } from '../../components/LoadingState';
import { useWalletGate, reportLinkFailure, linkAttemptGuard } from './walletGate';
import { lockWalletSession } from '../../services/walletUnlock';
import WalletGateNotice from './WalletGateNotice';
import { AccountPicture, AddressIdentity } from '../../components/WalletIdentity';
import { networkLabel, useNetworkSnapshot } from '../../hooks/useNetworkIdentity';
import {
  ArrowUpRight, ArrowDownLeft, CreditCard, Building2, Sparkles,
  Repeat, Clock, BarChart3, Wallet, Copy, ExternalLink, Settings, Lock, Banknote,
  ContactRound, HandCoins
} from 'lucide-react';

/**
 * Wallet — portfolio overview with glassmorphism asset cards,
 * quick-action tiles, and recent activity. Leverages [data-section="wallet"]
 * emerald accent from global.css.
 */
export default function WalletHub({ navigate }: { navigate: (p: string) => void }) {
  useStoreVersion();
  const st = store.state;
  const cur = st.prefs.currency;
  const toDisplay = useCurrencyConverter(cur);
  const localWalletAddress = st.wallet.address;
  const displayWalletAddress = store.getDisplayWalletAddress();
  const canSign = store.hasLocalWalletKeys();
  const accountWalletLinked = !!st.user.walletAddress;
  const walletAddress = displayWalletAddress;
  const walletCreatedAt = st.wallet.createdAt;

  const { balance, loading, error, retry } = useWalletData(walletAddress);
  // Same shared snapshot the top bar reads, so the wallet's own "Network" row
  // cannot disagree with the chip next to the user's name.
  const netSnap = useNetworkSnapshot();
  // Wallet access is open to signed-in accounts. Cash-outs and cross-account
  // links enforce verification separately at their own action boundaries.
  const { gate, refresh: refreshGate } = useWalletGate();

  // Wallet age is a server fact, not a browser fact. `st.wallet.createdAt`
  // only exists for wallets created in this tab, which is why this row read
  // "Unknown" for every linked wallet. The backend stamps
  // `User.walletLinkedAt` when an address is linked
  // (authController.linkWallet) and counts the cash-out waiting period from
  // it, so the number shown here is the same one that decides withdrawals —
  // not a local value a tab could move backwards.
  const [serverWalletSince, setServerWalletSince] = useState<{ at: number; reference: 'walletLinkedAt' | 'accountCreatedAt' } | null>(null);

  useEffect(() => {
    if (!walletAddress) {
      setServerWalletSince(null);
      return;
    }
    let cancelled = false;
    authService.getServerWalletLink().then((res) => {
      // Only trust the clock when the server is talking about *this* address —
      // a multi-wallet account must not borrow another wallet's age.
      if (cancelled || !res.ok || !res.address || res.address !== walletAddress) return;
      const fromLink = res.linkedAt ? Date.parse(res.linkedAt) : NaN;
      if (!Number.isNaN(fromLink)) {
        setServerWalletSince({ at: fromLink, reference: 'walletLinkedAt' });
        return;
      }
      const fromAccount = res.accountCreatedAt ? Date.parse(res.accountCreatedAt) : NaN;
      if (!Number.isNaN(fromAccount)) setServerWalletSince({ at: fromAccount, reference: 'accountCreatedAt' });
    });
    return () => { cancelled = true; };
  }, [walletAddress]);

  const getWalletAge = () => {
    const since = serverWalletSince?.at ?? walletCreatedAt;
    if (!since) return 'Unknown';
    const now = Date.now();
    const diff = now - since;
    const days = Math.floor(diff / (1000 * 60 * 60 * 24));
    if (days === 0) return 'Today';
    if (days === 1) return '1 day';
    if (days < 30) return `${days} days`;
    if (days < 365) return `${Math.floor(days / 30)}mo`;
    return `${Math.floor(days / 365)}y`;
  };

  const { midKes, pointPriceKes } = useLivePrice();

  const hasDisplayWallet = !!walletAddress;

  // Account linkage and device signing capability are separate facts. A
  // server-linked address can be displayed read-only; only local key material
  // can authorize Send/Withdraw/Swap on this device.
  const [linkingWallet, setLinkingWallet] = useState(false);
  const linkWalletNow = async () => {
    if (!walletAddress || linkingWallet) return;
    if (!canSign) {
      navigate('/wallet/connect');
      return;
    }
    // The wallet door and the action-specific server checks share one verdict.
    // Keep this guard for stale signed-out state and future action restrictions.
    const refused = linkAttemptGuard(gate, walletAddress);
    if (refused) { toast(refused, false); return; }
    setLinkingWallet(true);
    const res = await authService.linkWallet(walletAddress);
    setLinkingWallet(false);
    if (res.ok) toast('Wallet linked to your account');
    else reportLinkFailure(res.reason);
  };

  const realBalance = balance || {
    address: walletAddress,
    MALL: st.balances.MALL,
    MLPTS: st.balances.MLPTS,
    USD_M: st.balances.USD_M,
  };

  const mallLocked = balance?.MALL_LOCKED ?? 0;
  const mallUnlockTime = balance?.MALL_UNLOCK_TIME ?? null;

  interface Asset { sym: string; name: string; val: number; fiat: number | null; fiatFrom: FiatUnit; gradient: string; accentColor: string; iconBg: string; note: string | null }

  const assets: Asset[] = [
    {
      sym: 'MALL',
      name: 'Mallcoin',
      val: realBalance.MALL,
      fiat: midKes !== null ? realBalance.MALL * midKes : null,
      fiatFrom: 'KES',
      gradient: 'linear-gradient(135deg, rgba(243, 186, 47, 0.15), rgba(243, 186, 47, 0.05))',
      accentColor: 'var(--gold)',
      iconBg: 'rgba(243, 186, 47, 0.12)',
      note: mallLocked > 0
        ? `${fmtNum(mallLocked)} locked${mallUnlockTime ? ` until ${new Date(mallUnlockTime).toLocaleDateString()}` : ''}`
        : null,
    },
    {
      sym: 'MLPTS',
      name: 'Mallpoints',
      val: realBalance.MLPTS,
      fiat: pointPriceKes !== null ? realBalance.MLPTS * pointPriceKes : null,
      fiatFrom: 'KES',
      gradient: 'linear-gradient(135deg, rgba(34, 211, 238, 0.12), rgba(34, 211, 238, 0.04))',
      accentColor: 'var(--cyan)',
      iconBg: 'rgba(34, 211, 238, 0.12)',
      note: null,
    },
    {
      sym: 'USD-M',
      name: 'USD Stable',
      val: realBalance.USD_M,
      fiat: realBalance.USD_M,
      fiatFrom: 'USD',
      gradient: 'linear-gradient(135deg, rgba(34, 197, 94, 0.12), rgba(34, 197, 94, 0.04))',
      accentColor: 'var(--green-2)',
      iconBg: 'rgba(34, 197, 94, 0.12)',
      note: null,
    },
  ];

  const totalDisplay = (() => {
    let sum = 0;
    let pending = false;
    for (const a of assets) {
      const dv = toDisplay(a.fiat, a.fiatFrom);
      if (a.fiat === null) continue;
      if (dv === null) { pending = true; continue; }
      sum += dv;
    }
    return pending ? '…' : fmtMoney(sum, cur);
  })();

  const actions = [
    { label: 'Send', icon: ArrowUpRight, p: '/wallet/send', color: 'var(--green-2)' },
    { label: 'Receive', icon: ArrowDownLeft, p: '/wallet/receive', color: 'var(--cyan)' },
    { label: 'Request', icon: HandCoins, p: '/wallet/request', color: 'var(--gold)' },
    { label: 'Buy', icon: CreditCard, p: '/wallet/buy', color: 'var(--gold)' },
    { label: 'Withdraw', icon: Building2, p: '/wallet/withdraw', color: 'var(--purple)' },
    { label: 'Swap', icon: Repeat, p: '/wallet/swap', color: 'var(--emerald)' },
    { label: 'Points', icon: Sparkles, p: '/wallet/points', color: 'var(--cyan)' },
    { label: 'History', icon: Clock, p: '/wallet/history', color: 'var(--txt-2)' },
    { label: 'Contacts', icon: ContactRound, p: '/wallet/address-book', color: 'var(--cyan)' },
    { label: 'Performance', icon: BarChart3, p: '/wallet/performance', color: 'var(--green-2)' },
  ];

  const copyAddress = async () => {
    if (!walletAddress) return;
    try {
      await navigator.clipboard.writeText(walletAddress);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = walletAddress;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
  };

  return (
    <div>
      {/* ── hero ── */}
      <div className="wallet-hero">
        <div className="wallet-hero-left">
          <div className="wallet-hero-head">
            <h1 className="text-gradient">Wallet</h1>
            {hasDisplayWallet && (
              <button className="wallet-addr-chip" onClick={copyAddress} title="Copy address">
                {/* This wallet is registered to this account, so the account's
                    own picture belongs beside its address. */}
                <AccountPicture avatarUrl={st.user.avatarUrl} name={st.user.name} initial={st.user.avatarInitial} size={18} />
                <span className="mono">{walletAddress.slice(0, 8)}...{walletAddress.slice(-4)}</span>
                <Copy size={11} />
              </button>
            )}
            {canSign && (
              <>
                {/* Seal this tab's unlock without signing out or disconnecting —
                    for the moment the device is handed over. */}
                <button
                  className="wallet-settings-btn"
                  onClick={lockWalletSession}
                  title="Lock the wallet on this device until your cipher again"
                >
                  <Lock size={14} />
                </button>
                <button className="wallet-settings-btn" onClick={() => navigate('/wallet/settings')} title="Wallet settings">
                  <Settings size={14} />
                </button>
              </>
            )}
          </div>

          <div className="wallet-hero-balance">
            <span className="wallet-hero-label">Total balance</span>
            <span className="wallet-hero-num">{loading ? '...' : totalDisplay}</span>
            <span className="wallet-hero-meta">
              {hasDisplayWallet ? (
                <>
                  <span className="chip" style={{ fontSize: 10 }}>
                    <Clock size={10} style={{ marginRight: 3 }} />{getWalletAge()} old
                  </span>
                  <span className="chip gold" style={{ fontSize: 10 }}>{cur}</span>
                  {canSign && st.wallet.linkedOnServer
                    ? <span className="chip green" style={{ fontSize: 10 }}>Connected</span>
                    : accountWalletLinked && !canSign
                      ? <span className="chip" style={{ fontSize: 10 }} title="This account has a linked wallet, but this device does not hold its signing keys">Account wallet linked · read-only</span>
                      : gate.state === 'checking'
                        ? <span className="chip" style={{ fontSize: 10, color: 'var(--txt-3)' }}>Checking verification…</span>
                        : !gate.allowed
                          ? (
                            <a className="chip" style={{ fontSize: 10, color: 'var(--gold)' }} href="#/kyc" title="Review identity verification and cash-out eligibility">
                              Verification needed
                            </a>
                          )
                          : (
                            <button className="chip" style={{ fontSize: 10, color: 'var(--gold)' }} onClick={linkWalletNow} disabled={linkingWallet} title="Confirm your cipher to link this wallet to your account">
                              {linkingWallet ? 'Linking…' : 'Link wallet'}
                            </button>
                          )}
                  {balance && <span className="chip green" style={{ fontSize: 10 }}>Live</span>}
                </>
              ) : (
                <span style={{ color: 'var(--txt-3)', fontSize: 11 }}>No wallet connected</span>
              )}
            </span>
          </div>
        </div>

        <div className="wallet-hero-right">
          {!hasDisplayWallet && (
            <div className="wallet-connect-card">
              <Wallet size={18} style={{ color: 'var(--cyan)' }} />
              <div>
                <div style={{ fontWeight: 700, fontSize: 13 }}>Connect your wallet</div>
                <div style={{ fontSize: 11.5, color: 'var(--txt-3)', marginTop: 2 }}>View balances and transact on Mallchain</div>
              </div>
              {gate.allowed ? (
                <button className="btn btn-primary btn-sm" onClick={() => navigate('/wallet/connect')}>Connect</button>
              ) : gate.state === 'checking' ? (
                <span className="chip" style={{ fontSize: 11, color: 'var(--txt-3)' }}>Checking…</span>
              ) : (
                <a className="btn btn-primary btn-sm" href="#/kyc" title="Review identity verification and cash-out eligibility">Verify identity</a>
              )}
            </div>
          )}
          {hasDisplayWallet && !canSign && (
            <div className="wallet-connect-card">
              <Wallet size={18} style={{ color: 'var(--cyan)' }} />
              <div>
                <div style={{ fontWeight: 700, fontSize: 13 }}>Read-only on this device</div>
                <div style={{ fontSize: 11.5, color: 'var(--txt-3)', marginTop: 2 }}>Connect the account wallet here to send, withdraw, or convert.</div>
              </div>
              <button className="btn btn-primary btn-sm" onClick={() => navigate('/wallet/connect')}>Connect this device</button>
            </div>
          )}
          {canSign && (
            <div className="wallet-quick-send">
              <button className="btn btn-primary" onClick={() => navigate('/wallet/send')} style={{ flex: 1 }}>
                <ArrowUpRight size={14} /> Send MALL
              </button>
              <button className="btn btn-ghost" onClick={() => navigate('/wallet/receive')} style={{ flex: 1 }}>
                <ArrowDownLeft size={14} /> Receive
              </button>
            </div>
          )}
        </div>
      </div>

      {/* One sentence explaining the disabled wallet actions above. */}
      {gate.blocked && !accountWalletLinked && (
        <WalletGateNotice gate={gate} onRetry={refreshGate} />
      )}

      {/* ── error ── */}
      {error && (
        <div className="wallet-error-card">
          <div>Unable to load wallet: {error}</div>
          <button className="link-btn" onClick={() => retry && retry()}>Retry</button>
        </div>
      )}

      {/* ── asset cards ── */}
      <div className="wallet-assets-grid stagger">
        {loading ? (
          <LoadingState fill style={{ gridColumn: '1 / -1' }} />
        ) : (
          assets.map((a) => (
            <div key={a.sym} className="wallet-asset-card card-hover" style={{ background: a.gradient }}>
              <div className="wallet-asset-icon" style={{ background: a.iconBg, color: a.accentColor }}>
                {a.sym === 'MALL' && <span style={{ fontWeight: 900, fontSize: 13 }}>M</span>}
                {a.sym === 'MLPTS' && <Sparkles size={15} />}
                {a.sym === 'USD-M' && (cur === 'USD'
                  ? <span style={{ fontWeight: 900, fontSize: 12 }}>$</span>
                  : <Banknote size={15} />)}
              </div>
              <div className="wallet-asset-body">
                <div className="card-label">{a.name}</div>
                <div className="card-value" style={{ color: a.accentColor }}>{fmtNum(a.val)} <span className="unit">{a.sym}</span></div>
                <div className="card-sub">
                  {a.fiat !== null ? (() => { const dv = toDisplay(a.fiat, a.fiatFrom); return dv !== null ? `~ ${fmtMoney(dv, cur)}` : '…'; })() : 'no market price'}
                </div>
                {a.note && <div className="card-sub" style={{ color: 'var(--txt-3)', marginTop: 2 }}>{a.note}</div>}
              </div>
            </div>
          ))
        )}
      </div>

      {/* ── action grid ── */}
      <div className="wallet-actions-section">
        <div className="sec-title"><h2>Actions</h2></div>
        <div className="wallet-action-grid stagger">
          {actions.map((a) => {
            // Buy is a funding action: it credits this account's wallet, so a
            // device that cannot sign for that wallet must not offer it —
            // topping up a read-only wallet just moves money to a key it does
            // not hold. History, receive and performance stay readable.
            // Requesting money names the account's server-linked address, not
            // this device's key — it stays usable on a read-only device, and
            // the page answers honestly when no wallet is linked yet.
            const readOnlyAction = ['/wallet/history', '/wallet/receive', '/wallet/performance', '/wallet/address-book', '/wallet/request'].includes(a.p);
            const isLocked = !hasDisplayWallet || (!canSign && !readOnlyAction);
            return (
              <button
                key={a.label}
                className={`wallet-action-tile${isLocked ? ' wallet-action-tile--locked' : ''}`}
                onClick={() => navigate(a.p)}
                disabled={isLocked}
                title={isLocked ? 'Connect this device to use this signing feature' : a.label}
              >
                <div className="wallet-action-icon" style={{ color: a.color }}>
                  <a.icon size={18} />
                </div>
                <span>{a.label}</span>
                {isLocked && <Lock size={10} className="wallet-action-lock" />}
              </button>
            );
          })}
        </div>
      </div>

      {/* ── recent activity + address ── */}
      <div className="grid-2" style={{ marginTop: 14 }}>
        <div className="card card-glow bg-gradient-card">
          <div className="sec-title">
            <h2>Recent transactions</h2>
            <button className="sec-link-btn" onClick={() => navigate('/wallet/history')}>View all</button>
          </div>
          {st.txs.length === 0 ? (
            <div className="wallet-empty-inline">
              <Clock size={20} style={{ opacity: 0.3 }} />
              <p>No transactions yet</p>
              <span>Send or receive MALL to get started</span>
            </div>
          ) : (
            st.txs.slice(0, 5).map((t) => (
              <div key={t.id} className="list-row">
                <div className="wallet-tx-dot" style={{
                  background: t.type === 'send' ? 'var(--red-2)' : t.type === 'receive' ? 'var(--green-2)' : 'var(--cyan)',
                }} />
                <div className="grow">
                  <div className="t">{t.type.charAt(0).toUpperCase() + t.type.slice(1)} {fmtNum(t.amount)} {t.asset}</div>
                  <div className="m">{t.note || <AddressIdentity address={t.type === 'receive' ? t.from : (t.to || t.from)} label={t.type === 'receive' ? 'From' : 'To'} size={18} />}</div>
                </div>
                <span className="chip" style={{ fontSize: 10 }}>{t.status}</span>
              </div>
            ))
          )}
        </div>

        <div className="card card-glow bg-gradient-card">
          <div className="sec-title"><h2>Wallet details</h2></div>
          {!hasDisplayWallet ? (
            <div className="wallet-empty-inline">
              <Wallet size={20} style={{ opacity: 0.3 }} />
              <p>No wallet linked</p>
            </div>
          ) : (
            <div className="wallet-details-list">
              <div className="wallet-detail-row">
                <span className="wallet-detail-label">Address</span>
                <span className="mono" style={{ fontSize: 11.5, color: 'var(--txt-2)', wordBreak: 'break-all' }}>{walletAddress}</span>
              </div>
              <div className="wallet-detail-row">
                <span className="wallet-detail-label">Network</span>
                <span>{networkLabel(netSnap)}</span>
              </div>
              <div className="wallet-detail-row">
                <span className="wallet-detail-label">Wallet age</span>
                <span>{getWalletAge()}</span>
              </div>
              <div className="wallet-detail-row">
                <span className="wallet-detail-label">Display currency</span>
                <span>{cur}</span>
              </div>
              <div className="wallet-detail-row">
                <span className="wallet-detail-label">Signing on this device</span>
                <span>{canSign ? 'Available' : 'Read-only'}</span>
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
                {canSign && (
                  <button className="btn btn-ghost btn-sm" onClick={() => navigate('/wallet/settings')}>
                    <Settings size={12} /> Settings
                  </button>
                )}
                <button className="btn btn-ghost btn-sm" onClick={() => navigate('/explorer')}>
                  <ExternalLink size={12} /> Explorer
                </button>
                <button className="btn btn-ghost btn-sm" onClick={() => navigate('/security')}>
                  Security
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
