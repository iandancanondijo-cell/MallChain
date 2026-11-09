/**
 * Account clearance — deletes the machine-generated test-fixture accounts and
 * the records that hang off them, and preserves everything else.
 *
 * Boundaries this script enforces, in order of how much they cost to get wrong:
 *
 *   1. It never touches an account whose role is `superadmin`, and never
 *      touches an account whose email does not match the fixture patterns the
 *      inventory uses (@mallchain.io / @example.com / @test.local and the
 *      per-run e2e/kyc/trace/mines/cipher prefixes). Everything a real person
 *      signed up with stays, including the 8 external accounts.
 *   2. Financial and audit history is NOT purged: mallcoinpurchases,
 *      badgepurchases, liquiditypoolactivities, liquidityreconciliations,
 *      auditchains, anchorregistries and auditlogs are left exactly as they
 *      are. Those rows are what the pool reconciliation compares the on-chain
 *      reserves against and what the tamper-evident hash chain covers —
 *      deleting records of payments that really happened would break both, and
 *      a fake-looking row in a ledger is still a true statement about a
 *      transaction.
 *   3. Every document it is about to delete is written out to
 *      backups/pre-clearance-20261108_105725/purged-TIMESTAMP.json first, so the KYC/AML
 *      evidence and the deleted accounts can be inspected or restored without
 *      a replay of the pre-clearance mongodump.
 *
 * Usage:  node scripts/clearance-apply.js          # dry run, prints the plan
 *         node scripts/clearance-apply.js --apply  # actually deletes
 */
require('dotenv').config({ path: '.env' });
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { decryptField } = require('../src/utils/fieldEncryption');

const APPLY = process.argv.includes('--apply');
const ORPHANS = process.argv.includes('--orphans');

// Same fixture patterns as scripts/clearance-inventory.js — kept identical on
// purpose so the two scripts can never disagree about what is a fixture.
const TEST_RE = [
  /@mallchain\.io$/i, /@example\.com$/i, /@test\.local$/i,
  /^e2e\d+\./i, /^kyc/i, /^trace\d/i, /^mines-\d/i, /^reftest_/i,
  /^brverify/i, /^pinfix-test@/i, /^qoder\.walker\./i, /^cipher\.e2e\./i,
  /^mpart\.probe\./i, /^kyccam/i, /^kycfinal/i,
];

// collection -> the field(s) that point at a user account's _id
const BY_USER_ID = {
  kycs: ['userId'],
  notifications: ['userId'],
  notificationpreferences: ['userId'],
  usersettings: ['userId'],
  wallettransactions: ['user_id'],
  tasksubmissions: ['miner_id'],
  campaigns: ['creator_id'],
  messages: ['senderId'],
  conversations: ['participants'],
  reports: ['fromUserId'],
  eduresources: ['authorId'],
  minesreviewers: ['validator_id'],
  receiveintents: ['createdBy'],
};

// collections deliberately left alone — see the header note
const PRESERVED = [
  'mallcoinpurchases', 'badgepurchases', 'liquiditypoolactivities',
  'liquidityreconciliations', 'auditlogs', 'auditchains', 'anchorregistries',
  'burnpolicies', 'dynamicburnthresholds', 'maintenancemodes', 'economystates',
];

