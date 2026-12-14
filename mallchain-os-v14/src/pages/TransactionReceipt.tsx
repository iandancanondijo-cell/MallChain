/**
 * #/receipt/<hash> — a human-readable receipt for one chain transaction.
 *
 * Reads GET /api/send/status/:txHash, which returns the signed tx body next to
 * the result: the memo and the messages are what both sides actually agreed to,
 * so the page renders them instead of only printing a hash. Public like the
 * explorer — a receipt is shareable proof of a payment, not account data.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft, CheckCircle2, XCircle, Clock3, Copy, ExternalLink, RefreshCw,
  Loader2, FileText, Blocks,
} from 'lucide-react';
import { api } from '../services/api';
import './TransactionReceipt.css';

interface TxMessage {
  '@type'?: string;
  [key: string]: unknown;
}

interface TxStatus {
  success: boolean;
  status: 'confirmed' | 'failed' | 'pending';
  hash?: string;
  height?: string;
  code?: number;
  gasUsed?: string;
  gasWanted?: string;
  timestamp?: string;
  rawLog?: string;
  memo?: string;
  messages?: TxMessage[];
  source?: string;
  message?: string;
}

const HASH_RE = /^[0-9a-fA-F]{64}$/;

function denomLabel(denom: string): string {
  if (denom === 'mlcoin') return 'MALL';
  return denom.toUpperCase();
}

function groupDigits(value: string): string {
  const clean = String(value).trim();
  if (!/^\d+$/.test(clean)) return clean;
  return clean.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Render one message field the way a receipt should read, not as JSON. */
function formatValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const allCoins = value.length > 0 && value.every(
      (row) => row && typeof row === 'object' && 'denom' in row && 'amount' in row,
    );
    if (allCoins) {
      return value.map((row) => {
        const coin = row as { denom: string; amount: string };
        return `${groupDigits(String(coin.amount))} ${denomLabel(String(coin.denom))}`;
      }).join(' + ');
    }
    const allStrings = value.every((row) => typeof row === 'string');
    if (allStrings) return value.join(', ');
  }
  return JSON.stringify(value);
}

