const axios = require('axios');
const db = require('../db');

const RPC = process.env.RPC_URL || 'http://localhost:26657';

async function indexBlock(height) {
  try {
    // Fetch block data from RPC
    const blockResponse = await axios.get(`${RPC}/block?height=${height}`);
    const blockData = blockResponse.data.result;
    
    if (!blockData) {
      console.log(`No block data for height ${height}`);
      return;
    }

    const block = blockData.block;
    const blockId = blockData.block_id;

    // Insert block into database
    //
    // Update-on-conflict, not ignore-on-conflict: this node's history was
    // rewound once, so heights the indexer already stored can now belong to
    // different blocks. Ignoring the conflict kept ~9,500 rows describing
    // blocks the chain no longer has. The WHERE clause keeps a re-index of
    // unchanged history from rewriting (and logging) every row.
    const stored = await db.query(
      `
      INSERT INTO blocks (
        height,
        hash,
        proposer,
        tx_count,
        timestamp
      )
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (height) DO UPDATE SET
        hash = EXCLUDED.hash,
        proposer = EXCLUDED.proposer,
        tx_count = EXCLUDED.tx_count,
        timestamp = EXCLUDED.timestamp
      WHERE blocks.hash IS DISTINCT FROM EXCLUDED.hash
         OR blocks.tx_count IS DISTINCT FROM EXCLUDED.tx_count
      `,
      [
        height,
        blockId.hash,
        block.header.proposer_address,
        block.data.txs ? block.data.txs.length : 0,
        new Date(block.header.time)
      ]
    );

    if (stored.rowCount > 0) {
      console.log(`✓ Indexed block ${height}`);
    }

    // Returning the hash lets a repair pass tell "already correct" from
    // "restored a row that had drifted".
    return blockId.hash;
  } catch (err) {
    console.error(`✗ Error indexing block ${height}:`, err.message);
    return false;
  }
}

module.exports = indexBlock;
