const axios = require('axios');
const { config } = require('../config');

const CHAIN_REST = config.chain.rest.replace(/\/$/, '');
const RPC = config.chain.rpc.replace(/\/$/, '');

function formatTimes(isoString) {
  if (!isoString) {
    return { iso: null, unix: null, utc: null, local: null };
  }
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    return { iso: isoString, unix: null, utc: null, local: null };
  }
  return {
    iso: date.toISOString(),
    unix: Math.floor(date.getTime() / 1000),
    utc: date.toUTCString(),
    // Use separate dateStyle/timeStyle options without timeZoneName to avoid conflict
    local: date.toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }),
  };
}

function decodeHash(b64OrHex) {
  if (!b64OrHex) return null;
  if (/^[0-9A-Fa-f]+$/.test(b64OrHex) && b64OrHex.length === 64) {
    return b64OrHex.toUpperCase();
  }
  try {
    return Buffer.from(b64OrHex, 'base64').toString('hex').toUpperCase();
  } catch {
    return b64OrHex;
  }
}

/**
 * Normalize a validator address (20 bytes) to uppercase hex.
 *
 * The node is inconsistent about this field's encoding — REST/RPC block
 * responses send base64, the `NewBlock` event websocket sends hex — so the
 * explorer decodes explicitly instead of forwarding whichever form a given
 * endpoint happened to use. Without this the same validator appeared as two
 * different strings between a polled block row and a socket-pushed one.
 */
function decodeAddress(b64OrHex) {
  if (!b64OrHex) return '';
  if (/^[0-9a-fA-F]{40}$/.test(b64OrHex)) return b64OrHex.toUpperCase();
  const bytes = Buffer.from(b64OrHex, 'base64');
  if (bytes.length === 20) return bytes.toString('hex').toUpperCase();
  return String(b64OrHex);
}

/**
 * Normalize Cosmos REST block into explorer-friendly shape.
 * Canonical block time is header.time (BFT time for this height).
 */
function normalizeRestBlock(data) {
  const block = data?.block;
  const blockId = data?.block_id;
  const header = block?.header || {};
  const height = header.height || '0';
  const time = formatTimes(header.time);

  const txs = block?.data?.txs || [];
  const lastCommit = block?.last_commit || {};

  return {
    height: Number(height),
    hash: decodeHash(blockId?.hash),
    chainId: header.chain_id,
    blockTime: time,
    proposer: decodeAddress(header.proposer_address),
    txCount: txs.length,
    transactions: txs.map((tx, i) => ({
      index: i,
      rawLength: typeof tx === 'string' ? tx.length : 0,
    })),
    lastCommit: {
      note: 'Commits included in this block header are for the previous height.',
      height: Number(lastCommit.height || 0),
      round: lastCommit.round ?? 0,
      blockHash: decodeHash(lastCommit.block_id?.hash),
      signatureCount: (lastCommit.signatures || []).length,
    },
    header: {
      appHash: header.app_hash,
      dataHash: header.data_hash,
      validatorsHash: header.validators_hash,
    },
  };
}

/**
 * Normalize Cosmos REST tx response.
 */
function normalizeRestTx(data) {
  const tx = data?.tx_response || data;
  const time = formatTimes(tx.timestamp || tx.tx_response?.timestamp);

  return {
    txHash: (tx.txhash || tx.hash || '').toUpperCase(),
    height: Number(tx.height || 0),
    time,
    code: tx.code ?? 0,
    success: (tx.code ?? 0) === 0,
    gasUsed: tx.gas_used,
    gasWanted: tx.gas_wanted,
    codespace: tx.codespace || '',
    memo: tx.tx?.body?.memo || tx.body?.memo || '',
    messageCount: (tx.tx?.body?.messages || tx.body?.messages || []).length,
    rawLog: tx.raw_log || '',
  };
}

async function fetchBlockFromRest(height) {
  const url =
    height === 'latest'
      ? `${CHAIN_REST}/cosmos/base/tendermint/v1beta1/blocks/latest`
      : `${CHAIN_REST}/cosmos/base/tendermint/v1beta1/blocks/${height}`;
  const response = await axios.get(url, { timeout: 10000 });
  return normalizeRestBlock(response.data);
}

