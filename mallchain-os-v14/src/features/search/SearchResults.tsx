import { useEffect, useState } from 'react';
import { PlatformIcon } from '../mines/platformIcons';
import { fmtNum } from '../../components/ui';
import { search, type SearchResults as SearchResultsData } from '../../services/searchApi';

function getQuery(): string {
  const hash = window.location.hash.replace(/^#\/?/, '/');
  const qIndex = hash.indexOf('?');
  if (qIndex === -1) return '';
  return new URLSearchParams(hash.slice(qIndex)).get('q') || '';
}

export default function SearchResults({ navigate }: { navigate: (p: string) => void }) {
  const [q, setQ] = useState(getQuery());
  const [data, setData] = useState<SearchResultsData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onHash = () => setQ(getQuery());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    if (!q) {
      setData(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    search(q).then((res) => {
      if (cancelled) return;
      setLoading(false);
      if (res.ok && res.data) setData(res.data);
      else setError(res.error || 'Search failed');
    });
    return () => {
      cancelled = true;
    };
  }, [q]);

  const totalResults =
    (data?.blocks.length || 0) +
    (data?.txs.length || 0) +
    (data?.validators.length || 0) +
    (data?.campaigns.length || 0) +
    (data?.listings?.length || 0) +
    (data?.posts?.length || 0) +
    (data?.eduResources?.length || 0);

  return (
    <div>
      <div className="view-head">
        <h1 className="text-gradient">Search</h1>
        <span className="sub">{q ? `Results for "${q}"` : 'Enter a query to search'}</span>
      </div>

      {!q && (
        <div className="empty-state">
          <div className="es-ico">🔍</div>
          <div className="es-t">Nothing to search yet</div>
          <div className="es-m">Use the search bar in the top bar — you can look up campaigns, marketplace listings, community posts, EDU resources, block heights, transaction hashes, or validators.</div>
        </div>
      )}

      {q && loading && <div className="empty-state"><div className="es-ico">⏳</div><div className="es-t">Searching…</div></div>}

      {q && error && (
        <div className="card" style={{ backgroundColor: 'var(--red-dark)', borderColor: 'var(--red)', padding: 16, marginBottom: 16 }}>
          <div style={{ color: 'var(--red)', fontSize: 13 }}>⚠ {error}</div>
        </div>
      )}

      {q && !loading && !error && data && totalResults === 0 && (
        <div className="empty-state">
          <div className="es-ico">🕳️</div>
          <div className="es-t">No results for "{q}"</div>
          <div className="es-m">Try a campaign name, a marketplace listing, a community post, an EDU resource, an exact block height, a full transaction hash, or a validator name/address.</div>
        </div>
      )}

      {q && !loading && !error && data && data.blocks.length > 0 && (
        <div className="card mb card-glow bg-gradient-card card-hover" style={{ padding: 16 }}>
          <div style={{ fontWeight: 600, marginBottom: 10 }}>Blocks</div>
          {data.blocks.map((b) => (
            <div key={b.block.height} className="row-item" style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderTop: '1px solid var(--line-1)' }}>
              <div>
                <div><b>Block #{b.block.height}</b></div>
                <div style={{ fontSize: 12, color: 'var(--txt-2)' }}>{b.block.txCount} txs · proposer {b.block.proposer?.slice(0, 12) || '—'}…</div>
              </div>
              <button className="btn btn-ghost btn-sm" onClick={() => navigate(`/explorer?height=${b.block.height}`)}>View block →</button>
            </div>
          ))}
        </div>
      )}

      {q && !loading && !error && data && data.txs.length > 0 && (
        <div className="card mb card-glow bg-gradient-card card-hover" style={{ padding: 16 }}>
          <div style={{ fontWeight: 600, marginBottom: 10 }}>Transactions</div>
          {data.txs.map((t) => (
            <div key={t.transaction.txHash} style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderTop: '1px solid var(--line-1)' }}>
              <div>
                <div style={{ fontFamily: 'monospace', fontSize: 12.5 }}>{t.transaction.txHash}</div>
                <div style={{ fontSize: 12, color: t.transaction.success ? 'var(--green)' : 'var(--red)' }}>
                  {t.transaction.success ? 'Success' : 'Failed'} · block #{t.transaction.height}
                </div>
              </div>
              <button className="btn btn-ghost btn-sm" onClick={() => navigate(`/receipt/${t.transaction.txHash}`)}>View receipt →</button>
            </div>
          ))}
        </div>
      )}

      {q && !loading && !error && data && data.validators.length > 0 && (
        <div className="card mb card-glow bg-gradient-card card-hover" style={{ padding: 16 }}>
          <div style={{ fontWeight: 600, marginBottom: 10 }}>Validators</div>
          {data.validators.map((v) => (
            <div key={v.operatorAddress} style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderTop: '1px solid var(--line-1)' }}>
              <div>
                <div><b>{v.name}</b></div>
                <div style={{ fontSize: 12, color: 'var(--txt-2)' }}>{v.commission}% commission · {v.status.replace('BOND_STATUS_', '')}</div>
              </div>
              <button className="btn btn-ghost btn-sm" onClick={() => navigate('/validators')}>View →</button>
            </div>
          ))}
        </div>
      )}

      {q && !loading && !error && data && (data.listings?.length ?? 0) > 0 && (
        <div className="card mb card-glow bg-gradient-card card-hover" style={{ padding: 16 }}>
          <div style={{ fontWeight: 600, marginBottom: 10 }}>Marketplace listings</div>
          {data.listings.map((l) => (
            <div key={l.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderTop: '1px solid var(--line-1)' }}>
              <div>
                <div><b>{l.title}</b></div>
                <div style={{ fontSize: 12, color: 'var(--txt-2)' }}>
                  {l.kind || 'product'} · {l.category || 'other'}
                  {l.price != null ? ` · ${fmtNum(Number(l.price))}` : ''}
                  {l.sellerName ? ` · ${l.sellerName}` : ''}
                </div>
              </div>
              <button className="btn btn-ghost btn-sm" onClick={() => navigate('/marketplace')}>View →</button>
            </div>
          ))}
        </div>
      )}

      {q && !loading && !error && data && (data.posts?.length ?? 0) > 0 && (
        <div className="card mb card-glow bg-gradient-card card-hover" style={{ padding: 16 }}>
          <div style={{ fontWeight: 600, marginBottom: 10 }}>Community posts</div>
          {data.posts.map((p) => (
            <div key={p.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderTop: '1px solid var(--line-1)' }}>
              <div style={{ fontSize: 13, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
                {p.text.length > 220 ? `${p.text.slice(0, 220)}…` : p.text}
              </div>
              <button className="btn btn-ghost btn-sm" onClick={() => navigate(`/community/post/${p.id}`)}>View →</button>
            </div>
          ))}
        </div>
      )}

      {q && !loading && !error && data && (data.eduResources?.length ?? 0) > 0 && (
        <div className="card mb card-glow bg-gradient-card card-hover" style={{ padding: 16 }}>
          <div style={{ fontWeight: 600, marginBottom: 10 }}>EDU resources</div>
          {data.eduResources.map((r) => (
            <div key={r.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '8px 0', borderTop: '1px solid var(--line-1)' }}>
              <div>
                <div><b>{r.title}</b></div>
                <div style={{ fontSize: 12, color: 'var(--txt-2)' }}>
                  {r.category || 'general'}
                  {r.authorName ? ` · ${r.authorName}` : ''}
                </div>
              </div>
              <button className="btn btn-ghost btn-sm" onClick={() => navigate('/edu')}>View →</button>
            </div>
          ))}
        </div>
      )}

      {q && !loading && !error && data && data.campaigns.length > 0 && (
        <div className="card card-glow bg-gradient-card card-hover" style={{ padding: 16 }}>
          <div style={{ fontWeight: 600, marginBottom: 10 }}>Mines campaigns</div>
          {data.campaigns.map((c) => {
            // The campaign record comes straight from Mongo, so a campaign
            // created before rate_per_task/budget existed has neither. A bare
            // `{c.rate_per_task} MLPTS` rendered as " MLPTS" — say what the
            // number means instead of printing a unit with no amount.
            const rate = Number(c.rate_per_task);
            const budget = Number(c.budget_remaining);
            return (
            <div key={c.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 0', borderTop: '1px solid var(--line-1)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                {c.platform && <PlatformIcon platform={c.platform} />}
                <div>
                  <div><b>{c.title}</b></div>
                  <div style={{ fontSize: 12, color: 'var(--txt-2)' }}>
                    {Number.isFinite(rate) ? `${fmtNum(rate)} MLPTS` : 'reward not set by the creator'}
                    {' · budget '}
                    {Number.isFinite(budget) ? fmtNum(budget) : '—'}
                  </div>
                </div>
              </div>
              <button className="btn btn-ghost btn-sm" onClick={() => navigate('/mines/discover')}>View →</button>
            </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
