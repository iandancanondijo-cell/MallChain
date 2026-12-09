const axios = require('axios');
const crypto = require('crypto');
const db = require('../db');

const RPC = (process.env.RPC_URL || 'http://localhost:26657').replace(/\/$/, '');
// The LCD (1317) is what decodes a tx hash into its messages. RPC only ever
// hands back the raw bytes, so without it sender/receiver/amount are unknowable.
const LCD = (process.env.CHAIN_REST_URL || 'http://localhost:1317').replace(/\/$/, '');

function computeTxHash(base64Tx) {
  if (!base64Tx) return null;
  try {
    // Lowercase, because that is what the existing rows use: ON CONFLICT has to
    // match them for a re-index to heal a row instead of duplicating it.
    return crypto
      .createHash('sha256')
      .update(Buffer.from(base64Tx, 'base64'))
      .digest('hex');
  } catch (err) {
    console.warn('Unable to compute tx hash:', err.message);
    return null;
  }
}

const VERSION_SEGMENT = /^v\d+(?:(?:alpha|beta|rc)\d*)?$/;

/**
 * `/marketplace.mlcoin.v1.MsgTransferMallcoin` -> `mlcoin.transfer_mallcoin`
 * `/cosmos.bank.v1beta1.MsgSend` -> `bank.send`
 *
 * Cosmos type URLs are `/<org>.<module>.<version>.Msg<Name>`; the module is the
 * segment an explorer reader recognises, so the version is dropped rather than
 * taken positionally (it sits second-to-last and would yield `v1`).
 */