async function fetchBlockFromRpc(height) {
  const path =
    height === 'latest' ? `${RPC}/block` : `${RPC}/block?height=${height}`;
  const response = await axios.get(path, { timeout: 10000 });
  const result = response.data?.result;
  if (!result?.block) {
    throw new Error('block_not_found');
  }
  const header = result.block.header;
  const time = formatTimes(header.time);
  const txs = result.block.data?.txs || [];
  const lastCommit = result.block.last_commit || {};

  return {
    height: Number(header.height),
    hash: result.block_id?.hash || null,
    chainId: header.chain_id,
    blockTime: time,
    proposer: decodeAddress(header.proposer_address),
    txCount: txs.length,
    transactions: txs.map((tx, i) => ({
      index: i,
      rawLength: typeof tx === 'string' ? tx.length : 0,
    })),
    lastCommit: {
      note: 'Commits included in this block header are for the previous height.',
      height: Number(lastCommit.height || 0),
      round: lastCommit.round ?? 0,
      blockHash: lastCommit.block_id?.hash || null,
      signatureCount: (lastCommit.signatures || []).length,
    },
    header: {
      appHash: header.app_hash,
      dataHash: header.data_hash,
    },
    source: 'rpc',
  };
}

async function getBlock(heightParam) {
  const height =
    heightParam === 'latest' ? 'latest' : String(parseInt(heightParam, 10));
  if (height !== 'latest' && (!height || height === 'NaN' || Number(height) < 0)) {
    const err = new Error('invalid_block_height');
    err.status = 400;
    throw err;
  }

  try {
    const block = await fetchBlockFromRest(height);
    return { success: true, block, source: 'rest' };
  } catch (restErr) {
    try {
      const block = await fetchBlockFromRpc(height);
      return { success: true, block, source: 'rpc' };
    } catch (rpcErr) {
      const err = new Error('block_not_found');
      err.status = 404;
      err.details = rpcErr.message || restErr.message;
      throw err;
    }
  }
}

async function getTransaction(hashParam) {
  const hash = String(hashParam || '')
    .replace(/^0x/i, '')
    .toUpperCase();
  if (!hash || hash.length < 8) {
    const err = new Error('invalid_tx_hash');
    err.status = 400;
    throw err;
  }

  try {
    const url = `${CHAIN_REST}/cosmos/tx/v1beta1/txs/${hash}`;
    const response = await axios.get(url, { timeout: 10000 });
    return {
      success: true,
      transaction: normalizeRestTx(response.data),
      source: 'rest',
    };
  } catch (restErr) {
    if (restErr.response?.status === 404) {
      const err = new Error('transaction_not_found');
      err.status = 404;
      throw err;
    }
    try {
      const response = await axios.get(`${RPC}/tx?hash=0x${hash}`, {
        timeout: 10000,
      });
      const result = response.data?.result;
      if (!result) {
        const err = new Error('transaction_not_found');
        err.status = 404;
        throw err;
      }
      const time = formatTimes(result.timestamp);
      return {
        success: true,
        transaction: {
          txHash: hash,
          height: Number(result.height || 0),
          time,
          code: result.tx_result?.code ?? 0,
          success: (result.tx_result?.code ?? 0) === 0,
          gasUsed: result.tx_result?.gas_used,
          gasWanted: result.tx_result?.gas_wanted,
          codespace: result.tx_result?.codespace || '',
          memo: '',
          messageCount: 0,
          rawLog: result.tx_result?.log || '',
        },
        source: 'rpc',
      };
    } catch (rpcErr) {
      const err = new Error('transaction_not_found');
      err.status = 404;
      err.details = rpcErr.message || restErr.message;
      throw err;
    }
  }
}

async function getLatest() {
  const statusRes = await axios.get(`${RPC}/status`, { timeout: 8000 });
  const sync = statusRes.data?.result?.sync_info || {};
  const time = formatTimes(sync.latest_block_time);

  let block = null;
  try {
    const result = await getBlock('latest');
    block = result.block;
  } catch {
    // status-only fallback
  }

  // Return in format expected by frontend BlockData interface
  return {
    height: Number(sync.latest_block_height || 0),
    hash: decodeHash(sync.latest_block_hash) || '',
    time: time.iso || new Date().toISOString(),
    timestamp: time.unix || Math.floor(Date.now() / 1000),
    numTxs: block?.txCount || 0,
    proposer: block?.proposer || '',
    gasUsed: 0,
    gasWanted: 0,
    chainId: sync.chain_id || config.chain.id,
  };
}

/**
 * Fetch the most recent `limit` blocks by walking backward from the latest height.
 * Returns an array of BlockData-shaped objects (same shape as getLatest).
 */
