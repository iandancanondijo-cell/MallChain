import { useState, useCallback, useEffect } from 'react';
import { store } from '../../store/store';
import { useStoreVersion, fmtNum, StatusChip, toast } from '../../components/ui';
import { useTransactionData } from '../../hooks/useTransactionData';
import { useTxTypes } from '../../hooks/useTxTypes';
import { TransactionDetailModal } from './TransactionDetailModal';
import { AddressIdentity } from '../../components/WalletIdentity';
import { txIcon, txTimeText, txTitle } from '../../utils/txPresentation';
import { LoadingState } from '../../components/LoadingState';

/**
 * Task 13.5-13.12: Real transaction history with pagination, filtering, and real-time updates
 * - Fetches real transactions from API
 * - Implements pagination (20 per page)
 * - Supports type filtering by direction (send/receive) and by category, the
 *   options for which are read from GET /api/tx/types rather than hardcoded
 *   here (see hooks/useTxTypes)
 * - Supports status filtering (pending, confirmed, failed)
 * - Real-time auto-updates via Socket.IO
 */
export default function WalletHistory() {
  useStoreVersion();
  const st = store.state;
  const txTypes = useTxTypes();
  const [type, setType] = useState('');
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [page, setPage] = useState(1);
  const [selectedTxId, setSelectedTxId] = useState<string | null>(null);

  // Debounce free-text search so every keystroke doesn't trigger a fetch.
  const [debouncedSearch, setDebouncedSearch] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 400);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, startDate, endDate]);

  // Task 13.5: Fetch real transactions with filters and pagination
  const { transactions, total, pageSize, hasMore, loading, error } = useTransactionData({
    walletAddress: st.wallet.address,
    page,
    pageSize: 20,
    type: type || undefined,
    status: status || undefined,
    search: debouncedSearch || undefined,
    startDate: startDate ? new Date(startDate).toISOString() : undefined,
    endDate: endDate ? new Date(endDate).toISOString() : undefined,
  });

  const totalPages = Math.ceil(total / pageSize);

  /**
   * Export transactions as CSV
   *
   * `type` is the direction and `tx_type` the published category, because a
   * stake and a transfer both read as 'send' on the first axis alone. An
   * unknown timestamp exports as blank rather than 1970-01-01, which a
   * spreadsheet would otherwise silently accept as a date.
   *
   * `balance_before`/`balance_after` are the wallet's own state either side of
   * the block as the chain recorded it (see txBalanceText); both blank means the
   * node could not give that height, which is not the same as having held zero.
   */
  const exportCsv = useCallback(() => {
    const cell = (value: string | number | undefined | null) => {
      const text = String(value ?? '').replace(/,/g, ' ');
      return /["]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const rows = [['id', 'type', 'tx_type', 'amount', 'asset', 'status', 'from', 'to', 'fee', 'note', 'timestamp', 'block', 'balance_before', 'balance_after', 'balance_change'].join(',')];
    transactions.forEach((t) => {
      const b = t.balance;
      const delta = b && b.before !== null ? Math.round((b.after - b.before) * 1e6) / 1e6 : '';
      rows.push(
        [
          t.id,
          t.type,
          t.txType,
          t.amount,
          t.asset,
          t.status,
          t.from || '',
          t.to || '',
          t.fee || '',
          t.note || '',
          t.ts > 0 ? new Date(t.ts).toISOString() : '',
          t.blockNumber ?? '',
          b?.before ?? '',
          b?.after ?? '',
          delta,
        ].map(cell).join(',')
      );
    });
    const blob = new Blob([rows.join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `mallchain-tx-history-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast('Transaction history exported as CSV');
  }, [transactions]);

  return (
    <div>
      <div className="view-head">
        <h1 className="text-gradient">Transaction history</h1>
        <span className="sub">{total} transactions</span>
        <button className="btn btn-ghost btn-sm" onClick={exportCsv} disabled={transactions.length === 0}>
          ⬇ Export CSV
        </button>
      </div>

      {/* Task 13.13: Error message */}
      {error && (
        <div className="card card-glow bg-gradient-card" style={{ backgroundColor: 'var(--red-dark)', borderColor: 'var(--red)', padding: '16px', marginBottom: '16px' }}>
          <div style={{ color: 'var(--red)', fontSize: '13px' }}>⚠ {error}</div>
        </div>
      )}

      {/* Task 13.8-13.9: Filters. The category options come from
          GET /api/tx/types — the same table /api/tx/history classifies rows
          with — so the filter cannot offer a category the server would answer
          an empty page for, and a new module's transactions become filterable
          as soon as the backend classifies them. */}
      <div className="filter-row" style={{ flexWrap: 'wrap', gap: 8 }}>
        <select className="input" value={type} onChange={(e) => { setType(e.target.value); setPage(1); }} aria-label="Filter by transaction type">
          <option value="">All types</option>
          <optgroup label="Direction">
            {txTypes.directions.map((direction) => (
              <option key={direction} value={direction}>
                {direction === 'send' ? 'Sent by this wallet' : 'Received by this wallet'}
              </option>
            ))}
          </optgroup>
          {txTypes.types.length > 0 && (
            <optgroup label="Category">
              {txTypes.types
                .filter((entry) => !txTypes.directions.includes(entry.value))
                .map((entry) => (
                  <option key={entry.value} value={entry.value} title={entry.description}>
                    {entry.label}
                  </option>
                ))}
            </optgroup>
          )}
        </select>
        <select className="input" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
          <option value="">All statuses</option>
          <option value="confirmed">Confirmed</option>
          <option value="pending">Pending</option>
          <option value="failed">Failed</option>
        </select>
        <input
          className="input"
          type="search"
          placeholder="Search hash or address…"
          aria-label="Search transactions by hash or address"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{ minWidth: 200 }}
        />
        <label className="tiny muted" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          From
          <input
            className="input"
            type="date"
            aria-label="Start date"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
          />
        </label>
        <label className="tiny muted" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          To
          <input
            className="input"
            type="date"
            aria-label="End date"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
          />
        </label>
        {(type || status || search || startDate || endDate) && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => { setType(''); setStatus(''); setSearch(''); setStartDate(''); setEndDate(''); }}
          >
            Clear filters
          </button>
        )}
      </div>

      <div className="card card-glow bg-gradient-card stagger" aria-busy={loading && transactions.length === 0} aria-label={loading && transactions.length === 0 ? 'Loading transactions' : undefined}>
        {loading && transactions.length === 0 ? (
          <LoadingState fill />
        ) : transactions.length === 0 ? (
          <div className="empty" style={{ color: 'var(--txt-3)', padding: 26, textAlign: 'center' }}>
            No transactions yet — send or receive MALL to get started.
          </div>
        ) : (
          <>
            {/* Task 13.6: Display only real transactions */}
            {transactions.map((t) => {
              // The row's other side: a received tx came *from* someone,
              // everything else went *to* someone. Swap/stake records carry a
              // `to` when they have one at all.
              const party = t.type === 'receive' ? t.from : (t.to || t.from);
              return (
              <div
                key={t.id}
                className="list-row"
                onClick={() => setSelectedTxId(t.id)}
                style={{ cursor: 'pointer', transition: 'background-color 0.2s' }}
                onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = 'var(--bg-2)')}
                onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = 'transparent')}
              >
                <span style={{ fontSize: 15 }} title={t.txTypeLabel}>{txIcon(t)}</span>
                <div className="grow">
                  <div className="t">
                    {txTitle(t)} · {fmtNum(t.amount)} {t.asset}
                  </div>
                  <div className="m mono">
                    {t.note
                      ? t.note
                      : party
                        ? <AddressIdentity address={party} label={t.type === 'receive' ? 'From' : 'To'} size={18} />
                        // No counterparty on this record at all — the hash is
                        // the only thing left that identifies it.
                        : (t.hash?.slice(0, 8) || '')}
                    {' · '}{txTimeText(t.ts)}
                  </div>
                </div>
                <StatusChip status={t.status} />
              </div>
              );
            })}
          </>
        )}
      </div>

      {/* Task 13.7: Pagination controls */}
      {totalPages > 1 && (
        <div className="card card-glow bg-gradient-card" style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '8px', padding: '16px' }}>
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => setPage(Math.max(1, page - 1))}
            disabled={page <= 1 || loading}
          >
            ← Previous
          </button>
          <span style={{ opacity: 0.7, fontSize: '13px' }}>
            Page {page} of {totalPages}
          </span>
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => setPage(Math.min(totalPages, page + 1))}
            disabled={page >= totalPages || loading}
          >
            Next →
          </button>
        </div>
      )}

      {/* Task 13.10: Transaction detail modal */}
      <TransactionDetailModal
        transactionId={selectedTxId || ''}
        isOpen={selectedTxId !== null}
        onClose={() => setSelectedTxId(null)}
        address={st.wallet.address}
      />
    </div>
  );
}