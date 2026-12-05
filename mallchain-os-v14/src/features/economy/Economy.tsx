import { useEffect, useState } from 'react';
import { store } from '../../store/store';
import { useStoreVersion, fmtNum, fmtMoney } from '../../components/ui';
import { economyApi, type EconomyState, type EconomyUserHoldings, type TrackEconomics } from '../../services/economyApi';
import { normalizeMarketPrices } from '../../services/marketPrice';
import { fetchMarketCap, type MarketCapResponse } from '../../services/marketPriceApi';
import { TrendingUp, Coins, Flame, BarChart3, AlertTriangle, Wallet, ArrowDownRight, Eye, ChevronDown, ChevronUp, Droplets, Users } from 'lucide-react';

/** Economy / Tokenomics — macro-financial glassmorphism layout with real emission/supply/treasury data. */
export default function Economy() {
  useStoreVersion();
  // Read-only display address: the local wallet when this device holds its
  // signing keys, otherwise the account's linked wallet — the same rule the
  // Dashboard and Wallet Hub use. Reading wallet.address directly made this
  // page tell a signed-in account with a linked wallet that it had none, so
  // its own on-chain holdings were never queried.
  const walletAddress = store.getDisplayWalletAddress();
  const readOnlyWallet = !!walletAddress && !store.hasLocalWalletKeys();
  const [data, setData] = useState<EconomyState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [holdings, setHoldings] = useState<EconomyUserHoldings | null>(null);
  const [holdingsLoading, setHoldingsLoading] = useState(false);
  const [track, setTrack] = useState<TrackEconomics | null>(null);
  const [trackOpen, setTrackOpen] = useState(false);
  const [trackLoading, setTrackLoading] = useState(false);
  // Circulating supply × the on-chain price, both read by the backend in one
  // call (GET /api/market/cap). Null until it answers, and it stays absent
  // rather than falling back to a supply constant: a cap the chain cannot
  // support is a cap not shown.
  const [cap, setCap] = useState<MarketCapResponse | null>(null);
  // API state is normalized at its boundary; repeat the pure normalization at
  // this direct render surface so stale/mocked state cannot bypass the bands.
  const market = normalizeMarketPrices(data?.market);
  const priceFallback = data?.market?.fallback === true;
  const holdingsPriceFallback = holdings?.market?.fallback === true;
  const circulatingPercent = track && track.circulating !== null && track.totalSupply > 0
    ? Math.min(100, (track.circulating / track.totalSupply) * 100)
    : null;

  const load = () => {
    setLoading(true);
    setError(null);
    economyApi.getState().then((res) => {
      if (res.ok && res.data) setData(res.data);
      else setError(res.error || 'Failed to load economic data');
      setLoading(false);
    });
    void fetchMarketCap().then(setCap);
  };

  useEffect(() => { load(); }, []);

  useEffect(() => {
    if (!walletAddress) { setHoldings(null); return; }
    setHoldingsLoading(true);
    economyApi.getUserHoldings(walletAddress).then((res) => {
      setHoldings(res.ok && res.data ? res.data : null);
      setHoldingsLoading(false);
    });
  }, [walletAddress]);

  const loadTrack = () => {
    setTrackLoading(true);
    economyApi.getTrackEconomics().then((res) => {
      if (res.ok && res.data) setTrack(res.data);
      setTrackLoading(false);
    });
  };

  const toggleTrack = () => {
    if (!trackOpen) loadTrack();
    setTrackOpen((v) => !v);
  };

  return (
    <div>
      <div className="view-head">
        <h1 className="text-gradient">Economy</h1>
        <span className="sub">Mallchain's real emission schedule, supply, and treasury — with source status shown</span>
      </div>

      {error && (
        <div className="wallet-error-card" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <AlertTriangle size={16} style={{ color: 'var(--red)', flexShrink: 0 }} />
          <span style={{ color: 'var(--red)', fontSize: 13, flex: 1 }}>{error}</span>
          <button onClick={load} className="sec-link-btn" style={{ color: 'var(--red)' }}>Retry</button>
        </div>
      )}

      {loading && !data && (
        <div className="empty-state"><div className="es-ico">⏳</div><div className="es-t">Loading economic data…</div></div>
      )}

      {data && (
        <>
          {/* Hero panel */}
          <div className="wallet-hero">
            <div className="wallet-hero-left">
              <div className="wallet-hero-label">Mallchain economy</div>
              <div className="wallet-hero-balance">
                <div className="wallet-hero-num">{priceFallback ? 'Unavailable' : fmtMoney(market.midPriceKes, 'KES')}</div>
                <div style={{ fontSize: 14, color: 'var(--txt-3)', marginTop: 2 }}>
                  {priceFallback ? 'Live MLCNS price unavailable' : 'MLCNS market price'}
                </div>
              </div>
              <div className="wallet-hero-meta">
                <span className="chip"><TrendingUp size={12} style={{ marginRight: 4 }} />Buy {priceFallback ? 'unavailable' : fmtMoney(market.buyPriceKes, 'KES')}</span>
                <span className="chip"><ArrowDownRight size={12} style={{ marginRight: 4 }} />Sell {priceFallback ? 'unavailable' : fmtMoney(market.sellPriceKes, 'KES')}</span>
                {cap !== null && (
                  <span
                    className="chip"
                    title={cap.method + (cap.supplyFallback === 'genesis'
                      ? ' — supply read from the chain’s starting state because it could not be read live'
                      : ` · as of height ${cap.asOfHeight ?? 'unknown'}`)}
                  >
                    <Coins size={12} style={{ marginRight: 4 }} />Cap {fmtMoney(cap.marketCapKes, 'KES')}
                  </span>
                )}
                <span className="chip">Phase {data.emission.phase}</span>
              </div>
            </div>
            <div className="wallet-hero-right" style={{ justifyContent: 'center' }}>
              <div style={{ textAlign: 'center', padding: '12px 0' }}>
                <BarChart3 size={36} style={{ color: 'rgb(var(--section-accent-rgb))', marginBottom: 8 }} />
                <div style={{ fontSize: 12, color: 'var(--txt-3)' }}>
                  {data.emission.basis === 'chain' ? 'Chain emission state' : 'Schedule fallback — chain unreadable'}
                </div>
                <div style={{ fontSize: 11, color: 'var(--txt-3)', marginTop: 2 }}>
                  Halving every {data.schedule.phaseMonths} months
                </div>
              </div>
            </div>
          </div>

          {priceFallback && (
            <div className="card bg-gradient-card mb" style={{ padding: 14, borderColor: 'rgba(245,158,11,0.25)' }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                <AlertTriangle size={16} style={{ color: '#f59e0b', flexShrink: 0, marginTop: 2 }} />
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600, color: '#f59e0b' }}>Live price unavailable — configured fallback withheld</div>
                  <div className="tiny muted" style={{ marginTop: 4 }}>
                    The chain quote could not be verified. The protocol floor is not shown as a measured market price.
                  </div>
                </div>
              </div>
            </div>
          )}

          {data.emission.basis === 'schedule' && (
            <div className="card bg-gradient-card mb" style={{ padding: 14, borderColor: 'rgba(245,158,11,0.25)' }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                <AlertTriangle size={16} style={{ color: '#f59e0b', flexShrink: 0, marginTop: 2 }} />
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600, color: '#f59e0b' }}>Schedule fallback — not a chain reading</div>
                  <div className="tiny muted" style={{ marginTop: 4 }}>
                    Caps are derived from the calendar schedule. Circulation, burns and issuable headroom stay unavailable until the chain answers.
                    {data.emission.unavailableReason ? ` Reason: ${data.emission.unavailableReason}` : ''}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Stat cards */}
          <div className="stat-grid stagger">
            <div className="card card-glow bg-gradient-card" style={{ display: 'flex', alignItems: 'center', gap: 14, padding: 16 }}>
              <div style={{ width: 40, height: 40, borderRadius: 12, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(var(--section-accent-rgb),0.12)', color: 'rgb(var(--section-accent-rgb))' }}>
                <Coins size={20} />
              </div>
              <div>
                <div className="card-label">Total supply</div>
                <div className="card-value">{fmtNum(data.emission.totalSupply)} <span className="unit">MLCNS</span></div>
                <div className="tiny mt">
                  {data.emission.circulating === null ? 'Circulation unavailable' : `${fmtNum(data.emission.circulating)} circulating`}
                </div>
              </div>
            </div>
            <div className="card card-glow bg-gradient-card" style={{ display: 'flex', alignItems: 'center', gap: 14, padding: 16 }}>
              <div style={{ width: 40, height: 40, borderRadius: 12, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(var(--section-accent-rgb),0.08)', color: 'rgb(var(--section-accent-rgb))' }}>
                <TrendingUp size={20} />
              </div>
              <div>
                <div className="card-label">Emitted this month</div>
                <div className="card-value">
                  {data.emission.emittedTotal === null ? 'unavailable' : <>{fmtNum(data.emission.emittedTotal)} <span className="unit">MLCNS</span></>}
                </div>
                <div className="tiny mt">
                  {data.emission.remainingInSchedule === null
                    ? 'Issuable headroom unavailable'
                    : `${fmtNum(data.emission.remainingInSchedule)} issuable headroom`}
                </div>
              </div>
            </div>
            <div className="card card-glow bg-gradient-card" style={{ display: 'flex', alignItems: 'center', gap: 14, padding: 16 }}>
              <div style={{ width: 40, height: 40, borderRadius: 12, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(220,38,38,0.10)', color: 'var(--red-2)' }}>
                <Flame size={20} />
              </div>
              <div>
                <div className="card-label">Burned so far</div>
                <div className="card-value" style={{ color: 'var(--red-2)' }}>
                  {data.emission.burnedTotal === null ? 'unavailable' : <>{fmtNum(data.emission.burnedTotal)} <span className="unit">MLCNS</span></>}
                </div>
                <div className="tiny mt">{data.emission.burnRatePercent}% burn rate</div>
              </div>
            </div>
          </div>

          <div className="grid-2 mb">
            <div className="card card-glow bg-gradient-card">
              <div className="sec-title"><h2>Emission — Phase {data.emission.phase}</h2></div>
              <table className="tbl">
                <tbody>
                  <tr><td className="muted">Current month</td><td>{data.emission.currentMonth}</td></tr>
                  <tr><td className="muted">Circulating supply</td><td>{data.emission.circulating === null ? 'unavailable' : `${fmtNum(data.emission.circulating)} MLCNS`}</td></tr>
                  <tr><td className="muted">Emitted this month</td><td>{data.emission.emittedTotal === null ? 'unavailable' : `${fmtNum(data.emission.emittedTotal)} MLCNS`}</td></tr>
                  <tr><td className="muted">Monthly cap</td><td>{fmtNum(data.emission.monthlyCap)} MLCNS</td></tr>
                  <tr><td className="muted">Daily limit</td><td>{fmtNum(data.emission.dailyLimit)} MLCNS</td></tr>
                  <tr><td className="muted">Months at current cap</td><td>{data.emission.monthsRemaining ?? 'unavailable'}</td></tr>
                </tbody>
              </table>
              {data.emission.capsDisagree && (
                <div className="tiny mt" style={{ color: '#f59e0b' }}>
                  The chain’s stored cap differs from the schedule implied by its current month. The stored cap is shown because it is what the chain enforces.
                </div>
              )}
              <div className="tiny mt" style={{ color: 'var(--txt-3)' }}>
                {`Emission halves every ${data.schedule.phaseMonths} months across ${data.schedule.phases.length} phases, from ${data.schedule.phases[0]?.monthly ?? '—'} down to ${data.schedule.phases[data.schedule.phases.length - 1]?.monthly ?? '—'} MLCNS/month.`}
              </div>
            </div>

            <div className="card card-glow bg-gradient-card">
              <div className="sec-title"><h2>Mallpoints → MLCNS conversion</h2></div>
              <table className="tbl">
                <tbody>
                  <tr><td className="muted">Rate</td><td>{data.conversion.rate}</td></tr>
                  <tr><td className="muted">Value ratio</td><td>1 MLPTS ≈ {data.conversion.valueRatio} MLCNS by market value</td></tr>
                  <tr><td className="muted">Badge holders</td><td>{data.conversion.badgeHolders}</td></tr>
                  <tr><td className="muted">Everyone else</td><td>{data.conversion.nonBadge}</td></tr>
                </tbody>
              </table>
              <div className="tiny mt" style={{ color: 'var(--txt-3)' }}>Mallpoints are priced at {fmtMoney(data.pointPriceKes, 'KES')} each for value-ratio purposes.</div>
            </div>
          </div>

          <div className="card card-glow bg-gradient-card mb">
            <div className="sec-title"><h2>Emission schedule — all phases</h2></div>
            <table className="tbl">
              <thead>
                <tr><th>Phase</th><th>Months</th><th>Monthly emission</th><th>Cumulative by end of phase</th></tr>
              </thead>
              <tbody>
                {data.schedule.phases.map((p) => (
                  <tr key={p.phase} style={p.phase === data.emission.phase ? { background: 'rgba(var(--section-accent-rgb),0.06)' } : undefined}>
                    <td>{p.phase === data.emission.phase ? <b style={{ color: 'rgb(var(--section-accent-rgb))' }}>Phase {p.phase} (current)</b> : `Phase ${p.phase}`}</td>
                    <td>{p.months}</td>
                    <td>{p.monthly} MLCNS</td>
                    <td>{p.cumulative} MLCNS</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {data.wallets && (
            <div className="card card-glow bg-gradient-card mb">
              <div className="sec-title"><h2>Treasury wallets</h2><span className="sub">On-chain balances, for transparency</span></div>
              <table className="tbl">
                <thead>
                  <tr><th>Wallet</th><th>Address</th><th>Status</th><th>Balance</th></tr>
                </thead>
                <tbody>
                  {Object.entries(data.wallets).map(([name, w]) => (
                    <tr key={name}>
                      <td className="muted" style={{ textTransform: 'capitalize' }}>{name}</td>
                      <td style={{ fontFamily: 'var(--font-mono)', fontSize: '0.82em', letterSpacing: '-0.02em' }}>
                        {w?.address ? `${w.address.slice(0, 14)}…${w.address.slice(-6)}` : <span className="muted">—</span>}
                      </td>
                      <td>
                        {w?.locked ? (
                          <span style={{
                            display: 'inline-block', padding: '2px 8px', borderRadius: 6,
                            fontSize: '0.78em', fontWeight: 600,
                            background: w.locked === 'locked' ? 'rgba(220,38,38,0.10)' : 'rgba(34,197,94,0.10)',
                            color: w.locked === 'locked' ? 'var(--red-2)' : 'var(--green-2)',
                            border: `1px solid ${w.locked === 'locked' ? 'rgba(220,38,38,0.25)' : 'rgba(34,197,94,0.25)'}`
                          }}>
                            {w.locked === 'locked' ? 'Locked' : 'Unlocked'}
                          </span>
                        ) : <span className="muted">—</span>}
                      </td>
                      <td>{w?.balance == null ? <span className="muted">unavailable</span> : `${fmtNum(w.balance)} MLCNS`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* ── Track Economics ── */}
          <div className="card card-glow bg-gradient-card mb" style={{ overflow: 'hidden' }}>
            <button
              onClick={toggleTrack}
              style={{
                width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                background: 'none', border: 'none', cursor: 'pointer', padding: '0 0 4px',
                color: 'inherit', fontFamily: 'inherit'
              }}
            >
              <div className="sec-title" style={{ margin: 0 }}>
                <h2><Eye size={16} style={{ marginRight: 8, verticalAlign: -2 }} />Track Economics</h2>
                <span className="sub">Live supply breakdown, wallet count &amp; liquidity</span>
              </div>
              {trackOpen ? <ChevronUp size={18} className="muted" /> : <ChevronDown size={18} className="muted" />}
            </button>

            {trackOpen && (
              <div style={{ marginTop: 12 }}>
                {trackLoading && !track && (
                  <div className="muted" style={{ padding: 16, textAlign: 'center' }}>Loading track data…</div>
                )}
                {track && (
                  <>
                    {/* Supply bar — held (red) vs unclaimed (green) */}
                    <div style={{ marginBottom: 20 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--txt-3)', marginBottom: 6 }}>
                        <span>Supply distribution</span>
                        <span>{fmtNum(track.totalSupply)} MLCNS total</span>
                      </div>
                      <div style={{
                        height: 28, borderRadius: 14, overflow: 'hidden',
                        display: 'flex', background: 'rgba(255,255,255,0.04)',
                        border: '1px solid rgba(255,255,255,0.06)'
                      }}>
                        {/* Held portion — red glow */}
                        <div style={{
                          width: `${Math.min(100, Number(track.heldPercent))}%`,
                          background: 'linear-gradient(90deg, rgba(220,38,38,0.7), rgba(239,68,68,0.5))',
                          boxShadow: '0 0 16px rgba(220,38,38,0.45), inset 0 0 8px rgba(255,80,80,0.2)',
                          display: 'flex', alignItems: 'center', justifyContent: 'center',
                          fontSize: 11, fontWeight: 700, color: '#fff',
                          textShadow: '0 0 6px rgba(220,38,38,0.6)',
                          transition: 'width 0.6s ease'
                        }}>
                          {Number(track.heldPercent) > 8 && `${track.heldPercent}%`}
                        </div>
                        {/* Unclaimed portion — green glow */}
                        <div style={{
                          flex: 1,
                          background: 'linear-gradient(90deg, rgba(34,197,94,0.5), rgba(34,197,94,0.7))',
                          boxShadow: '0 0 16px rgba(34,197,94,0.35), inset 0 0 8px rgba(80,255,120,0.15)',
                          display: 'flex', alignItems: 'center', justifyContent: 'center',
                          fontSize: 11, fontWeight: 700, color: '#fff',
                          textShadow: '0 0 6px rgba(34,197,94,0.5)',
                          transition: 'width 0.6s ease'
                        }}>
                          {Number(track.unclaimedPercent) > 8 && `${track.unclaimedPercent}%`}
                        </div>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 6 }}>
                        <span style={{ fontSize: 11, color: 'var(--red-2)', display: 'flex', alignItems: 'center', gap: 4 }}>
                          <span style={{ width: 8, height: 8, borderRadius: '50%', background: 'rgba(220,38,38,0.8)', boxShadow: '0 0 6px rgba(220,38,38,0.5)' }} />
                          Held by wallets
                        </span>
                        <span style={{ fontSize: 11, color: 'var(--green-2)', display: 'flex', alignItems: 'center', gap: 4 }}>
                          <span style={{ width: 8, height: 8, borderRadius: '50%', background: 'rgba(34,197,94,0.8)', boxShadow: '0 0 6px rgba(34,197,94,0.5)' }} />
                          Waiting on chain
                        </span>
                      </div>
                    </div>

                    {/* Stat tiles */}
                    <div className="stat-grid stagger" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))' }}>
                      <div className="card card-glow bg-gradient-card" style={{ padding: 16, textAlign: 'center' }}>
                        <Coins size={20} style={{ color: 'rgb(var(--section-accent-rgb))', marginBottom: 6 }} />
                        <div className="card-label">Total Mallcoins</div>
                        <div className="card-value" style={{ fontSize: '1.15em' }}>{fmtNum(track.totalSupply)}</div>
                        <div className="tiny mt" style={{ color: 'var(--txt-3)' }}>MLCNS</div>
                      </div>

                      <div className="card card-glow bg-gradient-card" style={{
                        padding: 16, textAlign: 'center',
                        borderColor: 'rgba(220,38,38,0.2)',
                        boxShadow: '0 0 20px rgba(220,38,38,0.08), inset 0 0 12px rgba(220,38,38,0.03)'
                      }}>
                        <div style={{
                          width: 36, height: 36, borderRadius: 10, margin: '0 auto 6px',
                          display: 'flex', alignItems: 'center', justifyContent: 'center',
                          background: 'rgba(220,38,38,0.12)',
                          boxShadow: '0 0 12px rgba(220,38,38,0.25)'
                        }}>
                          <Flame size={18} style={{ color: 'var(--red-2)' }} />
                        </div>
                        <div className="card-label">Held by wallets</div>
                        <div className="card-value" style={{ color: 'var(--red-2)', textShadow: '0 0 10px rgba(220,38,38,0.3)' }}>{fmtNum(track.heldByWallets)}</div>
                        <div className="tiny mt" style={{ color: 'var(--red-2)', opacity: 0.7 }}>{track.heldPercent}% of supply — gone</div>
                      </div>

                      <div className="card card-glow bg-gradient-card" style={{
                        padding: 16, textAlign: 'center',
                        borderColor: 'rgba(34,197,94,0.2)',
                        boxShadow: '0 0 20px rgba(34,197,94,0.08), inset 0 0 12px rgba(34,197,94,0.03)'
                      }}>
                        <div style={{
                          width: 36, height: 36, borderRadius: 10, margin: '0 auto 6px',
                          display: 'flex', alignItems: 'center', justifyContent: 'center',
                          background: 'rgba(34,197,94,0.12)',
                          boxShadow: '0 0 12px rgba(34,197,94,0.25)'
                        }}>
                          <TrendingUp size={18} style={{ color: 'var(--green-2)' }} />
                        </div>
                        <div className="card-label">Waiting on chain</div>
                        <div className="card-value" style={{ color: 'var(--green-2)', textShadow: '0 0 10px rgba(34,197,94,0.3)' }}>{fmtNum(track.unclaimedOnChain)}</div>
                        <div className="tiny mt" style={{ color: 'var(--green-2)', opacity: 0.7 }}>{track.unclaimedPercent}% — available to own</div>
                      </div>

                      <div className="card card-glow bg-gradient-card" style={{ padding: 16, textAlign: 'center' }}>
                        <div style={{
                          width: 36, height: 36, borderRadius: 10, margin: '0 auto 6px',
                          display: 'flex', alignItems: 'center', justifyContent: 'center',
                          background: 'rgba(var(--section-accent-rgb),0.10)'
                        }}>
                          <Users size={18} style={{ color: 'rgb(var(--section-accent-rgb))' }} />
                        </div>
                        <div className="card-label">Wallets created</div>
                        <div className="card-value" style={{ fontSize: '1.3em' }}>{fmtNum(track.totalWallets)}</div>
                        <div className="tiny mt" style={{ color: 'var(--txt-3)' }}>ever on Mallchain</div>
                      </div>

                      <div className="card card-glow bg-gradient-card" style={{ padding: 16, textAlign: 'center' }}>
                        <div style={{
                          width: 36, height: 36, borderRadius: 10, margin: '0 auto 6px',
                          display: 'flex', alignItems: 'center', justifyContent: 'center',
                          background: 'rgba(59,130,246,0.10)'
                        }}>
                          <Droplets size={18} style={{ color: '#3b82f6' }} />
                        </div>
                        <div className="card-label">Liquidity pool</div>
                        <div className="card-value" style={{ fontSize: '1.15em', color: '#3b82f6' }}>
                          {track.poolUnavailable
                            ? 'unavailable'
                            : track.liquidityPoolKes > 0 ? fmtMoney(track.liquidityPoolKes, 'KES') : '—'}
                        </div>
                        <div className="tiny mt" style={{ color: 'var(--txt-3)' }}>
                          {/* Net — inflow minus everything the pool has already paid out.
                              The old figure was gross and never went down, which is why
                              it had to be relabelled rather than re-quoted. */}
                          {track.poolUnavailable
                            ? 'pool ledger could not be read — not shown as zero'
                            : `${track.liquidityPool?.name || 'MLCNS/KES'} — net of payouts`}
                        </div>
                      </div>

                      <div className="card card-glow bg-gradient-card" style={{ padding: 16, textAlign: 'center' }}>
                        <div style={{
                          width: 36, height: 36, borderRadius: 10, margin: '0 auto 6px',
                          display: 'flex', alignItems: 'center', justifyContent: 'center',
                          background: 'rgba(220,38,38,0.08)'
                        }}>
                          <Flame size={18} style={{ color: 'var(--red-2)', opacity: 0.7 }} />
                        </div>
                        <div className="card-label">Burned</div>
                        <div className="card-value" style={{ fontSize: '1.15em', color: 'var(--red-2)', opacity: 0.8 }}>{track.burnedTotal === null ? 'unavailable' : fmtNum(track.burnedTotal)}</div>
                        <div className="tiny mt" style={{ color: 'var(--txt-3)' }}>permanently destroyed</div>
                      </div>
                    </div>

                    {/* Circulation against the chain ceiling. EmittedTotal is a
                        monthly counter and must never be drawn as lifetime progress. */}
                    <div style={{ marginTop: 16 }}>
                      {track.circulating === null || circulatingPercent === null ? (
                        <div className="tiny muted">
                          Circulating supply unavailable — the chain state could not be read, so no progress bar is shown.
                          {track.emissionUnavailableReason ? ` Reason: ${track.emissionUnavailableReason}` : ''}
                        </div>
                      ) : (
                        <>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--txt-3)', marginBottom: 4 }}>
                            <span>Circulating supply</span>
                            <span>{fmtNum(track.circulating)} / {fmtNum(track.totalSupply)} MLCNS · {circulatingPercent.toFixed(2)}%</span>
                          </div>
                          <div style={{
                            height: 8, borderRadius: 4, background: 'rgba(255,255,255,0.06)', overflow: 'hidden'
                          }}>
                            <div data-testid="circulating-supply-progress" style={{
                              height: '100%',
                              width: `${circulatingPercent}%`,
                              borderRadius: 4,
                              background: 'linear-gradient(90deg, rgb(var(--section-accent-rgb)), rgba(var(--section-accent-rgb),0.6))',
                              boxShadow: '0 0 8px rgba(var(--section-accent-rgb),0.3)',
                              transition: 'width 0.6s ease'
                            }} />
                          </div>
                          <div className="tiny muted" style={{ marginTop: 6 }}>
                            Emitted this month: {track.emittedTotal === null ? 'unavailable' : `${fmtNum(track.emittedTotal)} MLCNS`}. This monthly counter is not lifetime issuance.
                          </div>
                        </>
                      )}
                    </div>

                    <PoolAndReceipts track={track} />
                  </>
                )}
              </div>
            )}
          </div>

          <div className="card card-glow bg-gradient-card">
            <div className="sec-title">
              <h2><Wallet size={16} style={{ marginRight: 8, verticalAlign: -2 }} />Your holdings</h2>
              {readOnlyWallet && <span className="sub">Linked to your account · read-only on this device</span>}
            </div>
            {!walletAddress ? (
              <div className="muted" style={{ padding: 12 }}>Connect a wallet to see your personal holdings here.</div>
            ) : holdingsLoading && !holdings ? (
              <div className="muted" style={{ padding: 12 }}>Loading your holdings…</div>
            ) : holdings ? (
              <table className="tbl">
                <tbody>
                  <tr><td className="muted">MLCNS</td><td style={{ fontWeight: 600 }}>{fmtNum(holdings.mlcns)}</td></tr>
                  <tr><td className="muted">Mallpoints</td><td style={{ fontWeight: 600 }}>{fmtNum(holdings.mallpoints)}</td></tr>
                  <tr><td className="muted">Estimated value</td><td style={{ fontWeight: 700, color: 'rgb(var(--section-accent-rgb))' }}>{holdingsPriceFallback ? 'Unavailable — live price unverified' : fmtMoney(holdings.estimatedKesValue, 'KES')}</td></tr>
                </tbody>
              </table>
            ) : (
              <div className="muted" style={{ padding: 12 }}>Couldn't load holdings for {walletAddress.slice(0, 10)}…{walletAddress.slice(-6)}.</div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/**
 * The liquidity pool as a net margin, and Mallchain's all-time receipts.
 *
 * Two different questions, deliberately shown side by side because the panel
 * used to conflate them. The POOL is every MLCNS and Mallpoints buy minus
 * every cash-out it has already funded, and a percentage of it (its reserve
 * floor) may never be drawn — so a pool that has taken in 100,000 KES and paid
 * out 99,000 shows 1,000, not 100,000. RECEIPTS are every KES Mallchain has
 * ever received, summed together, which additionally includes badge fees:
 * a badge is money the platform earned but not liquidity that can back a
 * payout, so it appears there and never in the pool figures.
 *
 * Every relationship here is expressed as a percentage of the pool's own
 * capital base, because that is how the payout gates decide anything — an
 * absolute KES comparison was what let a run of withdrawals reach zero.
 */
function PoolAndReceipts({ track }: { track: TrackEconomics }) {
  const pool = track.liquidityPool;
  const receipts = track.receipts;
  const percent = pool?.percent;
  const gross = pool?.reserve1Gross ?? 0;
  const paidOut = pool?.paidOutKes ?? 0;
  const committed = pool?.committedPayoutsKes ?? 0;
  const drawable = pool?.drawableKes ?? 0;
  const floorPct = pool?.reserveFloorPct ?? 0;

  // A ledger that could not be read is reported as unreadable. Showing 0 KES
  // would look like a measurement and invite the same "pool is empty" panic
  // the number was never meant to cause.
  if (track.poolUnavailable || !pool) {
    return (
      <div className="card bg-gradient-card" style={{ padding: 16, marginTop: 16 }}>
        <div className="card-label">Liquidity pool</div>
        <div className="muted" style={{ padding: '10px 0', fontSize: 13, display: 'flex', gap: 8, alignItems: 'flex-start' }}>
          <AlertTriangle size={16} style={{ color: 'var(--amber-2, #d97706)', flexShrink: 0, marginTop: 2 }} />
          <span>
            The pool ledger could not be read right now, so no figure is shown. The pool is never
            reported as 0 from a failed measurement — cash-outs are checked against it and held
            until it can be verified.
          </span>
        </div>
      </div>
    );
  }

  const shares = [
    { label: 'paid out', value: paidOut, pct: percent?.ofInflowPaidOut ?? 0, color: '#ef4444' },
    { label: 'committed', value: committed, pct: percent?.ofInflowCommitted ?? 0, color: '#f59e0b' },
    { label: 'drawable', value: drawable, pct: percent?.ofInflowDrawable ?? 0, color: '#3b82f6' },
    { label: 'reserve floor', value: pool.reserveFloorKes ?? 0, pct: floorPct, color: '#22c55e' },
  ];

  return (
    <div style={{ marginTop: 16 }}>
      <div className="card bg-gradient-card" style={{ padding: 16 }}>
        <div className="sec-title">
          <h2 style={{ fontSize: '1em' }}><Droplets size={15} style={{ marginRight: 6, verticalAlign: -2, color: '#3b82f6' }} />Liquidity pool — net of payouts</h2>
          <span className="sub">{gross > 0 ? `${fmtMoney(gross, 'KES')} taken in ever` : 'no inflow yet'}</span>
        </div>

        {gross > 0 && (
          <div style={{
            display: 'flex', height: 10, borderRadius: 5, overflow: 'hidden',
            background: 'rgba(255,255,255,0.06)', marginTop: 10
          }}>
            {shares.map((s) => (
              s.pct > 0 ? (
                <div
                  key={s.label}
                  title={`${s.label}: ${fmtMoney(s.value, 'KES')} (${s.pct}%)`}
                  style={{ width: `${Math.min(100, s.pct)}%`, background: s.color, transition: 'width 0.6s ease' }}
                />
              ) : null
            ))}
          </div>
        )}

        <table className="tbl" style={{ marginTop: 12 }}>
          <tbody>
            <tr>
              <td className="muted">Taken in (gross)</td>
              <td style={{ fontWeight: 600 }}>{fmtMoney(gross, 'KES')}</td>
              <td className="tiny muted">MLCNS {fmtMoney(pool.mallcoinInflowKes ?? 0, 'KES')} + Mallpoints {fmtMoney(pool.mallpointsInflowKes ?? 0, 'KES')}</td>
            </tr>
            <tr>
              <td className="muted">Paid out to users</td>
              <td style={{ fontWeight: 600, color: 'var(--red-2)' }}>{fmtMoney(paidOut, 'KES')}</td>
              <td className="tiny muted">{percent?.ofInflowPaidOut ?? 0}% of inflow</td>
            </tr>
            <tr>
              <td className="muted">Payouts in flight</td>
              <td style={{ fontWeight: 600 }}>{fmtMoney(committed, 'KES')}</td>
              <td className="tiny muted">{percent?.ofInflowCommitted ?? 0}% of inflow</td>
            </tr>
            <tr>
              <td className="muted">Reserve floor</td>
              <td style={{ fontWeight: 700, color: 'var(--green-2)' }}>{floorPct}%</td>
              <td className="tiny muted">{fmtMoney(pool.reserveFloorKes ?? 0, 'KES')} that may never be drawn</td>
            </tr>
            <tr>
              <td className="muted">Available to pay now</td>
              <td style={{ fontWeight: 700, color: '#3b82f6' }}>{fmtMoney(drawable, 'KES')}</td>
              <td className="tiny muted">{percent?.ofInflowDrawable ?? 0}% of inflow · pool {percent?.utilization ?? 0}% utilized</td>
            </tr>
          </tbody>
        </table>

        <div className="tiny mt muted">
          Badge purchases are excluded from the pool — membership fees are not liquidity that can
          back a cash-out. They are counted in the platform totals below.
        </div>
        <div className="tiny mt muted">
          A cash-out that cannot be paid immediately is queued, and no queued payout is held longer
          than 72 hours: it is then paid, re-pushed, or closed with the MLCNS left in the wallet.
        </div>
      </div>

      {receipts && (
        <div className="card bg-gradient-card" style={{ padding: 16, marginTop: 12 }}>
          <div className="sec-title">
            <h2 style={{ fontSize: '1em' }}><BarChart3 size={15} style={{ marginRight: 6, verticalAlign: -2 }} />All money Mallchain has received</h2>
            <span className="sub">ever, summed</span>
          </div>
          <div className="card-value" style={{ fontSize: '1.6em', color: 'rgb(var(--section-accent-rgb))' }}>
            {fmtMoney(receipts.totalKes, receipts.currency || 'KES')}
          </div>
          <table className="tbl" style={{ marginTop: 12 }}>
            <tbody>
              <tr>
                <td className="muted">Mallcoin (MLCNS) buys</td>
                <td style={{ fontWeight: 600 }}>{fmtMoney(receipts.mallcoinPurchaseKes, 'KES')}</td>
                <td className="tiny muted">{receipts.mallcoinPurchaseCount} buys · {receipts.percent.mallcoinOfTotal}%</td>
              </tr>
              <tr>
                <td className="muted">Mallpoints (MLPTS) buys</td>
                <td style={{ fontWeight: 600 }}>{fmtMoney(receipts.mallpointsPurchaseKes, 'KES')}</td>
                <td className="tiny muted">{receipts.mallpointsPurchaseCount} buys · {receipts.percent.mallpointsOfTotal}%</td>
              </tr>
              <tr>
                <td className="muted">Badge purchases</td>
                <td style={{ fontWeight: 600 }}>{fmtMoney(receipts.badgePurchaseKes, 'KES')}</td>
                <td className="tiny muted">{receipts.badgePurchaseCount} badges · {receipts.percent.badgeOfTotal}% (not pool liquidity)</td>
              </tr>
              <tr>
                <td className="muted">Paid out to users</td>
                <td style={{ fontWeight: 600, color: 'var(--red-2)' }}>{fmtMoney(receipts.paidOutKes, 'KES')}</td>
                <td className="tiny muted">{receipts.percent.paidOutOfTotal}% of receipts</td>
              </tr>
              <tr>
                <td className="muted">Still held</td>
                <td style={{ fontWeight: 700, color: 'var(--green-2)' }}>{fmtMoney(receipts.netHeldKes, 'KES')}</td>
                <td className="tiny muted">of which {fmtMoney(receipts.poolInflowKes, 'KES')} is the pool</td>
              </tr>
            </tbody>
          </table>
          <div className="tiny mt muted">
            Read {new Date(receipts.computedAt).toLocaleTimeString()} · figures are computed from the
            purchase and payout ledgers, not from a cached total.
          </div>
        </div>
      )}
    </div>
  );
}
