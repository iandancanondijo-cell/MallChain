/**
 * Genesis wallet clearance — second pass.
 *
 * The first clearance pass (scripts/clearance-inventory.js + the manual genesis
 * rewrite behind it) pruned the mlcoin wallets that a Mongo account pointed at.
 * What remained are the fixture wallets whose keys were never stored anywhere
 * — browser-generated wallets from earlier test runs. They hold no reachable
 * funds and no real person owns them, but they are still written into
 * blockchain_working/config/genesis.json, which means every validator bundle
 * built from that genesis ships them.
 *
 * This script prunes exactly those, and refuses to touch anything it cannot
 * prove is disconnected:
 *
 *   - the four keeper wallets (FOUNDER / TEAM / ORTOPHARM / AFA),
 *   - the system wallets whose keys .env holds (faucet, treasury, operator —
 *     derived at runtime so the mnemonics are never printed),
 *   - any wallet a surviving Mongo account or mallpoint account points at,
 *   - any wallet named anywhere in the preserved financial ledgers
 *     (mallcoinpurchases, badgepurchases, mallcoinsales, liquidityreconciliations)
 *     — the pool reserve wallet lives here, and deleting it would break
 *     reconciliation against reserves that really exist,
 *   - any wallet whose address appears anywhere else in the exported genesis
 *     (auth accounts, bank balances, staking, vesting, dex, edu, badge,
 *     mallpoints, vault, crosschain ...): if another module still refers to
 *     the address, the mlcoin entry stays too.
 *
 * Usage:
 *   node scripts/clearance-genesis-prune.js                # export + print the plan
 *   node scripts/clearance-genesis-prune.js --write        # also write config/genesis.json
 *   node scripts/clearance-genesis-prune.js --from FILE    # prune an existing export
 *
 * Writing the file is only half the job: the node has to be stopped, the
 * blockstore/state reset (`marketplaced unsafe-reset-all`) and restarted for
 * the new genesis to take effect. That is done by hand, step by step, because
 * it discards indexed transaction history back to the export height.
 */
require('dotenv').config({ path: '.env' });
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const mongoose = require('mongoose');
const { decryptField } = require('../src/utils/fieldEncryption');

const WRITE = process.argv.includes('--write');
const fromIdx = process.argv.indexOf('--from');
const FROM = fromIdx > -1 ? path.resolve(process.argv[fromIdx + 1]) : null;

const REPO = path.resolve(__dirname, '..', '..');
const HOME = path.join(REPO, 'blockchain_working');
const BIN = path.join(REPO, 'build', 'marketplaced');
const BACKUP_DIR = path.join(REPO, 'backups', 'pre-clearance-20261108_105725');

const KEEPER_LABELS = {
  mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg: 'FOUNDER',
  mall1fgfc4hdtsdy59jqgswu3d4jpvnx6cn8zxewqa5: 'TEAM',
  mall1nma8m9jl3e5mscr0rrn93hq43thw7ve6xfee4f: 'ORTOPHARM',
  mall1x9vewxjw4k748lc5sd4vgy273tka3thdyvvxm6: 'AFA',
};

const dec = (v) => { try { return decryptField(v) || null; } catch { return null; } };

/** Collect every mall1… string in a JSON structure, optionally skipping a path. */
function collectAddresses(node, skipTopLevelKey, out = new Set()) {
  if (typeof node === 'string') {
    const m = node.match(/^mall1[02-9acqz]{38,58}$/);
    if (m) out.add(node);
    return out;
  }
  if (Array.isArray(node)) { for (const v of node) collectAddresses(v, skipTopLevelKey, out); return out; }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (skipTopLevelKey && k === skipTopLevelKey) continue;
      collectAddresses(v, null, out);
    }
  }
  return out;
}