async function getRecentBlocks(limit = 20) {
  limit = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 50);

  // 1. Get latest height
  const statusRes = await axios.get(`${RPC}/status`, { timeout: 8000 });
  const latestHeight = Number(statusRes.data?.result?.sync_info?.latest_block_height || 0);
  if (!latestHeight) throw new Error('unable to determine latest block height');

  // 2. Build array of heights to fetch (latest → latest - limit + 1)
  const heights = [];
  for (let i = 0; i < limit; i++) {
    const h = latestHeight - i;
    if (h <= 0) break;
    heights.push(h);
  }

  // 3. Fetch blocks in parallel (bounded concurrency)
  const results = await Promise.allSettled(
    heights.map(h => fetchBlockFromRest(String(h)).catch(() => fetchBlockFromRpc(String(h))))
  );

  // 4. Collect successful results in order
  const blocks = [];
  for (const r of results) {
    if (r.status === 'fulfilled' && r.value) {
      const b = r.value;
      blocks.push({
        height: b.height,
        hash: b.hash || '',
        time: b.blockTime?.iso || '',
        timestamp: b.blockTime?.unix || 0,
        numTxs: b.txCount || 0,
        proposer: b.proposer || '',
        gasUsed: 0,
        gasWanted: 0,
      });
    }
  }

  return blocks;
}

/**
 * Live IBC state from the chain's REST gateway.
 *
 * The client-state list endpoint is unusable on this node (the REST gateway
 * fails to unmarshal exported.ClientState), so the page reports only what the
 * chain can actually answer: connections and channels. Each list settles
 * independently so a partial chain answer still renders the half it has.
 */
async function getIbcOverview() {
  const [connectionsRes, channelsRes] = await Promise.allSettled([
    axios.get(`${CHAIN_REST}/ibc/core/connection/v1/connections`, { timeout: 10000 }),
    axios.get(`${CHAIN_REST}/ibc/core/channel/v1/channels`, { timeout: 10000 }),
  ]);

  if (connectionsRes.status === 'rejected' && channelsRes.status === 'rejected') {
    const err = new Error('unable to query IBC state from the chain');
    err.status = 503;
    err.details = [connectionsRes.reason?.message, channelsRes.reason?.message].filter(Boolean);
    throw err;
  }

  const rawConnections = connectionsRes.status === 'fulfilled'
    ? (connectionsRes.value.data?.connections || [])
    : [];
  const rawChannels = channelsRes.status === 'fulfilled'
    ? (channelsRes.value.data?.channels || [])
    : [];

  const connections = rawConnections.map((c) => ({
    id: c.id || '',
    clientId: c.client_id || '',
    state: c.state || 'STATE_UNSPECIFIED',
    versions: (c.versions || []).map((v) => v.identifier).filter(Boolean),
    delayPeriod: c.delay_period != null ? String(c.delay_period) : '0',
    counterparty: {
      clientId: c.counterparty?.client_id || '',
      connectionId: c.counterparty?.connection_id || '',
    },
  }));

  const channels = rawChannels.map((ch) => ({
    portId: ch.port_id || '',
    channelId: ch.channel_id || '',
    state: ch.state || 'STATE_UNSPECIFIED',
    ordering: ch.ordering || 'ORDER_NONE_UNSPECIFIED',
    version: ch.version || '',
    connectionHops: ch.connection_hops || [],
    counterparty: {
      portId: ch.counterparty?.port_id || '',
      channelId: ch.counterparty?.channel_id || '',
    },
  }));

  const heights = [connectionsRes, channelsRes]
    .filter((r) => r.status === 'fulfilled')
    .map((r) => Number(r.value.data?.height?.revision_height) || 0);
  const height = heights.length ? Math.max(...heights) : null;

  return {
    chainId: config.chain.id,
    height,
    fetchedAt: new Date().toISOString(),
    connections,
    channels,
    counts: {
      connections: connections.length,
      openConnections: connections.filter((c) => c.state === 'STATE_OPEN').length,
      channels: channels.length,
      openChannels: channels.filter((ch) => ch.state === 'STATE_OPEN').length,
    },
    errors: {
      connections: connectionsRes.status === 'rejected'
        ? (connectionsRes.reason?.message || 'connection query failed')
        : null,
      channels: channelsRes.status === 'rejected'
        ? (channelsRes.reason?.message || 'channel query failed')
        : null,
    },
  };
}

module.exports = {
  getBlock,
  getTransaction,
  getLatest,
  getRecentBlocks,
  getIbcOverview,
  formatTimes,
};
