/**
 * Explorer API Service
 * Fetches blockchain data from backend explorer endpoints
 * Phase 7: Blockchain integration
 *
 * Consistency: Uses the shared `api` service (api.ts) for every call so all
 * explorer requests benefit from the same JWT auth, 401 interceptor,
 * network-error toast, request deduplication, and uniform error shape that
 * the rest of the app relies on. Raw fetch() is intentionally not used here.
 */

import { api } from './api';

export interface BlockData {
  height: number;
  hash: string;
  time: string;
  timestamp: number;
  numTxs: number;
  proposer: string;
  gasUsed: number;
  gasWanted: number;
}

export interface TransactionData {
  hash: string;
  height: number;
  /** Not every tx source reports gas (transactions recorded before the indexer tracked it don't) — render "—" when absent, don't assume 0. */
  gasUsed?: number;
  gasWanted?: number;
  status: 'success' | 'failed';
  timestamp: number;
  logs: string;
  /** Only present on the indexed list (GET /api/explorer/transactions) — a single-tx lookup by hash doesn't carry these. */
  from?: string;
  to?: string;
  amount?: string;
  /** Denomination `amount` is expressed in (`MALL`, `stake`, …). Never assume MALL. */
  denom?: string;
  fee?: number;
  feeDenom?: string;
  memo?: string;
  txType?: string;
}

export interface BlockStats {
  height: number;
  time: string;
  numTxs: number;
  /** Real cumulative indexed-tx count; null when genuinely unavailable (not a fabricated fallback). */
  totalTxs: number | null;
  /** Real measured interval over the last several blocks; null if there aren't enough blocks yet to sample. */
  averageBlockTime: number | null;
  lastBlockHeight: number;
  chainId: string;
  nodeVersion: string;
}

interface RawBlockEnvelope {
  block: {
    height: number;
    hash: string | null;
    chainId: string;
    blockTime: { iso: string | null; unix: number | null };
    proposer: string;
    txCount: number;
  };
}

interface RawTxEnvelope {
  transaction: {
    txHash: string;
    height: number;
    time: string;
    success: boolean;
    gasUsed?: string | number;
    gasWanted?: string | number;
    rawLog?: string;
  };
}

/** One row of the explorer's Postgres transaction index (snake_case, as queried). */
interface RawIndexedTx {
  hash: string;
  block_height: string | number;
  sender: string | null;
  receiver: string | null;
  amount: string | number | null;
  denom: string | null;
  fee: string | number | null;
  fee_denom: string | null;
  status: string | null;
  tx_type: string | null;
  memo: string | null;
  gas_used: string | number | null;
  gas_wanted: string | number | null;
  raw_log: string | null;
  timestamp: string | null;
}

export interface IbcConnection {
  id: string;
  clientId: string;
  state: string;
  versions: string[];
  delayPeriod: string;
  counterparty: {
    clientId: string;
    connectionId: string;
  };
}

export interface IbcChannel {
  portId: string;
  channelId: string;
  state: string;
  ordering: string;
  version: string;
  connectionHops: string[];
  counterparty: {
    portId: string;
    channelId: string;
  };
}

export interface IbcOverview {
  chainId: string;
  height: number | null;
  fetchedAt: string;
  connections: IbcConnection[];
  channels: IbcChannel[];
  counts: {
    connections: number;
    openConnections: number;
    channels: number;
    openChannels: number;
  };
  errors: {
    connections: string | null;
    channels: string | null;
  };
}

export async function getIbcOverview(): Promise<IbcOverview> {
  const res = await api.get<IbcOverview>('/api/explorer/ibc');
  if (!res.ok || !res.data) throw new Error(res.error || 'Failed to fetch IBC state');
  return res.data;
}

/**
 * Get latest block information
 */
export async function getLatestBlock(): Promise<BlockData> {
  const res = await api.get<BlockData>('/api/explorer/latest');
  if (!res.ok || !res.data) throw new Error(res.error || 'Failed to fetch latest block');
  return res.data;
}

/**
 * Get block by height
 */
