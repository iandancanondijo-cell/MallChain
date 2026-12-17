/**
 * Blockchain Explorer Page
 * Displays blockchain stats, blocks, and transactions
 * Phase 7: Complete blockchain integration
 */

import { useEffect, useState, useCallback } from 'react';
import { toast } from '../components/ui';
import { AddressIdentity } from '../components/WalletIdentity';
import { getLatestBlock, getBlockchainStats, getRecentTransactions, getRecentBlocks, getBlock, getBlockTransactions, getTransaction } from '../services/explorerApi';
import type { BlockData, BlockStats, TransactionData } from '../services/explorerApi';
import { socketManager, type BlockData as SocketBlockData } from '../services/socket';

const fmtNum = (n: number | string | undefined | null) => {
  if (n === undefined || n === null) return '—';
  const num = typeof n === 'string' ? parseFloat(n) : n;
  if (isNaN(num)) return '—';
  if (num >= 1e9) return (num / 1e9).toFixed(2) + 'B';
  if (num >= 1e6) return (num / 1e6).toFixed(2) + 'M';
  if (num >= 1e3) return (num / 1e3).toFixed(2) + 'K';
  return num.toFixed(2);
};

const fmtTime = (ts: number) => new Date(ts * 1000).toLocaleString();
const fmtHash = (h: string) => h ? `${h.slice(0, 8)}...${h.slice(-8)}` : '—';

// Explorer amounts are base units: 1e6 of any denom this chain records is one
// display unit, and the denom itself comes from the row, never from a guess.
const fmtAmount = (amount: string | number | undefined | null, denom?: string) => {
  if (amount === undefined || amount === null || amount === '') return '—';
  const num = Number(amount);
  if (!Number.isFinite(num)) return '—';
  const display = num / 1e6;
  const value = display === 0 ? '0' : display >= 1 ? fmtNum(display) : parseFloat(display.toFixed(6)).toString();
  return denom ? `${value} ${denom.toUpperCase()}` : value;
};