function fieldLabel(key: string): string {
  if (key === '@type') return 'Message';
  return key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function messageTitle(message: TxMessage): string {
  const type = String(message['@type'] || 'Message');
  return type.split('.').pop() || type;
}

function formatTimestamp(timestamp?: string): string {
  if (!timestamp) return '';
  const parsed = new Date(timestamp);
  return Number.isNaN(parsed.getTime()) ? timestamp : parsed.toLocaleString();
}

export default function TransactionReceipt({
  navigate, hash,
}: { navigate: (p: string) => void; hash: string }) {
  const cleanHash = String(hash || '').replace(/^0x/i, '').trim();
  const valid = HASH_RE.test(cleanHash);

  const [status, setStatus] = useState<TxStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    if (!valid) {
      setLoading(false);
      setError('That is not a transaction hash — a Mallchain tx hash is 64 hexadecimal characters.');
      return;
    }
    setLoading(true);
    setError('');
    const result = await api.get<TxStatus>(`/api/send/status/${cleanHash}`);
    setLoading(false);
    if (!result.ok) {
      setError(result.serverMessage || result.error || 'Could not read this transaction from the chain');
      return;
    }
    setStatus(result.data || null);
  }, [cleanHash, valid]);

  useEffect(() => { void load(); }, [load]);

  const copyHash = async () => {
    try {
      await navigator.clipboard.writeText(cleanHash);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setError('Could not copy the hash to the clipboard');
    }
  };

  const confirmed = status?.status === 'confirmed';
  const failed = status?.status === 'failed';
  const pending = Boolean(status && !confirmed && !failed);
  const messages = status?.messages ?? [];

  return (
    <div className="receipt-page">
      <main className="receipt-main">
        <button type="button" className="receipt-back" onClick={() => navigate('/explorer')}>
          <ArrowLeft size={15} aria-hidden="true" /> Explorer
        </button>

        <section className="receipt-card" aria-label="Transaction receipt">
          <header className="receipt-head">
            <span className={'receipt-icon' + (confirmed ? ' is-confirmed' : failed ? ' is-failed' : ' is-pending')}>
              {loading ? <Loader2 size={26} className="receipt-spin" aria-hidden="true" />
                : confirmed ? <CheckCircle2 size={26} aria-hidden="true" />
                  : failed ? <XCircle size={26} aria-hidden="true" />
                    : <Clock3 size={26} aria-hidden="true" />}
            </span>
            <div className="receipt-head-text">
              <h1>
                {loading ? 'Reading the chain…'
                  : confirmed ? 'Confirmed on-chain'
                    : failed ? 'Failed on-chain'
                      : 'Not on chain yet'}
              </h1>
              <p className="receipt-hash" title={cleanHash}>{cleanHash || 'No hash provided'}</p>
            </div>
          </header>

          {loading ? (
            <p className="receipt-note">Asking the node for this transaction…</p>
          ) : error ? (
            <>
              <p className="receipt-note receipt-note--error">{error}</p>
              <div className="receipt-actions">
                <button type="button" className="btn btn-ghost" onClick={() => void load()}>
                  <RefreshCw size={13} style={{ marginRight: 6 }} /> Try again
                </button>
              </div>
            </>
          ) : status && pending ? (
            <>
              <p className="receipt-note">
                {status.message || 'The node has not indexed this transaction yet. It may still be in the mempool.'}
              </p>
              <div className="receipt-actions">
                <button type="button" className="btn btn-ghost" onClick={() => void load()}>
                  <RefreshCw size={13} style={{ marginRight: 6 }} /> Check again
                </button>
              </div>
            </>
          ) : status ? (
            <>
              <dl className="receipt-facts">
                <div>
                  <dt><Blocks size={12} aria-hidden="true" /> Block</dt>
                  <dd className="mono">{status.height || '—'}</dd>
                </div>
                <div>
                  <dt><Clock3 size={12} aria-hidden="true" /> Time</dt>
                  <dd>{formatTimestamp(status.timestamp) || '—'}</dd>
                </div>
                <div>
                  <dt>Status code</dt>
                  <dd className="mono">{status.code ?? 0}</dd>
                </div>
                <div>
                  <dt>Gas used / wanted</dt>
                  <dd className="mono">
                    {groupDigits(status.gasUsed || '0')} / {groupDigits(status.gasWanted || '0')}
                  </dd>
                </div>
              </dl>

              {status.memo ? (
                <div className="receipt-memo">
                  <span className="receipt-label"><FileText size={12} aria-hidden="true" /> Memo</span>
                  <p>{status.memo}</p>
                </div>
              ) : null}

              {messages.length > 0 && (
                <div className="receipt-messages">
                  <h2>Signed messages</h2>
                  {messages.map((message, index) => (
                    <article key={index} className="receipt-message">
                      <h3>{messageTitle(message)}</h3>
                      <dl>
                        {Object.entries(message)
                          .filter(([key]) => key !== '@type')
                          .map(([key, value]) => (
                            <div key={key}>
                              <dt>{fieldLabel(key)}</dt>
                              <dd className={typeof value === 'string' && value.length > 28 ? 'mono receipt-wrap' : undefined}>
                                {formatValue(value)}
                              </dd>
                            </div>
                          ))}
                      </dl>
                    </article>
                  ))}
                </div>
              )}

              {failed && status.rawLog && (
                <div className="receipt-rawlog">
                  <span className="receipt-label">Node error</span>
                  <pre>{status.rawLog}</pre>
                </div>
              )}

              <div className="receipt-actions">
                <button type="button" className="btn btn-ghost" onClick={() => void copyHash()}>
                  <Copy size={13} style={{ marginRight: 6 }} /> {copied ? 'Hash copied' : 'Copy hash'}
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => navigate(`/explorer?tx=${cleanHash}`)}
                >
                  <ExternalLink size={13} style={{ marginRight: 6 }} /> Open in Explorer
                </button>
              </div>
            </>
          ) : null}
        </section>
      </main>
    </div>
  );
}