export async function getBlock(height: number): Promise<BlockData> {
  const res = await api.get<RawBlockEnvelope>(`/api/explorer/block/${height}`);
  if (!res.ok || !res.data) throw new Error(res.error || `Failed to fetch block ${height}`);
  // Backend returns {success, block: {...}, source}, not a flat BlockData.
  // Block-level gas isn't tracked by this chain's explorer service (only per-tx),
  // so it's reported as 0 rather than left undefined.
  const block = res.data.block;
  return {
    height: Number(block.height) || 0,
    hash: block.hash || '',
    time: block.blockTime?.iso || '',
    timestamp: block.blockTime?.unix || 0,
    numTxs: block.txCount || 0,
    proposer: block.proposer || '',
    gasUsed: 0,
    gasWanted: 0,
  };
}

/**
 * Get transaction by hash
 */
export async function getTransaction(hash: string): Promise<TransactionData> {
  const res = await api.get<RawTxEnvelope>(`/api/explorer/tx/${hash}`);
  if (!res.ok || !res.data) throw new Error(res.error || `Failed to fetch transaction ${hash}`);
  const tx = res.data.transaction;
  return {
    hash: tx.txHash,
    height: Number(tx.height) || 0,
    timestamp: tx.time ? Math.floor(new Date(tx.time).getTime() / 1000) : 0,
    status: tx.success ? 'success' : 'failed',
    gasUsed: tx.gasUsed !== undefined ? Number(tx.gasUsed) : undefined,
    gasWanted: tx.gasWanted !== undefined ? Number(tx.gasWanted) : undefined,
    logs: tx.rawLog || '',
  };
}

/**
 * Get recent blocks list
 */
export async function getRecentBlocks(limit = 20): Promise<BlockData[]> {
  const res = await api.get<{ blocks: BlockData[] }>('/api/explorer/blocks', { limit });
  if (!res.ok || !res.data) throw new Error(res.error || 'Failed to fetch recent blocks');
  return res.data.blocks || [];
}

/**
 * Get blockchain stats
 */
export async function getBlockchainStats(): Promise<BlockStats> {
  const res = await api.get<BlockStats>('/api/blockchain/stats');
  if (!res.ok || !res.data) throw new Error(res.error || 'Failed to fetch blockchain stats');
  return res.data;
}

/**
 * Get blockchain health
 */
export async function getBlockchainHealth(): Promise<unknown> {
  const res = await api.get('/api/blockchain/health');
  if (!res.ok) throw new Error(res.error || 'Failed to fetch blockchain health');
  return res.data;
}

/**
 * Get recent transactions
 *
 * Reads the explorer's Postgres transaction index, which is built from block
 * data: one row per transaction actually included in a block, keyed by its
 * sha256 hash. `/api/blockchain/transactions` is not used here — it serves the
 * mlcoin module's internal transfer log, whose ids (`TX-80`) aren't tx hashes
 * and whose heights run past the chain's tip, so nothing on that list could be
 * opened or matched to a block.
 */
function toTransactionData(row: RawIndexedTx): TransactionData {
  return {
    hash: row.hash,
    height: Number(row.block_height) || 0,
    gasUsed: row.gas_used != null ? Number(row.gas_used) : undefined,
    gasWanted: row.gas_wanted != null ? Number(row.gas_wanted) : undefined,
    status: row.status === 'failed' ? 'failed' : 'success',
    timestamp: row.timestamp ? Math.floor(new Date(row.timestamp).getTime() / 1000) : 0,
    logs: row.raw_log || '',
    from: row.sender || undefined,
    to: row.receiver || undefined,
    amount: row.amount != null ? String(row.amount) : undefined,
    denom: row.denom || undefined,
    fee: row.fee != null ? Number(row.fee) : undefined,
    feeDenom: row.fee_denom || undefined,
    memo: row.memo || undefined,
    txType: row.tx_type || undefined,
  };
}

export async function getRecentTransactions(limit = 20): Promise<TransactionData[]> {
  const res = await api.get<{ data: RawIndexedTx[] }>('/api/explorer/transactions', { limit });
  if (!res.ok || !res.data) throw new Error(res.error || 'Failed to fetch recent transactions');
  return (res.data.data || []).map(toTransactionData);
}

/** The transactions a specific block carries, in the order they appear in it. */
export async function getBlockTransactions(height: number): Promise<TransactionData[]> {
  const res = await api.get<{ data: RawIndexedTx[] }>(`/api/explorer/blocks/${height}/transactions`);
  if (!res.ok || !res.data) throw new Error(res.error || `Failed to fetch transactions in block ${height}`);
  return (res.data.data || []).map(toTransactionData);
}