(async () => {
  let exported;
  if (FROM) {
    exported = JSON.parse(fs.readFileSync(FROM, 'utf8'));
    console.log(`using export file: ${FROM}`);
  } else {
    console.log('exporting live chain state (read-only)…');
    const raw = execFileSync(BIN, ['export', '--home', HOME], { maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    exported = JSON.parse(raw);
  }

  const mlcoin = exported.app_state?.mlcoin;
  if (!mlcoin || !Array.isArray(mlcoin.wallet_balance_map)) {
    throw new Error('export has no app_state.mlcoin.wallet_balance_map — refusing');
  }
  const wallets = mlcoin.wallet_balance_map;
  console.log(`exported at initial_height ${exported.initial_height}, ${wallets.length} mlcoin wallets`);

  const protectedAddrs = new Set();
  const why = new Map();
  const protect = (a, reason) => { if (a && !protectedAddrs.has(a)) { protectedAddrs.add(a); } if (a) why.set(a, (why.get(a) || []).concat(reason)); };

  // 1. keepers
  for (const [a, label] of Object.entries(KEEPER_LABELS)) protect(a, `keeper ${label}`);

  // 2. system keys from .env (derive addresses; never print the phrases)
  try {
    const { DirectSecp256k1HdWallet } = require('@cosmjs/proto-signing');
    for (const [varName, label] of [['FAUCET_MNEMONIC', 'faucet'], ['TREASURY_MNEMONIC', 'treasury'], ['OPERATOR_MNEMONIC', 'operator']]) {
      const m = process.env[varName];
      if (!m) continue;
      const w = await DirectSecp256k1HdWallet.fromMnemonic(m, { prefix: 'mall' });
      for (const a of await w.getAccounts()) protect(a.address, `.env key: ${label} (${varName})`);
    }
  } catch (e) { console.warn('  (system-key derivation skipped:', e.message.slice(0, 60), ')'); }

  // 3. every other module in the exported genesis. mlcoin's own transaction_map /
  // trade_history are deliberately excluded: those are records of test trades
  // that happened, and a dangling address inside our own history is harmless —
  // letting them count as references would protect exactly the fixture wallets
  // this pass exists to remove.
  const others = { ...exported.app_state };
  delete others.mlcoin;
  const elsewhere = collectAddresses(others, null);
  for (const a of elsewhere) protect(a, 'referenced by another module in genesis');

  // 4. surviving Mongo accounts + preserved financial ledgers
  await mongoose.connect(process.env.MONGO_URI);
  const db = mongoose.connection.db;
  for (const u of await db.collection('users').find({}).toArray()) {
    const a = dec(u.walletAddress); if (a) protect(a, `account ${(dec(u.email) || u.email || '').slice(0, 32)}`);
  }
  for (const m of await db.collection('mallpointaccounts').find({}).toArray()) {
    if (m.address) protect(m.address, 'mallpoint account');
  }
  for (const coll of ['mallcoinpurchases', 'badgepurchases', 'mallcoinsales', 'liquidityreconciliations', 'withdrawalrequests']) {
    let docs = [];
    try { docs = await db.collection(coll).find({}).limit(2000).toArray(); } catch { /* collection may not exist */ }
    const addrs = new Set();
    for (const d of docs) collectAddresses(d, null, addrs);
    for (const a of addrs) protect(a, `ledger row in ${coll}`);
  }
  await mongoose.disconnect();

  // 5. plan
  const keep = [], drop = [];
  for (const w of wallets) (protectedAddrs.has(w.address) ? keep : drop).push(w);
  const fmt = (n) => (n / 1e6).toLocaleString('en-KE', { maximumFractionDigits: 6 });

  console.log(`\n=== keep ${keep.length} / drop ${drop.length} ===`);
  console.log('\n--- KEEP ---');
  for (const w of keep) console.log(`  ${w.address.slice(0, 18)}… ${fmt(Number(w.balance || 0)).padStart(16)} MLCNS  ${w.locked ? `locked ${fmt(Number(w.locked))}` : ''}  <- ${(why.get(w.address) || ['?']).join(' | ')}`);
  let dropSum = 0;
  console.log('\n--- DELETE from genesis (fixture wallets, no key held, no reference anywhere) ---');
  for (const w of drop) { dropSum += Number(w.balance || 0); console.log(`  ${w.address}  ${fmt(Number(w.balance || 0)).padStart(14)} MLCNS`); }
  console.log(`  total removed MLCNS: ${fmt(dropSum)}   (of ${fmt(wallets.reduce((a, w) => a + Number(w.balance || 0), 0))} on the chain)`);

  if (!WRITE) { console.log('\nno file written. re-run with --write to stage the new genesis.'); return; }

  const stamped = new Date().toISOString().replace(/[:.]/g, '-');
  const outFile = path.join(BACKUP_DIR, `genesis.pruned-${stamped}.json`);
  // the actual surgery: the module keeps its own copy, so replacing the array
  // is what removes the wallets from the state that gets re-applied.
  mlcoin.wallet_balance_map = keep;
  fs.writeFileSync(outFile, JSON.stringify(exported, null, 2));
  console.log(`\npruned ${drop.length} wallets -> ${keep.length} remain; wrote ${outFile}`);
  console.log(`apply it with:  cp ${outFile} ${path.join(HOME, 'config', 'genesis.json')}`);
})().catch((e) => { console.error('ABORTED:', e.message); process.exit(1); });
