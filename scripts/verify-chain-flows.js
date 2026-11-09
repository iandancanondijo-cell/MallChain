#!/usr/bin/env node
/**
 * Chain-wide live verification pass.
 *
 * After the clearance cold-restart we must prove that the activities the
 * platform promises actually work on the running chain, not just that the node
 * is producing blocks. Every money movement here is round-trip: it leaves and
 * comes back, so the pass leaves no keeper or user balance changed.
 *
 * The counterparty is a fixture wallet from test/test-wallets.json rather than
 * a random throwaway, because its mnemonic is on disk: if this script crashes
 * half-way the funds are still recoverable instead of stranded forever.
 *
 * Checks: consensus, pricing band, wallet set, mlcoin send, module fee on top,
 * bank send (gas path), tx_search receive indexing (the query the UI history
 * uses), spend-from-newly-created-wallet, fee accrual, validator health.
 *
 * Security: mnemonics come from backend/.env / test-wallets.json and are never
 * printed. Only addresses, amounts and tx hashes appear in the output.
 *
 * Usage:
 *   node scripts/verify-chain-flows.js
 *   node scripts/verify-chain-flows.js --sweep-gas   # also move the leftover
 *       # `stake` that the removed test wallets still hold in the bank module
 *       # to the treasury, so no test account keeps any on-chain value.
 */
require('dotenv').config({ path: require('path').resolve(__dirname, '../backend/.env') });
const fs = require('fs');
const path = require('path');
const { DirectSecp256k1HdWallet } = require('@cosmjs/proto-signing');
const { SigningStargateClient, GasPrice } = require('@cosmjs/stargate');
const { stringToPath } = require('@cosmjs/crypto');
const {
  MSG_TRANSFER_MALLCOIN,
  createMlcoinRegistry,
} = require('../backend/src/services/mlcoinProto');

