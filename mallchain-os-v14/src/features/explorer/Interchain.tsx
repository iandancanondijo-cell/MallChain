/**
 * Interchain (IBC) — live view of Mallchain's IBC connections and channels.
 *
 * Read-only chain state from GET /api/explorer/ibc. The node's REST gateway
 * cannot list clients, so this page reports only connections and channels
 * instead of inventing a client list.
 */
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ArrowLeftRight, Globe, RefreshCw } from 'lucide-react';
import { getIbcOverview, type IbcOverview } from '../../services/explorerApi';

const STATE_LABELS: Record<string, string> = {
  STATE_OPEN: 'Open',
  STATE_TRYOPEN: 'TryOpen',
  STATE_INIT: 'Init',
  STATE_CLOSED: 'Closed',
  STATE_UNINIT: 'Uninitialized',
  STATE_UNINITIALIZED: 'Uninitialized',
};

function stateLabel(state: string): string {
  return STATE_LABELS[state] || state || 'Unknown';
}

function stateClass(state: string): string {
  if (state === 'STATE_OPEN') return 'chip green';
  if (state === 'STATE_CLOSED') return 'chip red';
  return 'chip';
}

function fmtTime(iso: string): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 12, padding: '4px 0' }}>
      <span style={{ color: 'var(--txt-3)' }}>{label}</span>
      <span className="mono" style={{ textAlign: 'right', wordBreak: 'break-all' }}>{value || '—'}</span>
    </div>
  );
}

export default function Interchain() {
  const [data, setData] = useState<IbcOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const next = await getIbcOverview();
      setData(next);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load IBC state');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const interval = setInterval(load, 30000);
    return () => clearInterval(interval);
  }, [load]);

  const connections = data?.connections || [];
  const channels = data?.channels || [];

  return (
    <div>
      <div className="view-head">
        <h1 className="text-gradient">Interchain</h1>
        <span className="sub">Live IBC connections and channels on Mallchain</span>
        <button
          type="button"
          onClick={load}
          disabled={loading}
          className="chip"
          style={{ marginLeft: 'auto', cursor: loading ? 'wait' : 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6 }}
        >
          <RefreshCw size={13} aria-hidden="true" /> {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {error && !data && (
        <div className="wallet-error-card" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <AlertTriangle size={16} style={{ color: 'var(--red)', flexShrink: 0 }} />
          <span style={{ color: 'var(--red)', fontSize: 13, flex: 1 }}>{error}</span>
          <button type="button" onClick={load} className="sec-link-btn" style={{ color: 'var(--red)' }}>Retry</button>
        </div>
      )}

      {loading && !data && (
        <div className="empty-state">
          <div className="es-ico"><Globe size={32} aria-hidden="true" /></div>
          <div className="es-t">Loading IBC state…</div>
        </div>
      )}

      {data && (
        <>
          {error && (
            <div className="wallet-error-card" style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
              <AlertTriangle size={16} style={{ color: 'var(--red)', flexShrink: 0 }} />
              <span style={{ color: 'var(--red)', fontSize: 13, flex: 1 }}>{error}</span>
            </div>
          )}

          <div className="wallet-hero">
            <div className="wallet-hero-left">
              <div className="wallet-hero-label">Inter-Blockchain Communication</div>
              <div className="wallet-hero-balance">
                <div className="wallet-hero-num">
                  {data.counts.openChannels} open channel{data.counts.openChannels === 1 ? '' : 's'}
                </div>
                <div style={{ fontSize: 14, color: 'var(--txt-3)', marginTop: 2 }}>
                  {data.chainId}{data.height != null ? ` · height ${data.height}` : ''}
                </div>
              </div>
              <div className="wallet-hero-meta">
                <span className="chip"><Globe size={12} style={{ marginRight: 4 }} />{data.counts.openConnections} open connection{data.counts.openConnections === 1 ? '' : 's'}</span>
                <span className="chip"><ArrowLeftRight size={12} style={{ marginRight: 4 }} />{data.counts.channels} channel{data.counts.channels === 1 ? '' : 's'}</span>
                <span className="chip">Updated {fmtTime(data.fetchedAt)}</span>
              </div>
            </div>
            <div className="wallet-hero-right" style={{ justifyContent: 'center' }}>
              <div style={{ textAlign: 'center', padding: '12px 0' }}>
                <Globe size={36} style={{ color: 'rgb(var(--section-accent-rgb))', marginBottom: 8 }} />
                <div style={{ fontSize: 12, color: 'var(--txt-3)' }}>ICS-20 transfer ready</div>
                <div style={{ fontSize: 11, color: 'var(--txt-3)', marginTop: 2 }}>
                  Gas denom: stake
                </div>
              </div>
            </div>
          </div>

          <section style={{ marginBottom: 24 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
              <h2>Connections</h2>
              <span className="chip">{connections.length}</span>
            </div>
            {data.errors.connections && (
              <div style={{ color: 'var(--red)', fontSize: 12, marginBottom: 10 }}>
                Connection query failed: {data.errors.connections}
              </div>
            )}
            {connections.length === 0 ? (
              <div className="empty-state">
                <div className="es-ico"><ArrowLeftRight size={30} aria-hidden="true" /></div>
                <div className="es-t">No IBC connections</div>
                <div className="es-m">A connection appears here once an IBC connection handshake completes on this chain.</div>
              </div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 12 }}>
                {connections.map((c) => (
                  <div key={c.id} className="card card-hover">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                      <span className="mono" style={{ fontSize: 13, fontWeight: 700 }}>{c.id}</span>
                      <span className={stateClass(c.state)}>{stateLabel(c.state)}</span>
                    </div>
                    <Field label="Client" value={c.clientId} />
                    <Field label="Counterparty client" value={c.counterparty.clientId} />
                    <Field label="Counterparty connection" value={c.counterparty.connectionId} />
                    <Field label="Versions" value={c.versions.join(', ')} />
                    <Field label="Delay period" value={c.delayPeriod} />
                  </div>
                ))}
              </div>
            )}
          </section>

          <section>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
              <h2>Channels</h2>
              <span className="chip">{channels.length}</span>
            </div>
            {data.errors.channels && (
              <div style={{ color: 'var(--red)', fontSize: 12, marginBottom: 10 }}>
                Channel query failed: {data.errors.channels}
              </div>
            )}
            {channels.length === 0 ? (
              <div className="empty-state">
                <div className="es-ico"><Globe size={30} aria-hidden="true" /></div>
                <div className="es-t">No IBC channels</div>
                <div className="es-m">Transfer channels appear here after the channel handshake completes on both chains.</div>
              </div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 12 }}>
                {channels.map((ch) => (
                  <div key={`${ch.portId}/${ch.channelId}`} className="card card-hover">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                      <span className="mono" style={{ fontSize: 13, fontWeight: 700 }}>{ch.portId}/{ch.channelId}</span>
                      <span className={stateClass(ch.state)}>{stateLabel(ch.state)}</span>
                    </div>
                    <Field label="Counterparty" value={`${ch.counterparty.portId || '—'}/${ch.counterparty.channelId || '—'}`} />
                    <Field label="Ordering" value={ch.ordering} />
                    <Field label="Version" value={ch.version} />
                    <Field label="Connection hops" value={ch.connectionHops.join(', ')} />
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