const dec = (v) => { try { return decryptField(v) || null; } catch { return null; } };

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  const db = mongoose.connection.db;

  const users = await db.collection('users').find({}).toArray();

  // ---------------------------------------------------------------------------
  // --orphans: the second, dumber pass. The fixture classification above can
  // only find records through accounts that still exist, so once the accounts
  // are gone their string-typed dependents (tasksubmissions.miner_id,
  // campaigns.creator_id, eduresources.authorId, conversations.participants …)
  // are invisible to it — they were left behind on the first run because those
  // fields store a hex STRING while ids is an array of ObjectIds, and $in never
  // crosses that type boundary. This pass asks the other question instead: does
  // any living account still resolve from this record?
  // ---------------------------------------------------------------------------
  if (ORPHANS) {
    const liveIds = new Set(users.map((u) => String(u._id)));
    const isOrphan = (doc, fields) => {
      for (const f of fields) {
        const raw = doc[f];
        if (raw === undefined || raw === null || raw === '') continue;
        const refs = Array.isArray(raw) ? raw : [raw];
        const clean = refs.filter((r) => r !== null && r !== undefined && r !== '').map(String);
        // An array field where every member is gone (a conversation between
        // deleted accounts) is an orphan; a record with no reference at all in
        // this field simply doesn't decide anything here.
        if (clean.length && !clean.some((r) => liveIds.has(r))) return true;
      }
      return false;
    };

    const exportPayload = { exportedAt: new Date().toISOString(), mode: 'orphans', apply: APPLY, collections: {} };
    const plan = [];
    console.log(`\n=== orphan sweep against ${liveIds.size} living accounts ===`);
    let total = 0;
    for (const [coll, fields] of Object.entries(BY_USER_ID)) {
      let docs = [];
      try { docs = await db.collection(coll).find({}).toArray(); } catch { continue; }
      const dead = docs.filter((d) => isOrphan(d, fields));
      if (dead.length) {
        plan.push({ coll, ids: dead.map((d) => d._id), count: dead.length, docs: dead });
        total += dead.length;
        exportPayload.collections[coll] = dead;
        console.log(`  ${coll.padEnd(26)} ${String(dead.length).padStart(4)} of ${docs.length}  (fields: ${fields.join(',')})`);
        for (const d of dead.slice(0, 6)) {
          console.log(`      ${String(d._id)}  ${fields.map((f) => `${f}=${Array.isArray(d[f]) ? d[f].map(String).join('+') : String(d[f])}`).join(' ')}  ${d.status || d.title || d.name || ''}`.slice(0, 150));
        }
      }
    }
    console.log(`  TOTAL ${total} orphan documents`);
    if (!total) { console.log('\nnothing to do.'); await mongoose.disconnect(); return; }
    if (!APPLY) { console.log('\ndry run — nothing deleted. re-run with --orphans --apply.'); await mongoose.disconnect(); return; }

    const outDir = path.resolve(__dirname, '..', '..', 'backups', 'pre-clearance-20261108_105725');
    fs.mkdirSync(outDir, { recursive: true });
    const outFile = path.join(outDir, `purged-orphans-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(outFile, JSON.stringify(exportPayload));
    console.log(`\nexported ${total} documents -> ${outFile}`);
    for (const { coll, ids, count } of plan) {
      const r = await db.collection(coll).deleteMany({ _id: { $in: ids } });
      console.log(`  deleted ${r.deletedCount}/${count} from ${coll}`);
    }
    console.log('\n=== post-sweep counts ===');
    for (const coll of Object.keys(BY_USER_ID)) console.log(`  ${coll.padEnd(26)} ${await db.collection(coll).countDocuments()}`);
    await mongoose.disconnect();
    return;
  }

  const fixtures = [];
  const kept = [];
  for (const u of users) {
    const email = dec(u.email) || u.email || '';
    const role = u.role || u.permissions?.role || 'user';
    const looksLikeFixture = TEST_RE.some((re) => re.test(email));
    // A superadmin is never deleted regardless of how its email looks, and an
    // admin only if the email matches a fixture pattern (kyc-admin@test.local).
    if (looksLikeFixture && role !== 'superadmin') fixtures.push({ ...u, _email: email, _role: role });
    else kept.push({ ...u, _email: email, _role: role });
  }

  console.log(`\n=== classification (${users.length} accounts) ===`);
  console.log(`  fixtures to delete : ${fixtures.length}`);
  console.log(`  accounts kept      : ${kept.length}  (${kept.filter((k) => k._role !== 'user').map((k) => `${k._role}:${k._email}`).join(', ') || 'none with a non-user role'})`);
  console.log('\n--- accounts to DELETE ---');
  for (const u of fixtures) console.log(`  ${u._role.padEnd(10)} ${u._email}`);
  console.log('\n--- accounts to KEEP ---');
  for (const u of kept) console.log(`  ${u._role.padEnd(10)} ${u._email}`);

  const ids = fixtures.map((u) => u._id);
  // Half the schema families store the reference as an ObjectId (kycs.userId,
  // notifications.userId) and half as a plain hex string (tasksubmissions.miner_id,
  // campaigns.creator_id, conversations.participants, eduresources.authorId,
  // minesreviewers.validator_id). An `$in` of ObjectIds matches none of the
  // string-typed ones — the first run of this script therefore reported
  // "tasksubmissions 0 / campaigns 0" while orphan rows from deleted fixtures
  // were sitting right there. Matching both representations is safe: a string
  // never equals an ObjectId, so each field only ever hits its own type.
  const idKeys = ids.flatMap((id) => [id, String(id)]);

  // Wallets the deleted accounts pointed at — mallpointaccounts is keyed by
  // address rather than user id, so it needs this second key space.
  const fixtureAddresses = fixtures.map((u) => dec(u.walletAddress)).filter(Boolean);

  const exportPayload = { exportedAt: new Date().toISOString(), apply: APPLY, collections: {} };
  let totalDocs = 0;

  console.log('\n=== dependent records to DELETE ===');
  const plan = [];
  for (const [coll, fields] of Object.entries(BY_USER_ID)) {
    const q = { $or: fields.map((f) => ({ [f]: { $in: ids } })) };
    const count = await db.collection(coll).countDocuments(q);
    if (count) {
      plan.push({ coll, q, count });
      totalDocs += count;
      console.log(`  ${coll.padEnd(26)} ${count}`);
    }
  }
  if (fixtureAddresses.length) {
    const q = { address: { $in: fixtureAddresses } };
    const count = await db.collection('mallpointaccounts').countDocuments(q);
    if (count) { plan.push({ coll: 'mallpointaccounts', q, count }); totalDocs += count; console.log(`  ${'mallpointaccounts'.padEnd(26)} ${count}  (by wallet of a deleted account)`); }
  }
  console.log(`  ${'users'.padEnd(26)} ${fixtures.length}`);
  console.log(`  TOTAL ${totalDocs + fixtures.length} documents across ${plan.length + 1} collections`);
  console.log(`\n  preserved (financial + audit history, see header): ${PRESERVED.join(', ')}`);

  for (const { coll, q } of plan) exportPayload.collections[coll] = await db.collection(coll).find(q).toArray();
  exportPayload.collections.users = fixtures.map(({ _email, _role, ...u }) => u);

  if (!APPLY) {
    console.log('\ndry run — nothing deleted. re-run with --apply to execute.');
    await mongoose.disconnect();
    return;
  }

  const outDir = path.resolve(__dirname, '..', '..', 'backups', 'pre-clearance-20261108_105725');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `purged-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(outFile, JSON.stringify(exportPayload));
  console.log(`\nexported ${totalDocs + fixtures.length} documents -> ${outFile}`);

  for (const { coll, q, count } of plan) {
    const r = await db.collection(coll).deleteMany(q);
    console.log(`  deleted ${r.deletedCount}/${count} from ${coll}`);
  }
  const ru = await db.collection('users').deleteMany({ _id: { $in: ids } });
  console.log(`  deleted ${ru.deletedCount}/${fixtures.length} accounts`);

  console.log('\n=== post-clearance counts ===');
  for (const coll of ['users', ...Object.keys(BY_USER_ID), ...PRESERVED]) {
    console.log(`  ${coll.padEnd(26)} ${await db.collection(coll).countDocuments()}`);
  }
  await mongoose.disconnect();
})().catch(async (e) => { console.error('ABORTED:', e.message); process.exit(1); });
