/**
 * Re-index a height range so the index matches what the node actually has.
 *
 * Needed because the indexer used to ignore a height it had already seen. When
 * this node's history was rewound (its blockstore now starts over around
 * 2026-11-17), every stored row below the rewind point kept describing a block
 * that no longer exists, and transactions stayed attached to those heights.
 *
 *   node repair.js <fromHeight> <toHeight>
 *
 * Safe to run while the indexer is live: writes are keyed by height, and the
 * steady-state loop only touches heights above the last indexed one.
 */
require('dotenv').config();
const db = require('./db');
const indexBlock = require('./indexers/blockIndexer');
const indexTransactions = require('./indexers/txIndexer');

const CONCURRENCY = Math.min(Math.max(parseInt(process.env.REPAIR_CONCURRENCY, 10) || 6, 1), 16);

async function storedState(height) {
  const block = await db.query('SELECT upper(hash) AS hash, tx_count FROM blocks WHERE height = $1', [height]);
  const txs = await db.query('SELECT count(*)::int AS count FROM transactions WHERE block_height = $1', [height]);
  return {
    hash: block.rows[0]?.hash || null,
    tx_count: block.rows[0]?.tx_count ?? null,
    tx_rows: txs.rows[0].count,
  };
}

async function repairRange(from, to) {
  let drifted = 0;
  let txChanged = 0;
  const failures = [];

  for (let start = from; start <= to; start += CONCURRENCY) {
    const batch = [];
    for (let h = start; h < start + CONCURRENCY && h <= to; h++) batch.push(h);

    await Promise.all(
      batch.map(async (height) => {
        const before = await storedState(height);

        // indexBlock returns the hash the node reports for this height.
        const stored = await indexBlock(height);
        const txOk = await indexTransactions(height);
        if (!stored || !txOk) {
          failures.push(height);
          return;
        }

        const after = await storedState(height);
        if (before.hash && before.hash !== String(stored).toUpperCase()) drifted++;
        if (before.tx_rows !== after.tx_rows || before.tx_count !== after.tx_count) txChanged++;
      })
    );

    process.stdout.write(`\r  ${Math.min(start + CONCURRENCY - 1, to)}/${to}`);
  }
  process.stdout.write('\n');

  return { drifted, txChanged, failures };
}

async function main() {
  const from = parseInt(process.argv[2], 10);
  const to = parseInt(process.argv[3], 10);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 1 || to < from) {
    console.error('usage: node repair.js <fromHeight> <toHeight>');
    await db.end();
    process.exit(1);
  }

  console.log(`Repairing heights ${from}..${to} (concurrency ${CONCURRENCY})`);
  const { drifted, txChanged, failures } = await repairRange(from, to);

  console.log(`✓ ${drifted} block row(s) restored to the node's current history`);
  console.log(`✓ ${txChanged} height(s) had their transaction rows or tx_count corrected`);
  if (failures.length) {
    console.log(`✗ ${failures.length} height(s) failed: ${failures.slice(0, 20).join(', ')}${failures.length > 20 ? ' …' : ''}`);
  }

  await db.end();
  process.exit(failures.length ? 1 : 0);
}

main().catch(async (err) => {
  console.error('Repair failed:', err.message);
  await db.end();
  process.exit(1);
});