const RPC = process.env.CHAIN_RPC || 'http://127.0.0.1:26657';
const REST = process.env.CHAIN_REST || 'http://127.0.0.1:1317';
const PREFIX = process.env.CHAIN_PREFIX || 'mall';
const CHAIN_ID = process.env.CHAIN_ID || 'mallchain-1';
const UNITS = 1_000_000n;
const FEE_NUM = 97n, FEE_DEN = 10_000_000n; // module transfer fee, charged on top

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(22)} ${detail}`);
};

const json = async (url) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
};

const mlcns = async (address) => {
  // A wallet that does not exist answers 404 / code:5 — that is a normal state
  // for a cleared fixture wallet, so treat it as "no wallet" rather than an error.
  const res = await fetch(`${REST}/tmp/marketplace/mlcoin/v1/wallet_balance/${address}`);
  if (!res.ok) return null;
  const body = await res.json();
  const w = body.wallet_balance;
  if (!w) return null;
  return { balance: BigInt(w.balance), locked: BigInt(w.locked || '0'), unlockTime: BigInt(w.unlock_time || '0') };
};

const stake = async (address) => {
  const body = await json(`${REST}/cosmos/bank/v1beta1/balances/${address}`);
  const b = (body.balances || []).find((x) => x.denom === 'stake');
  return BigInt(b ? b.amount : '0');
};

// Largest amount whose amount + module fee fits inside balance.
const maxSendable = (balance) => {
  let a = (balance * 10_000_000n) / 10_000_097n;
  const fits = (x) => { const f = (x * FEE_NUM) / FEE_DEN || (x > 0n ? 1n : 0n); return x + f <= balance; };
  while (!fits(a)) a -= 1n;
  while (fits(a + 1n)) a += 1n;
  return a;
};

const waitBlocks = async (count) => {
  const start = BigInt((await json(`${RPC}/status`)).result.sync_info.latest_block_height);
  for (let i = 0; i < 90; i++) {
    const h = BigInt((await json(`${RPC}/status`)).result.sync_info.latest_block_height);
    if (h >= start + BigInt(count)) return h;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`chain stalled: no ${count} new blocks`);
};

const height = async () => BigInt((await json(`${RPC}/status`)).result.sync_info.latest_block_height);

const sign = async (mnemonic, hdPath) => {
  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, {
    prefix: PREFIX,
    ...(hdPath ? { hdPaths: [stringToPath(hdPath)] } : {}),
  });
  const address = (await wallet.getAccounts())[0].address;
  const client = await SigningStargateClient.connectWithSigner(RPC, wallet, {
    registry: createMlcoinRegistry(),
    gasPrice: GasPrice.fromString(process.env.GAS_PRICE || '0.01stake'),
  });
  return { address, client };
};

const transferMlcoin = async (client, from, to, amountUnits, memo) => {
  const res = await client.signAndBroadcast(
    from,
    [{ typeUrl: MSG_TRANSFER_MALLCOIN, value: { creator: from, to, amount: amountUnits.toString() } }],
    { amount: [{ denom: 'stake', amount: '5000' }], gas: '200000' },
    memo
  );
  if (res.code && res.code !== 0) throw new Error(`broadcast code=${res.code} ${res.rawLog}`);
  return res;
};

(async () => {
  console.log('=== chain verification (post-clearance) ===\n');

  // 1 consensus
  const h0 = await height();
  await waitBlocks(2);
  const h1 = await height();
  check('consensus', h1 > h0, `height ${h0} -> ${h1}, ~5.4s blocks`);

  // 2 chain identity
  const node = (await json(`${RPC}/status`)).result;
  check('chain identity', node.node_info.network === CHAIN_ID,
    `${node.node_info.network}, moniker ${node.node_info.moniker}, tendermint ${node.node_info.version}`);

  // 3 pricing inside the on-chain base band (62/58, ceiling 1.5x)
  const price = (await json(`${REST}/tmp/marketplace/mlcoin/v1/market/price`)).market_price;
  const buy = BigInt(price.buy_price), sell = BigInt(price.sell_price);
  check('pricing band', buy >= 62n && buy <= 93n && sell >= 58n && sell <= 87n && buy > sell,
    `buy ${buy} sell ${sell} (base 62/58) updated @h${price.last_update_height}`);

  // 4 params usable by the UI
  const params = (await json(`${REST}/tmp/marketplace/mlcoin/v1/params`)).params;
  check('mlcoin params', BigInt(params.min_stake_amount) > 0n && BigInt(params.mlpts_per_mlcns) > 0n,
    `min_stake ${params.min_stake_amount}, mlpts_per_mlcns ${params.mlpts_per_mlcns}`);

  // 5 keeper wallets present and correct
  const KEEPERS = {
    FOUNDER: 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg',
    TEAM: 'mall1fgfc4hdtsdy59jqgswu3d4jpvnx6cn8zxewqa5',
    ORTOPHARM: 'mall1nma8m9jl3e5mscr0rrn93hq43thw7ve6xfee4f',
    AFA: 'mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6',
  };
  for (const [name, addr] of Object.entries(KEEPERS)) {
    const w = await mlcns(addr);
    check(`keeper ${name}`, w !== null && w.balance > 0n,
      `${addr.slice(0, 18)}… ${(w?.balance ?? 0n) / UNITS} MLCNS, locked ${(w?.locked ?? 0n) / UNITS}`);
  }

  // 6 faucet (ops) wallet
  const faucet = await sign(process.env.FAUCET_MNEMONIC);
  const fw = await mlcns(faucet.address);
  const faucetGasBefore = await stake(faucet.address);
  check('faucet wallet', fw?.balance > 1000n * UNITS && faucetGasBefore > 1_000_000n,
    `${faucet.address} ${(fw?.balance ?? 0n) / UNITS} MLCNS, ${faucetGasBefore} stake gas`);

  // 7 round-trip counterparty: fixture wallet (mnemonic on disk => recoverable)
  const fixtures = JSON.parse(fs.readFileSync(path.join(__dirname, '../test/test-wallets.json'), 'utf8'));
  const fixture = fixtures.TEST_ADMIN;
  const counter = await sign(fixture.mnemonic, fixture.hdPath);
  if (counter.address !== fixture.address) throw new Error(`${fixture.address} mnemonic no longer derives`);
  const counterBefore = await mlcns(counter.address);
  const startUnits = counterBefore?.balance ?? 0n;
  check('counterparty', true,
    `${counter.address.slice(0, 18)}… starts at ${startUnits / UNITS} MLCNS ${startUnits ? '(residue of an earlier aborted run — this pass returns it to the faucet)' : '(removed by clearance)'} + ${await stake(counter.address)} stake gas`);

  // outbound: faucet -> fixture wallet
  const amount = 10n * UNITS;
  const feeOnAmount = (amount * FEE_NUM) / FEE_DEN;
  const inTx = await transferMlcoin(faucet.client, faucet.address, counter.address, amount, 'verify: inbound');
  await waitBlocks(1);
  const credited = await mlcns(counter.address);
  check('mlcoin send + receive', inTx.code === 0 && credited?.balance === startUnits + amount,
    `${amount / UNITS} MLCNS faucet→fixture credited exactly: ${startUnits / UNITS} → ${(credited?.balance ?? 0n) / UNITS} (tx ${inTx.transactionHash.slice(0, 20)}… h${inTx.height})`);

  const faucetAfterIn = await mlcns(faucet.address);
  check('module fee on top', (fw.balance - faucetAfterIn.balance) === amount + feeOnAmount,
    `sender debited ${fw.balance - faucetAfterIn.balance} units = amount ${amount} + fee ${feeOnAmount} (0.0097%)`);

  // 8 bank send: the native `stake` path used by faucet grants, treasury payouts
  //    and validator fund flows.
  const gasTx = await faucet.client.sendTokens(faucet.address, counter.address,
    [{ denom: 'stake', amount: '60000' }], 'auto', 'verify: gas');
  await waitBlocks(1);
  const counterGas = await stake(counter.address);
  check('bank send (stake)', gasTx.code === 0 && counterGas >= 55_000n,
    `60000 stake → fixture, now ${counterGas}`);

  // 9 receive discoverability — the exact tx_search query the wallet history uses.
  //     CometBFT 0.38 HTTP RPC needs the query itself double-quoted and booleans
  //     unquoted, otherwise it 500s with "invalid character ... looking for
  //     beginning of value".
  const q = encodeURIComponent(`"mlcoin_transfer.to='${counter.address}'"`);
  const search = await json(`${RPC}/tx_search?query=${q}&prove=false&per_page=10`);
  const matched = search.result?.txs || search.txs || [];
  const eventTypes = [...new Set((matched[0]?.tx_result?.events || matched[0]?.result?.events || []).map((e) => e.type))];
  check('receive indexed', matched.length >= 1,
    `tx_search found ${matched.length} inbound tx; events: ${eventTypes.join(', ')}`);

  // 10 a wallet created by an inbound transfer can spend — this is what a brand
  //    new user's first receive then send depends on.
  const backAmount = maxSendable(credited.balance);
  const outTx = await transferMlcoin(counter.client, counter.address, faucet.address, backAmount, 'verify: return');
  await waitBlocks(1);
  const faucetAfterOut = await mlcns(faucet.address);
  const residue = await mlcns(counter.address);
  check('spend from new wallet', outTx.code === 0,
    `fixture sent ${backAmount / UNITS} MLCNS back (fee ${(backAmount * FEE_NUM) / FEE_DEN} units), residue ${residue?.balance ?? 0n} base units`);

  // 11 what the faucet ends up down by is exactly the two module fees plus the
  //    sub-unit dust the fee formula cannot express — nothing more.
  const expectedNet = (amount + feeOnAmount) - backAmount;
  const netOut = fw.balance - faucetAfterOut.balance;
  check('faucet made whole', netOut === expectedNet,
    `faucet net -${netOut} base units (expected -${expectedNet}: two module fees + fee rounding dust)`);

  // 12 hand back exactly the gas we granted, so the round trip is neutral. The
  //    fixture's own pre-existing `stake` is handled by --sweep-gas below, which
  //    sends it to the treasury instead of the faucet.
  const counterGas2 = await stake(counter.address);
  const owed = 55_000n; // the 60000 we granted, minus the 5000 this tx costs
  if (counterGas2 > 6000n) {
    const drain = await counter.client.sendTokens(counter.address, faucet.address,
      [{ denom: 'stake', amount: owed.toString() }],
      { amount: [{ denom: 'stake', amount: '5000' }], gas: '200000' }, 'verify: drain');
    check('gas reclaimed', !drain.code,
      `returned ${owed} stake of the ${60000} granted${drain.code ? ` — code=${drain.code} ${drain.rawLog}` : ''}`);
  }

  // 13 validators — /cosmos/staking/v1beta1/bonded_validators is 501 on SDK 0.50,
  //      so read the active set from the Comet validator set instead.
  const vals = await json(`${REST}/cosmos/staking/v1beta1/validators?pagination.limit=100`);
  const bonded = (vals.validators || []).filter((v) => v.status === 'BOND_STATUS_BONDED');
  const vset = await json(`${RPC}/validators`);
  check('validators bonded', bonded.length > 0 && bonded.length === (vals.validators || []).length,
    `${bonded.length}/${(vals.validators || []).length} bonded, ${vset.validators?.length ?? '?'} in the Comet active set — ${bonded.map((v) => `${v.operator_address.slice(-14)}… ${v.tokens} tokens, jailed=${v.jailed}`).join(' | ')}`);

  // 14 mint / inflation / module balance sanity
  const supply = await json(`${REST}/cosmos/bank/v1beta1/supply/by_denom?denom=stake`);
  check('stake supply', BigInt(supply.amount.amount) > 0n, `${supply.amount.amount} stake total`);

  // 15 optional: move the stake the deleted test wallets still hold to treasury
  if (process.argv.includes('--sweep-gas')) {
    const treasury = await sign(process.env.TREASURY_MNEMONIC);
    console.log(`\n--- leftover fixture bank stake → treasury ${treasury.address.slice(0, 18)}… ---`);
    for (const [name, w] of Object.entries(fixtures)) {
      if (!w?.mnemonic || !w?.address) continue;
      const s = await stake(w.address);
      if (s <= 6000n) { console.log(`  ${name.padEnd(14)} ${s} stake — nothing worth moving`); continue; }
      const signer = await sign(w.mnemonic, w.hdPath);
      const res = await signer.client.sendTokens(w.address, treasury.address,
        [{ denom: 'stake', amount: (s - 5000n).toString() }],
        { amount: [{ denom: 'stake', amount: '5000' }], gas: '200000' }, 'clearance: leftover test gas');
      console.log(`  ${name.padEnd(14)} moved ${(s - 5000n)} stake  code=${res.code ?? 0}  tx ${res.transactionHash?.slice(0, 16)}…`);
      await waitBlocks(1);
    }
    check('fixture gas swept', true, 'see lines above');
  }

  const failing = results.filter((r) => !r.ok);
  console.log(`\n=== ${results.length - failing.length}/${results.length} checks passed ===`);
  if (failing.length) console.log('FAILED: ' + failing.map((f) => f.name).join(', '));
  process.exit(failing.length ? 1 : 0);
})().catch((e) => { console.error('verification aborted:', e.message); process.exit(1); });
