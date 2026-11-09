#!/usr/bin/env node
/**
 * Build the post-clearance genesis.
 *
 * Input: the live state exported by `marketplaced export` (so real users'
 * balances, module accounts, validator stake and delegation state all carry
 * forward exactly as they are now) minus the mlcoin wallets of the
 * machine-generated test fixtures.
 *
 * Nothing else is touched: faucet, treasury/ops and every address we cannot
 * positively prove is a fixture keeps its balance. Removing funds we cannot
 * attribute to a test run would be a worse error than leaving them.
 *
 * Usage:
 *   node scripts/build-clearance-genesis.js --in /tmp/live_genesis_export.json --out /tmp/clearance_genesis.json
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', 'backend', '.env') });
const fs = require('fs');
const mongoose = require("mongoose");
const { decryptField } = require(require('path').resolve(__dirname,'..','backend','src','utils','fieldEncryption'));

const REPO = require('path').resolve(__dirname, '..');
const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.split('=')[1].slice(2) : d; };
const IN = arg('in', '/tmp/live_genesis_export.json');
const OUT = arg('out', '/tmp/clearance_genesis.json');

// The four wallets that always survive.
const KEEPERS = new Map([
  ['mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg', 'FOUNDER'],
  ['mall1fgfc4hdtsdy59jqgswu3d4jpvnx6cn8zxewqa5', 'TEAM'],
  ['mall1nma8m9jl3e5mscr0rrn93hq43thw7ve6xfee4f', 'ORTOPHARM'],
  ['mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6', 'AFA'],
]);

// Fixture naming, same rules as clearance-inventory.js.
const TEST_RE = [
  /@mallchain\.io$/i, /@example\.com$/i, /@test\.local$/i,
  /^e2e\d+\./i, /^kyc/i, /^trace\d/i, /^mines-\d/i, /^reftest_/i,
  /^brverify/i, /^pinfix-test@/i, /^qoder\.walker\./i, /^cipher\.e2e\./i,
  /^mpart\.probe\./i, /^kyccam/i, /^kycfinal/i,
];

const dec = (v) => { try { return decryptField(v); } catch { return null; } };

(async () => {
  const genesis = JSON.parse(fs.readFileSync(IN, 'utf8'));
  const wallets = genesis.app_state.mlcoin.wallet_balance_map;
  const before = wallets.reduce((s, w) => s + BigInt(w.balance || '0'), 0n);

  await mongoose.connect(process.env.MONGO_URI);
  const users = await mongoose.connection.db.collection('users').find({}).toArray();

  const drop = new Map();   // address -> reason
  const keep = new Map();   // address -> label

  for (const u of users) {
    const email = dec(u.email) || u.email || '(none)';
    const addr = u.walletAddress ? dec(u.walletAddress) : null;
    if (!addr) continue;
    if (KEEPERS.has(addr)) { keep.set(addr, `keeper ${KEEPERS.get(addr)}`); continue; }
    if (TEST_RE.some((re) => re.test(email))) drop.set(addr, `fixture account ${email}`);
    else keep.set(addr, `real account ${email}`);
  }

  // Fixture wallets from the dev key file: created by our own test runs.
  const testWallets = JSON.parse(fs.readFileSync(require("path").join(REPO, "test", "test-wallets.json"), 'utf8'));
  for (const [name, w] of Object.entries(testWallets)) {
    if (w && w.address && !keep.has(w.address)) drop.set(w.address, `fixture key wallet ${name}`);
  }

  const removed = [];
  const kept = wallets.filter((w) => {
    const why = drop.get(w.address);
    if (why) { removed.push({ address: w.address, units: w.balance || '0', why }); return false; }
    return true;
  }).map((w) => {
    // InitGenesis inserts by elem.Index. The exporter leaves Index blank for
    // wallets that never carried it, and a blank Index collapses every wallet
    // onto one store key — 43 of 51 wallets vanished on the first restart
    // attempt because of this. The collection key IS the bech32 address, so
    // normalise it here. (x/mlcoin ExportGenesis now also fills it in.)
    const index = w.index || w.address;
    if (!index) throw new Error(`wallet entry with neither index nor address: ${JSON.stringify(w)}`);
    return { ...w, index, address: w.address || index };
  });

  const dupes = kept.length - new Set(kept.map((w) => w.index)).size;
  if (dupes) throw new Error(`${dupes} duplicate wallet indexes — refusing to write a genesis that would lose funds`);

  genesis.app_state.mlcoin.wallet_balance_map = kept;

  const after = genesis.app_state.mlcoin.wallet_balance_map.reduce((s, w) => s + BigInt(w.balance || '0'), 0n);
  const U = 1_000_000n;

  fs.writeFileSync(OUT, JSON.stringify(genesis, null, 2) + '\n');

  console.log(`wallets before : ${wallets.length}  ${(before / U)} MLCNS`);
  console.log(`wallets after  : ${genesis.app_state.mlcoin.wallet_balance_map.length}  ${(after / U)} MLCNS`);
  console.log(`dropped        : ${removed.length} wallets, ${((before - after) / U)} MLCNS\n`);
  for (const r of removed) console.log(`  -${r.address}  ${BigInt(r.units) / U} MLCNS   ${r.why}`);
  console.log(`\nkept (non-keeper):`);
  for (const [a, l] of keep) if (!KEEPERS.has(a)) console.log(`  ${a}  ${l}`);
  console.log(`\nwrote ${OUT}`);
  await mongoose.disconnect();
})().catch((e) => { console.error('aborted:', e.message); process.exit(1); });

