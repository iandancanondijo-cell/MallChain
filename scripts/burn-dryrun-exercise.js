/* eslint-env node */
/* global require, process, console, fetch */
/**
 * Dry-run MsgBurnMallcoin end to end against the isolated throwaway chain
 * built by scripts/burn-dryrun-genesis.py.
 *
 * This is the transport proof that the Go unit tests cannot give: it drives
 * the real production function (backend/src/services/burnTxBuilder.js, the
 * same one sellBurnService calls after a cash-out), so the hand-written
 * protobuf encoder, the registry, the fee, the REST broadcast route, the
 * CometBFT confirmation poll and the event attributes are all exercised
 * against a live abci app that has the handler.
 *
 * Read the before/after from REST so the numbers come from the chain, not
 * from the client's own bookkeeping.
 *
 *   node scripts/burn-dryrun-exercise.js [mlcns-to-burn]
 */
const fs = require('fs');
const path = require('path');

const BACKEND = path.resolve(__dirname, '..', 'backend');
const IDENTITY = process.env.IDENTITY || '/tmp/burndry-identity.json';
const RPC = process.env.DRY_RPC || 'http://127.0.0.1:28657';
const REST = process.env.DRY_REST || 'http://127.0.0.1:1337';

// Must be set before the backend config module is first required.
process.env.CHAIN_RPC = RPC;
process.env.CHAIN_REST_URL = REST;
process.env.CHAIN_ID = process.env.CHAIN_ID || 'burn-dryrun-1';

const { burnCoinsOnChain } = require(path.join(BACKEND, 'src', 'services', 'burnTxBuilder'));

const DECIMALS = 6;

async function get(url) {
  const res = await fetch(url);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (_e) {
    throw new Error(`${url} returned ${res.status}: ${text.slice(0, 200)}`);
  }
}

async function state(address) {
  const wallet = await get(`${REST}/tmp/marketplace/mlcoin/v1/wallet_balance/${address}`);
  const emission = await get(`${REST}/tmp/marketplace/mlcoin/v1/emission_state`);
  const bank = await get(`${REST}/cosmos/bank/v1beta1/balances/${address}`);
  const w = wallet.wallet_balance || {};
  const e = emission.emission_state || {};
  return {
    balance: BigInt(w.balance || '0'),
    circulating: BigInt(e.circulating || '0'),
    burnedTotal: BigInt(e.burned_total || '0'),
    stake: BigInt(((bank.balances || []).find((c) => c.denom === 'stake') || {}).amount || '0'),
  };
}

const fmt = (base) => `${Number(base) / 10 ** DECIMALS}`;

(async () => {
  const identity = JSON.parse(fs.readFileSync(IDENTITY, 'utf8'));
  const address = identity.account.address;
  const mnemonic = identity.account.mnemonic;
  const burnMlcns = Number(process.argv[2] || 300000);

  const before = await state(address);
  console.log('--- before (read from the dry-run chain over REST) ---');
  console.log(`wallet balance   ${fmt(before.balance)} MLCNS`);
  console.log(`circulating      ${fmt(before.circulating)} MLCNS`);
  console.log(`burned_total     ${fmt(before.burnedTotal)} MLCNS`);
  console.log(`gas (stake)      ${fmt(before.stake)}`);

  const result = await burnCoinsOnChain({
    mnemonic,
    burnAmountMlcns: burnMlcns,
    memo: 'MsgBurnMallcoin dry-run',
  });

  console.log('--- burn result from the production code path ---');
  console.log(`txHash           ${result.txHash}`);
  console.log(`height           ${result.height}`);
  console.log(`gas used/wanted  ${result.gasUsed}/${result.gasWanted}`);
  console.log(`base units       ${result.amountBaseUnits}`);
  console.log(`burned_total     ${result.burnedTotal === null ? 'NOT REPORTED BY CHAIN' : result.burnedTotal}`);

  const after = await state(address);
  console.log('--- after ---');
  console.log(`wallet balance   ${fmt(after.balance)} MLCNS  (delta ${fmt(before.balance - after.balance)})`);
  console.log(`circulating      ${fmt(after.circulating)} MLCNS  (delta ${fmt(before.circulating - after.circulating)})`);
  console.log(`burned_total     ${fmt(after.burnedTotal)} MLCNS  (delta ${fmt(after.burnedTotal - before.burnedTotal)})`);
  console.log(`gas (stake)      ${fmt(after.stake)}  (fee ${fmt(before.stake - after.stake)})`);

  const expected = BigInt(Math.round(burnMlcns * 10 ** DECIMALS));
  const checks = [
    ['wallet debited by the burn', before.balance - after.balance === expected],
    ['circulating debited by the burn', before.circulating - after.circulating === expected],
    ['burned_total credited by the burn', after.burnedTotal - before.burnedTotal === expected],
    ['burned_total returned by the tx equals the chain state',
      result.burnedTotal !== null && BigInt(result.burnedTotal) === after.burnedTotal],
    ['gas paid in stake', after.stake < before.stake],
  ];

  // The handler also records the burn in the module's own transaction list,
  // which is what the wallet's on-chain history reads.
  const txs = await get(`${REST}/tmp/marketplace/mlcoin/v1/transactions`);
  const list = txs.transactions || [];
  const burnTx = list.filter((t) => t.tx_type === 'burn').slice(-1)[0];
  checks.push(['module transaction list contains a burn record', Boolean(burnTx)]);
  console.log(`burn tx record   ${burnTx ? `${burnTx.tx_id} ${fmt(BigInt(burnTx.amount || '0'))} MLCNS "${burnTx.memo || ''}"` : 'none'}`);

  let ok = true;
  console.log('--- assertions ---');
  for (const [name, passed] of checks) {
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}`);
    if (!passed) ok = false;
  }

  if (!ok) {
    console.error('\nDRY RUN DID NOT MATCH EXPECTATIONS');
    process.exit(1);
  }
  console.log('\nMsgBurnMallcoin behaves as designed on a live abci app.');
})().catch((err) => {
  console.error('dry run failed:', err.message || err);
  process.exit(1);
});