function TxRow({ tx, onSelect }: { tx: TransactionData; onSelect: () => void }) {
  return (
    <div
      className="tx-item card-hover"
      onClick={onSelect}
      style={{ cursor: 'pointer', padding: '12px', borderBottom: '1px solid var(--bg-2)' }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <div className="mono" style={{ fontSize: '12px' }}>
            {fmtHash(tx.hash)}
          </div>
          <div style={{ fontSize: '11px', color: 'var(--txt-3)' }}>
            Block {tx.height} · {tx.timestamp ? new Date(tx.timestamp * 1000).toLocaleString() : '—'}
          </div>
          {tx.from && (
            <div style={{ fontSize: '11px', color: 'var(--txt-3)', display: 'flex', alignItems: 'center', gap: 6 }}>
              <AddressIdentity address={tx.from} label="From" size={16} />
              {tx.to && (
                <>
                  <span aria-hidden="true">→</span>
                  <AddressIdentity address={tx.to} label="To" size={16} />
                </>
              )}
            </div>
          )}
        </div>
        <div style={{ textAlign: 'right' }}>
          {tx.amount && <div style={{ fontSize: '12px' }}>{fmtAmount(tx.amount, tx.denom)}</div>}
          {tx.txType && <div style={{ fontSize: '11px', color: 'var(--txt-3)' }}>{tx.txType}</div>}
          <div
            style={{
              color: tx.status === 'success' ? 'var(--green)' : 'var(--red)',
              fontSize: '12px',
              fontWeight: 'bold',
            }}
          >
            {(tx.status || 'unknown').toUpperCase()}
          </div>
        </div>
      </div>
    </div>
  );
}

export default function BlockchainExplorer() {
  const [latestBlock, setLatestBlock] = useState<BlockData | null>(null);
  const [stats, setStats] = useState<BlockStats | null>(null);
  const [recentTxs, setRecentTxs] = useState<TransactionData[]>([]);
  const [recentBlocks, setRecentBlocks] = useState<BlockData[]>([]);
  const [selectedBlock, setSelectedBlock] = useState<BlockData | null>(null);
  const [selectedTx, setSelectedTx] = useState<TransactionData | null>(null);
  const [blockTxs, setBlockTxs] = useState<TransactionData[]>([]);
  const [blockTxsError, setBlockTxsError] = useState('');
  const [blockTxsLoading, setBlockTxsLoading] = useState(false);
  const [blockSearch, setBlockSearch] = useState('');
  const [txSearch, setTxSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [activeTab, setActiveTab] = useState<'overview' | 'blocks' | 'txs'>('overview');
  const [autoRefresh, setAutoRefresh] = useState(true);

  // Load data — each endpoint settles independently. A single failing/503
  // endpoint used to reject the Promise.all and skip all four setState
  // calls, freezing every panel at stale data until a fully-clean cycle.
  const loadData = useCallback(async () => {
    const results = await Promise.allSettled([
      getLatestBlock(),
      getBlockchainStats(),
      getRecentTransactions(20),
      getRecentBlocks(20),
    ]);

    const [block, blockStats, txs, blocks] = results;
    if (block.status === 'fulfilled') setLatestBlock(block.value);
    if (blockStats.status === 'fulfilled') setStats(blockStats.value);
    if (txs.status === 'fulfilled') setRecentTxs(txs.value);
    if (blocks.status === 'fulfilled') setRecentBlocks(blocks.value);

    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (rejected.length === results.length) {
      const reason = rejected[0].reason;
      setError(reason instanceof Error ? reason.message : 'Failed to load blockchain data');
    } else {
      if (rejected.length > 0) {
        console.warn('[BlockchainExplorer] Partial load failure:', rejected.map(f => f.reason?.message ?? f.reason));
      }
      setError('');
    }
    setLoading(false);
  }, []);

  // Initial load + periodic reconciliation.
  //
  // This interval used to be 10s, because that was the only thing making the
  // block list move — the page subscribed to `blocks:live` and nothing on the
  // server ever emitted to it. Blocks now arrive over the socket within a block
  // of being produced, so what's left here is the two panels the block event
  // can't feed (chain stats and the transaction list). Four requests every
  // 10s was 24/min per open tab against a shared 300-requests-per-15-minutes
  // anonymous budget, so reconciliation runs at 30s instead.
  useEffect(() => {
    loadData();
    if (!autoRefresh) return;
    const interval = setInterval(loadData, 30000);
    return () => clearInterval(interval);
  }, [loadData, autoRefresh]);

  // Socket integration for real-time block updates
  useEffect(() => {
    // Connect to socket if not already connected
    if (!socketManager.isConnected()) {
      socketManager.connect();
    }

    // Subscribe to live blocks
    socketManager.subscribeBlocks();

    // Listen for new block events
    const unsubscribe = socketManager.onBlockUpdate((data: SocketBlockData) => {
      // Update stats height only (socket data is limited)
      setStats(prev => prev ? { ...prev, height: data.height } : null);

      const applyBlock = (block: BlockData) => {
        setLatestBlock(block);
        setRecentBlocks(prev =>
          prev.length === 0 || block.height > prev[0].height
            ? [block, ...prev.filter(b => b.height !== block.height)].slice(0, 20)
            : prev
        );
      };

      // The block event carries every field these cards render, so a new block
      // costs nothing beyond the socket frame. The fetch path stays for a
      // backend whose broadcaster isn't running (or an older payload): one REST
      // call per block, which is exactly what the polling used to be.
      const hasFullBlock = typeof data.numTxs === 'number' && typeof data.unixTime === 'number';
      if (hasFullBlock) {
        applyBlock({
          height: data.height,
          hash: data.hash,
          time: data.timestamp,
          timestamp: data.unixTime ?? 0,
          numTxs: data.numTxs ?? data.txCount,
          proposer: data.proposer ?? '',
          gasUsed: 0,
          gasWanted: 0,
        });
        return;
      }

      // Fetch full block data from API to get all fields
      getLatestBlock()
        .then(block => {
          applyBlock(block);
        })
        .catch(err => {
          console.error('[BlockchainExplorer] Failed to fetch full block data:', err);
          // Fallback: update with socket data if API fails
          const timestamp = new Date(data.timestamp).getTime() / 1000;
          applyBlock({
            height: data.height,
            hash: data.hash,
            timestamp: timestamp,
            time: data.timestamp,
            numTxs: data.txCount,
            gasUsed: 0,
            gasWanted: 0,
            proposer: '',
          });
        });
    });

    return () => {
      unsubscribe();
    };
  }, []);

  // Search block by height
  const handleBlockSearch = useCallback(async () => {
    if (!blockSearch.trim()) return;
    try {
      setError('');
      const height = parseInt(blockSearch);
      const block = await getBlock(height);
      setSelectedBlock(block);
      toast(`Block ${height} loaded`, true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load block';
      setError(msg);
      toast(msg, false);
    }
  }, [blockSearch]);

  // Search transaction by hash
  const handleTxSearch = useCallback(async () => {
    if (!txSearch.trim()) return;
    try {
      setError('');
      const tx = await getTransaction(txSearch);
      setSelectedTx(tx);
      toast('Transaction loaded');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load transaction';
      setError(msg);
      toast(msg, false);
    }
  }, [txSearch]);

  // Deep-link support: Transaction History links here as #/explorer?tx=<hash>.
  // The router keeps the query in the hash, so parse it from there and load
  // the referenced transaction on mount.
  useEffect(() => {
    const match = window.location.hash.match(/[?&]tx=([0-9A-Fa-f]+)/);
    if (!match) return;
    const hash = match[1];
    setTxSearch(hash);
    getTransaction(hash)
      .then((tx) => {
        setSelectedTx(tx);
        toast('Transaction loaded');
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : 'Failed to load transaction';
        setError(msg);
        toast(msg, false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Deep-link support: Search results link blocks here as #/explorer?height=<n>.
  // Open the Blocks tab and load the referenced block on mount.
  useEffect(() => {
    const match = window.location.hash.match(/[?&]height=(\d+)/);
    if (!match) return;
    const height = Number(match[1]);
    if (!Number.isInteger(height) || height <= 0) return;
    setBlockSearch(String(height));
    setActiveTab('blocks');
    getBlock(height)
      .then((block) => {
        setSelectedBlock(block);
        toast(`Block ${height} loaded`, true);
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : 'Failed to load block';
        setError(msg);
        toast(msg, false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A block card that prints a transaction count but lists nothing leaves the
  // count unverifiable. Fetch the block's rows from the explorer index whenever
  // a block is opened, including blocks with zero transactions — an empty list
  // is the evidence that the count is right, not a reason to skip the call.
  useEffect(() => {
    const height = selectedBlock?.height;
    if (!height) return;
    let cancelled = false;
    setBlockTxs([]);
    setBlockTxsError('');
    setBlockTxsLoading(true);
    getBlockTransactions(height)
      .then((rows) => {
        if (!cancelled) setBlockTxs(rows);
      })
      .catch((err) => {
        if (!cancelled) {
          setBlockTxsError(err instanceof Error ? err.message : 'Failed to load transactions in this block');
        }
      })
      .finally(() => {
        if (!cancelled) setBlockTxsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedBlock?.height]);

  // Loading state
  if (loading && !stats) {
    return (
      <div className="page-explorer">
        <div className="view-head">
          <h1 className="text-gradient">🔗 Blockchain Explorer</h1>
        </div>
        <div style={{ textAlign: 'center', padding: '40px', color: 'var(--txt-3)' }}>
          Loading blockchain data...
        </div>
      </div>
    );
  }

  return (
    <div className="page-explorer">
      {/* Header */}
      <div className="view-head">
        <div>
          <h1 className="text-gradient">🔗 Blockchain Explorer</h1>
          <span className="sub">Real-time blockchain statistics and data</span>
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          <label style={{ color: 'var(--txt-3)', fontSize: '13px' }}>
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
              style={{ marginRight: '6px' }}
            />
            Auto-refresh
          </label>
          <button className="btn btn-ghost btn-sm" onClick={loadData} disabled={loading}>
            ↻ Refresh
          </button>
        </div>
      </div>

      {/* Error display */}
      {error && (
        <div className="card" style={{ backgroundColor: 'var(--red-dark)', borderColor: 'var(--red)', padding: '12px', marginBottom: '16px' }}>
          <div style={{ color: 'var(--red)', fontSize: '13px' }}>⚠ {error}</div>
        </div>
      )}

      {/* Stats Overview */}
      {stats && (
        <div className="stats-grid stagger">
          <div className="stat-card">
            <div className="stat-label">Current Block Height</div>
            <div className="stat-value">{stats.height ? stats.height.toLocaleString() : '—'}</div>
            <div className="stat-detail">Network: {stats.chainId || '—'}</div>
          </div>

          <div className="stat-card">
            <div className="stat-label">Transactions in Block</div>
            <div className="stat-value">{stats.numTxs ?? '—'}</div>
            <div className="stat-detail">Total: {stats.totalTxs === null ? '—' : stats.totalTxs.toLocaleString()}</div>
          </div>

          <div className="stat-card">
            <div className="stat-label">Avg Block Time</div>
            <div className="stat-value">{typeof stats.averageBlockTime === 'number' ? `${stats.averageBlockTime.toFixed(2)}s` : '—'}</div>
            <div className="stat-detail">Block production rate</div>
          </div>

          <div className="stat-card">
            <div className="stat-label">Node Version</div>
            <div className="stat-value" style={{ fontSize: '14px', fontFamily: 'monospace' }}>
              {stats.nodeVersion || '—'}
            </div>
            <div className="stat-detail">Blockchain software</div>
          </div>
        </div>
      )}

      {/* Tabs */}
      <div className="tabs-row">
        <button
          className={`tab ${activeTab === 'overview' ? 'active' : ''}`}
          onClick={() => setActiveTab('overview')}
        >
          📊 Overview
        </button>
        <button
          className={`tab ${activeTab === 'blocks' ? 'active' : ''}`}
          onClick={() => setActiveTab('blocks')}
        >
          📦 Blocks
        </button>
        <button
          className={`tab ${activeTab === 'txs' ? 'active' : ''}`}
          onClick={() => setActiveTab('txs')}
        >
          💸 Transactions
        </button>
      </div>

      {/* Overview Tab */}
      {activeTab === 'overview' && latestBlock && (
        <div className="card card-glow bg-gradient-card">
          <div className="card-title">Latest Block</div>
          <div className="block-info">
            <div className="info-row">
              <span className="label">Block Height:</span>
              <span className="value mono">{latestBlock.height}</span>
            </div>
            <div className="info-row">
              <span className="label">Block Hash:</span>
              <span className="value mono" title={latestBlock.hash}>
                {fmtHash(latestBlock.hash)}
              </span>
            </div>
            <div className="info-row">
              <span className="label">Timestamp:</span>
              <span className="value">{fmtTime(latestBlock.timestamp)}</span>
            </div>
            <div className="info-row">
              <span className="label">Transactions:</span>
              <span className="value">{latestBlock.numTxs}</span>
            </div>
            <div className="info-row">
              <span className="label">Proposer:</span>
              <span className="value mono" title={latestBlock.proposer}>
                {fmtHash(latestBlock.proposer)}
              </span>
            </div>
            <div className="info-row">
              <span className="label">Gas Used:</span>
              <span className="value">{fmtNum(latestBlock.gasUsed)} / {fmtNum(latestBlock.gasWanted)}</span>
            </div>
          </div>
        </div>
      )}

      {/* Blocks Tab */}
      {activeTab === 'blocks' && (
        <div>
          <div className="search-row" style={{ marginBottom: '16px' }}>
            <input
              type="number"
              className="input"
              placeholder="🔍 Search block height..."
              value={blockSearch}
              onChange={(e) => setBlockSearch(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleBlockSearch()}
            />
            <button className="btn btn-primary btn-sm" onClick={handleBlockSearch} disabled={!blockSearch || loading}>
              Search
            </button>
          </div>

          {selectedBlock && (
            <div className="card card-glow bg-gradient-card">
              <div className="card-title">Block #{selectedBlock.height.toLocaleString()}</div>
              <div className="block-info">
                <div className="info-row">
                  <span className="label">Hash:</span>
                  <span className="value mono">{selectedBlock.hash}</span>
                </div>
                <div className="info-row">
                  <span className="label">Timestamp:</span>
                  <span className="value">{fmtTime(selectedBlock.timestamp)}</span>
                </div>
                <div className="info-row">
                  <span className="label">Transactions:</span>
                  <span className="value">{selectedBlock.numTxs}</span>
                </div>
                <div className="info-row">
                  <span className="label">Proposer:</span>
                  <span className="value mono">{selectedBlock.proposer}</span>
                </div>
                <div className="info-row">
                  <span className="label">Gas Used/Wanted:</span>
                  <span className="value">{fmtNum(selectedBlock.gasUsed)} / {fmtNum(selectedBlock.gasWanted)}</span>
                </div>
              </div>

              <div style={{ borderTop: '1px solid var(--bg-2)', marginTop: '12px', paddingTop: '12px' }}>
                <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--txt-2)', marginBottom: '8px' }}>
                  Transactions in this block
                </div>
                {blockTxsLoading ? (
                  <div style={{ padding: '12px', textAlign: 'center', color: 'var(--txt-3)', fontSize: '12px' }}>
                    Loading…
                  </div>
                ) : blockTxsError ? (
                  <div style={{ padding: '12px', textAlign: 'center', color: 'var(--red)', fontSize: '12px' }}>
                    {blockTxsError}
                  </div>
                ) : blockTxs.length === 0 ? (
                  <div style={{ padding: '12px', textAlign: 'center', color: 'var(--txt-3)', fontSize: '12px' }}>
                    No transaction recorded in block {selectedBlock.height.toLocaleString()}.
                  </div>
                ) : (
                  <>
                    <div className="tx-list">
                      {blockTxs.map((tx) => (
                        <TxRow
                          key={tx.hash}
                          tx={tx}
                          onSelect={() => {
                            setSelectedTx(tx);
                            setActiveTab('txs');
                          }}
                        />
                      ))}
                    </div>
                    {blockTxs.length < selectedBlock.numTxs && (
                      <div style={{ padding: '10px 12px 0', fontSize: '11px', color: 'var(--txt-3)' }}>
                        {selectedBlock.numTxs - blockTxs.length} of the {selectedBlock.numTxs} transactions in this
                        block are not in the explorer index yet.
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          )}

          <div className="card card-glow bg-gradient-card">
            <div className="card-title">Recent Blocks</div>
            <div className="tx-list">
              {recentBlocks.length === 0 ? (
                <div style={{ padding: '16px', textAlign: 'center', color: 'var(--txt-3)' }}>
                  No blocks available
                </div>
              ) : (
                recentBlocks.map((block) => (
                  <div
                    key={block.height}
                    className="tx-item card-hover"
                    onClick={() => {
                      setSelectedBlock(block);
                      setBlockSearch(String(block.height));
                    }}
                    style={{ cursor: 'pointer', padding: '12px', borderBottom: '1px solid var(--bg-2)' }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <div>
                        <div style={{ fontSize: '13px', fontWeight: 600 }}>
                          Block #{block.height.toLocaleString()}
                        </div>
                        <div style={{ fontSize: '11px', color: 'var(--txt-3)' }}>
                          {block.timestamp ? new Date(block.timestamp * 1000).toLocaleString() : '—'}
                        </div>
                        <div className="mono" style={{ fontSize: '11px', color: 'var(--txt-3)' }}>
                          {fmtHash(block.hash)}
                        </div>
                      </div>
                      <div style={{ textAlign: 'right' }}>
                        <div style={{ fontSize: '12px' }}>{block.numTxs} tx{block.numTxs !== 1 ? 's' : ''}</div>
                        <div style={{ fontSize: '11px', color: 'var(--txt-3)' }} title={block.proposer}>
                          Proposer: {fmtHash(block.proposer)}
                        </div>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Transactions Tab */}
      {activeTab === 'txs' && (
        <div>
          <div className="search-row" style={{ marginBottom: '16px' }}>
            <input
              type="text"
              className="input"
              placeholder="🔍 Search transaction hash..."
              value={txSearch}
              onChange={(e) => setTxSearch(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleTxSearch()}
            />
            <button className="btn btn-primary btn-sm" onClick={handleTxSearch} disabled={!txSearch || loading}>
              Search
            </button>
          </div>

          {selectedTx && (
            <div className="card card-glow bg-gradient-card" style={{ marginBottom: '16px' }}>
              <div className="card-title">Transaction Details</div>
              <div className="block-info">
                <div className="info-row">
                  <span className="label">Hash:</span>
                  <span className="value mono">{selectedTx.hash}</span>
                </div>
                <div className="info-row">
                  <span className="label">Height:</span>
                  <span className="value">{selectedTx.height}</span>
                </div>
                {selectedTx.txType && (
                  <div className="info-row">
                    <span className="label">Type:</span>
                    <span className="value mono">{selectedTx.txType}</span>
                  </div>
                )}
                <div className="info-row">
                  <span className="label">Status:</span>
                  <span className="value" style={{ color: selectedTx.status === 'success' ? 'var(--green)' : 'var(--red)' }}>
                    {(selectedTx.status || 'unknown').toUpperCase()}
                  </span>
                </div>
                <div className="info-row">
                  <span className="label">Timestamp:</span>
                  <span className="value">{selectedTx.timestamp ? new Date(selectedTx.timestamp * 1000).toLocaleString() : '—'}</span>
                </div>
                <div className="info-row">
                  <span className="label">Gas Used/Wanted:</span>
                  <span className="value">{selectedTx.gasUsed !== undefined ? fmtNum(selectedTx.gasUsed) : '—'} / {selectedTx.gasWanted !== undefined ? fmtNum(selectedTx.gasWanted) : '—'}</span>
                </div>
                {selectedTx.fee !== undefined && (
                  <div className="info-row">
                    <span className="label">Fee:</span>
                    <span className="value">{fmtAmount(selectedTx.fee, selectedTx.feeDenom)}</span>
                  </div>
                )}
                {selectedTx.from && (
                  <div className="info-row">
                    <span className="label">From:</span>
                    <span className="value mono"><AddressIdentity address={selectedTx.from} label="From" size={16} showAddress={false} />{selectedTx.from}</span>
                  </div>
                )}
                {selectedTx.to && (
                  <div className="info-row">
                    <span className="label">To:</span>
                    <span className="value mono"><AddressIdentity address={selectedTx.to} label="To" size={16} showAddress={false} />{selectedTx.to}</span>
                  </div>
                )}
                {selectedTx.amount && (
                  <div className="info-row">
                    <span className="label">Amount:</span>
                    <span className="value">{fmtAmount(selectedTx.amount, selectedTx.denom)}</span>
                  </div>
                )}
                {selectedTx.memo && (
                  <div className="info-row">
                    <span className="label">Memo:</span>
                    <span className="value">{selectedTx.memo}</span>
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="card card-glow bg-gradient-card">
            <div className="card-title">Recent Transactions</div>
            <div className="tx-list">
              {recentTxs.length === 0 ? (
                <div style={{ padding: '16px', textAlign: 'center', color: 'var(--txt-3)' }}>
                  No transaction has been included in a block yet.
                </div>
              ) : (
                recentTxs.map((tx) => (
                  <TxRow key={tx.hash} tx={tx} onSelect={() => setSelectedTx(tx)} />
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