function shortTxType(typeUrl) {
  const parts = String(typeUrl || '').replace(/^\//, '').split('.').filter(Boolean);
  const name = parts.pop() || '';
  while (parts.length > 1 && VERSION_SEGMENT.test(parts[parts.length - 1])) parts.pop();
  const mod = parts[parts.length - 1] || 'tx';
  if (!name) return mod;
  const action = name
    .replace(/^Msg/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
  return `${mod}.${action}`;
}

// Message field names used across the chain's own modules plus the SDK's.
// Ordered by how specific they are, because one message can carry several
// addresses (an escrow has both a buyer and a seller).
const SENDER_KEYS = ['creator', 'sender', 'from_address', 'from', 'authority', 'owner', 'delegator'];
const RECEIVER_KEYS = ['to', 'to_address', 'recipient', 'receiver', 'refund_receiver'];
const COIN_KEYS = ['amount', 'coins', 'deposit', 'funds'];
const SCALAR_KEYS = ['amount', 'staked_amount', 'mlcn_amount', 'token_amount', 'points'];

function pick(msg, keys) {
  for (const key of keys) {
    const value = msg[key];
    if (typeof value === 'string' && value.trim()) return value;
    if (typeof value === 'number') return String(value);
  }
  return null;
}

/** sdk.Coin arrays and the modules' bare uint64 amounts both land here. */
function readAmount(msg) {
  for (const key of COIN_KEYS) {
    const value = msg[key];
    if (Array.isArray(value) && value.length) {
      const coin = value.find((c) => c && c.amount != null);
      if (coin) return { amount: Number(coin.amount), denom: coin.denom || null };
    }
  }
  for (const key of SCALAR_KEYS) {
    if (msg[key] != null && msg[key] !== '') {
      const n = Number(msg[key]);
      if (Number.isFinite(n)) return { amount: n, denom: 'MALL' };
    }
  }
  return { amount: null, denom: null };
}

function feeCoins(fee) {
  const coins = fee?.amount;
  if (!Array.isArray(coins) || !coins.length) return { fee: null, fee_denom: null };
  const total = coins.reduce((sum, c) => sum + (Number(c.amount) || 0), 0);
  return { fee: Number.isFinite(total) ? total : null, fee_denom: coins[0]?.denom || null };
}

async function fetchFromLcd(txHash) {
  const { data } = await axios.get(`${LCD}/cosmos/tx/v1beta1/txs/${txHash}`, { timeout: 8000 });
  const body = data?.tx?.body;
  const messages = body?.messages || [];
  const primary = messages[0] || {};
  const typeUrl = primary['@type'] || '';
  const { amount, denom } = readAmount(primary);
  const { fee, fee_denom } = feeCoins(data?.tx?.auth_info?.fee);
  const result = data?.tx_response || {};

  return {
    decode_source: 'rest',
    tx_type: typeUrl ? shortTxType(typeUrl) : 'unknown',
    type_url: typeUrl || null,
    sender: pick(primary, SENDER_KEYS) || null,
    receiver: pick(primary, RECEIVER_KEYS) || null,
    amount,
    denom: denom || fee_denom || null,
    fee,
    fee_denom,
    memo: body?.memo || '',
    messages,
    message_count: messages.length,
    gas_used: Number(result.gas_used) || Number(data?.gas_used) || null,
    gas_wanted: Number(result.gas_wanted) || Number(data?.gas_wanted) || null,
    code: result.code ?? null,
    raw_log: result.raw_log || '',
  };
}

/**
 * Recover the type URLs a transaction carries straight out of its signed bytes.
 *
 * A failed message emits no `message` event, so the node never reports what the
 * tx tried to do; but protobuf stores an Any's type_url as a plain ASCII string,
 * so it can be read off the raw bytes without a schema.
 */
function typeUrlsFromRaw(base64Tx) {
  try {
    const text = Buffer.from(base64Tx, 'base64').toString('latin1');
    return text.match(/\/[a-z][a-z0-9]*(?:\.[a-z0-9]+)*\.Msg[A-Za-z0-9]*/g) || [];
  } catch {
    return [];
  }
}

/**
 * Fallback for txs the running binary can no longer decode — a message type
 * removed by an upgrade makes the LCD answer 500 while the block still holds
 * the tx. The event attributes carry the signer and the fee, and the type URL
 * comes from the tx bytes, so the row is recorded and marked as partially
 * decoded instead of dropped.
 *
 * The SDK funds the fee with an ordinary bank transfer to the fee collector,
 * which is indistinguishable from a user transfer by shape alone. It is matched
 * on (fee_payer, amount) so the fee is never stored as the transaction's own
 * recipient — otherwise every event-decoded row would look like a payment to a
 * module account.
 */
async function fetchFromRpcEvents(txHash, rawTypeUrls = []) {
  const { data } = await axios.get(`${RPC}/tx?hash=0x${txHash}`, { timeout: 8000 });
  const result = data?.result;
  if (!result) throw new Error('transaction_not_found');
  const events = result.tx_result?.events || [];

  let typeUrl = null;
  let sender = null;
  let messageCount = null;
  let fee = null;
  let feeDenom = null;
  let feePayer = null;

  for (const event of events) {
    const attrs = {};
    for (const attr of event.attributes || []) attrs[attr.key] = attr.value;
    if (event.type === 'message') {
      if (attrs.action && !typeUrl) typeUrl = attrs.action;
      if (attrs.sender && !sender) sender = attrs.sender;
    }
    if (event.type === 'tx_audit' && attrs.num_msgs) messageCount = Number(attrs.num_msgs);
    if (event.type === 'tx') {
      if (attrs.fee && fee === null) {
        const match = /^(\d+)([a-zA-Z0-9/:._-]+)$/.exec(attrs.fee);
        if (match) {
          fee = Number(match[1]);
          feeDenom = match[2];
        }
      }
      if (attrs.fee_payer && !feePayer) feePayer = attrs.fee_payer;
    }
  }

  let receiver = null;
  let amount = null;
  let denom = null;

  for (const event of events) {
    if (event.type !== 'transfer') continue;
    const attrs = {};
    for (const attr of event.attributes || []) attrs[attr.key] = attr.value;
    const isFee =
      fee !== null && attrs.sender === feePayer && /^\d+/.test(attrs.amount || '') &&
      Number(/^\d+/.exec(attrs.amount)[0]) === fee;
    if (isFee) continue;
    const match = /^(\d+)([a-zA-Z0-9/:._-]+)$/.exec(attrs.amount || '');
    if (match && amount === null) {
      amount = Number(match[1]);
      denom = match[2];
      receiver = attrs.recipient || null;
    }
  }

  if (!typeUrl && rawTypeUrls.length) typeUrl = rawTypeUrls[0];

  return {
    decode_source: 'rpc_events',
    tx_type: typeUrl ? shortTxType(typeUrl) : 'unresolved',
    type_url: typeUrl,
    sender,
    receiver,
    amount,
    denom,
    fee,
    fee_denom: feeDenom,
    memo: '',
    messages: [],
    message_count: messageCount,
    gas_used: Number(result.tx_result?.gas_used) || null,
    gas_wanted: Number(result.tx_result?.gas_wanted) || null,
    code: result.tx_result?.code ?? null,
    raw_log: result.tx_result?.log || '',
  };
}

async function decodeTx(txHash, rawTx) {
  try {
    return await fetchFromLcd(txHash);
  } catch (err) {
    try {
      return await fetchFromRpcEvents(txHash, typeUrlsFromRaw(rawTx));
    } catch (fallbackErr) {
      console.error(`✗ Could not decode tx ${txHash.slice(0, 16)}:`, err.message, '/', fallbackErr.message);
      return null;
    }
  }
}

const UPSERT = `
  INSERT INTO transactions (
    hash,
    block_height,
    tx_index,
    sender,
    receiver,
    amount,
    denom,
    fee,
    fee_denom,
    status,
    tx_type,
    type_url,
    memo,
    messages,
    message_count,
    gas_used,
    gas_wanted,
    decode_source,
    raw_log,
    timestamp
  )
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
  ON CONFLICT (hash) DO UPDATE SET
    block_height = EXCLUDED.block_height,
    tx_index = EXCLUDED.tx_index,
    sender = EXCLUDED.sender,
    receiver = EXCLUDED.receiver,
    amount = EXCLUDED.amount,
    denom = EXCLUDED.denom,
    fee = EXCLUDED.fee,
    fee_denom = EXCLUDED.fee_denom,
    status = EXCLUDED.status,
    tx_type = EXCLUDED.tx_type,
    type_url = EXCLUDED.type_url,
    memo = EXCLUDED.memo,
    messages = EXCLUDED.messages,
    message_count = EXCLUDED.message_count,
    gas_used = EXCLUDED.gas_used,
    gas_wanted = EXCLUDED.gas_wanted,
    decode_source = EXCLUDED.decode_source,
    raw_log = EXCLUDED.raw_log,
    timestamp = EXCLUDED.timestamp
`;

/**
 * Mirror one block's transactions into the index.
 *
 * Returns true only when every transaction in the block is recorded, so the
 * indexer can retry the height instead of walking past a gap.
 */
async function indexTransactions(height) {
  let txs;
  let blockTime;
  try {
    const blockResponse = await axios.get(`${RPC}/block?height=${height}`, { timeout: 8000 });
    const block = blockResponse.data?.result?.block;
    if (!block) throw new Error('block_not_found');
    txs = block.data?.txs || [];
    blockTime = new Date(block.header.time);
  } catch (err) {
    console.error(`✗ Error fetching block ${height} for transactions:`, err.message);
    return false;
  }

  if (txs.length === 0) {
    // A block that no longer carries transactions (the node was rolled back to
    // an earlier history) must not keep its old rows.
    try {
      const removed = await db.query('DELETE FROM transactions WHERE block_height = $1', [height]);
      if (removed.rowCount) {
        console.log(`↺ Removed ${removed.rowCount} transaction row(s) no longer present in block ${height}`);
      }
    } catch (err) {
      console.error(`✗ Error clearing transactions for block ${height}:`, err.message);
      return false;
    }
    return true;
  }

  const hashes = [];
  let failed = 0;

  for (let index = 0; index < txs.length; index++) {
    const txHash = computeTxHash(txs[index]);
    if (!txHash) {
      failed++;
      continue;
    }
    hashes.push(txHash);

    const decoded = await decodeTx(txHash, txs[index]);
    if (!decoded) {
      failed++;
      continue;
    }

    try {
      await db.query(UPSERT, [
        txHash,
        height,
        index,
        decoded.sender,
        decoded.receiver,
        decoded.amount,
        decoded.denom,
        decoded.fee,
        decoded.fee_denom,
        decoded.code === 0 ? 'success' : 'failed',
        decoded.tx_type,
        decoded.type_url,
        decoded.memo,
        JSON.stringify(decoded.messages),
        decoded.message_count,
        decoded.gas_used,
        decoded.gas_wanted,
        decoded.decode_source,
        decoded.raw_log,
        blockTime,
      ]);
    } catch (err) {
      console.error(`✗ Error indexing transaction ${index} at height ${height}:`, err.message);
      failed++;
    }
  }

  // Drop rows this block no longer contains, so a rolled-back node cannot leave
  // transactions attributed to a height that no longer holds them.
  if (hashes.length) {
    try {
      await db.query(
        'DELETE FROM transactions WHERE block_height = $1 AND NOT (hash = ANY($2))',
        [height, hashes]
      );
    } catch (err) {
      console.error(`✗ Error pruning transactions for block ${height}:`, err.message);
    }
  }

  if (failed) {
    console.error(`✗ Block ${height}: ${failed} of ${txs.length} transaction(s) not recorded`);
    return false;
  }

  console.log(`✓ Indexed ${txs.length} transaction(s) from block ${height}`);
  return true;
}

module.exports = indexTransactions;
