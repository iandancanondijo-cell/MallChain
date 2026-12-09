require('dotenv').config();
const axios = require('axios');
const indexBlock = require('./indexers/blockIndexer');
const indexTransactions = require('./indexers/txIndexer');
const indexValidators = require('./indexers/validatorIndexer');
const { trackValidatorMetrics } = require('./indexers/validatorMetricsTracker');
const db = require('./db');

const RPC = process.env.RPC_URL || 'http://localhost:26657';
// Emits go through this service's own API, so the default follows the port that
// API actually listens on. Hardcoded 5000 meant every emit failed against the
// EXPLORER_API_PORT this deployment runs (4100), leaving the socket feed dead.
const EXPLORER_EMIT_API_URL =
  process.env.EXPLORER_EMIT_API_URL ||
  `http://localhost:${process.env.EXPLORER_API_PORT || 5000}/internal/emit`;

async function emitExplorerEvent(endpoint, payload) {
  try {
    await axios.post(`${EXPLORER_EMIT_API_URL}/${endpoint}`, payload, {
      timeout: 3000,
    });
    return true;
  } catch (err) {
    console.warn(`Unable to emit explorer event ${endpoint}:`, err.message || err);
    return false;
  }
}

async function getLatestBlockHeight() {
  try {
    const response = await axios.get(`${RPC}/status`);
    return parseInt(response.data.result.sync_info.latest_block_height);
  } catch (err) {
    console.error('Error fetching latest block height:', err.message);
    return null;
  }
}

async function getLastIndexedHeight() {
  try {
    const result = await db.query(
      'SELECT MAX(height) as max_height FROM blocks'
    );
    const maxHeight = result.rows[0].max_height;
    return maxHeight ? parseInt(maxHeight) + 1 : 1;
  } catch (err) {
    console.error('Error fetching last indexed height:', err.message);
    return 1;
  }
}

/**
 * Re-index every height the index says holds transactions, plus any height that
 * has transaction rows.
 *
 * indexTransactions mirrors the block rather than appending, so this pass fills
 * gaps the old "advance regardless" loop left behind and clears rows that point
 * at blocks the node no longer has (the chain's history was rewound once, which
 * left 11 transactions attributed to September blocks that now hold none).
 * Heights already decoded end up skipped by the tx_type guard.
 */
async function backfillTransactions() {
  let heights = [];
  try {
    const result = await db.query(
      `
      SELECT height FROM (
        SELECT height FROM blocks WHERE tx_count > 0
        UNION
        SELECT block_height AS height FROM transactions
      ) candidate
      WHERE NOT EXISTS (
        SELECT 1 FROM transactions t
        WHERE t.block_height = candidate.height AND t.tx_type IS NOT NULL
      )
      ORDER BY height
      `
    );
    heights = result.rows;
  } catch (err) {
    console.error('Error planning transaction backfill:', err.message);
    return;
  }

  if (heights.length === 0) return;

  console.log(`🔧 Backfilling transactions for ${heights.length} block(s)...`);
  for (const row of heights) {
    const height = parseInt(row.height);
    // Re-store the block too: a rewound chain can mean the stored hash,
    // timestamp and tx_count for this height are all wrong.
    await indexBlock(height);
    const ok = await indexTransactions(height);
    if (!ok) {
      console.warn(`⚠️  Backfill incomplete for block ${height}; retried on next indexer start`);
    }
  }
}

async function start() {
  console.log('🚀 Starting Mallchain Indexer...');
  console.log(`📡 RPC URL: ${RPC}`);
  console.log(`📡 Explorer emit endpoint: ${EXPLORER_EMIT_API_URL}`);

  await backfillTransactions();

  let startHeight = await getLastIndexedHeight();
  console.log(`📍 Starting from block ${startHeight}`);

  let consecutiveErrors = 0;
  const maxConsecutiveErrors = 10;

  while (true) {
    try {
      const latestHeight = await getLatestBlockHeight();
      
      if (!latestHeight) {
        console.warn('⚠️  Could not fetch latest block height');
        await new Promise(resolve => setTimeout(resolve, 5000));
        consecutiveErrors++;
        continue;
      }

      if (startHeight > latestHeight) {
        console.log('⏳ Waiting for new blocks...');
        await new Promise(resolve => setTimeout(resolve, 3000));
        continue;
      }

      const blockIndexed = await indexBlock(startHeight);
      const txIndexed = await indexTransactions(startHeight);

      // Only leave a height behind once both passes succeeded. indexBlock alone
      // used to gate this, so a block could be stored while its transactions
      // were dropped permanently.
      if (!blockIndexed || !txIndexed) {
        consecutiveErrors++;
        if (consecutiveErrors >= maxConsecutiveErrors) {
          console.error(`❌ Too many consecutive errors (${maxConsecutiveErrors}). Exiting.`);
          await db.end();
          process.exit(1);
        }
        console.warn(`⚠️  Retrying block ${startHeight} (${consecutiveErrors}/${maxConsecutiveErrors})`);
        await new Promise(resolve => setTimeout(resolve, 5000));
        continue;
      }

      await emitExplorerEvent('new_block', { height: startHeight });
      await emitExplorerEvent('new_transactions', { blockHeight: startHeight });

      if (startHeight % 20 === 0) {
        const validatorsUpdated = await indexValidators();
        if (validatorsUpdated) {
          await trackValidatorMetrics(startHeight);
          await emitExplorerEvent('validator_update', { blockHeight: startHeight });
        }
      }

      startHeight++;
      consecutiveErrors = 0;

    } catch (err) {
      console.error('❌ Indexing error:', err.message);
      consecutiveErrors++;

      if (consecutiveErrors >= maxConsecutiveErrors) {
        console.error(`❌ Too many consecutive errors (${maxConsecutiveErrors}). Exiting.`);
        process.exit(1);
      }

      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }
}

// Graceful shutdown
process.on('SIGINT', async () => {
  console.log('\n📛 Shutting down indexer...');
  await db.end();
  process.exit(0);
});

start().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
