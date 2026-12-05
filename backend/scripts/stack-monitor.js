#!/usr/bin/env node
/* eslint-env node */
/* global require, module, process, console */

/**
 * stack-monitor.js — observation only. It never restarts, kills or repairs
 * anything, which is the entire reason it exists as a separate script.
 *
 * The auto-healing guard (scripts/health-guard.sh + its OS cron line) is
 * deliberately paused: on 2026-11-09 a healing pass fired while the chain was
 * still replaying blocks and restarted services on top of each other, so the
 * owner asked for the stack to stay stopped. Pausing the healer was correct;
 * the side effect was that NOTHING reported failures any more — the frontend
 * hosting suspension stayed invisible until it was found by hand.
 *
 * This script replaces the reporting half without the restarting half:
 *
 *   node scripts/stack-monitor.js            # probe, update state, alert on change
 *   node scripts/stack-monitor.js --dry-run  # probe and print, send no email
 *   node scripts/stack-monitor.js --verbose  # also print the OK checks
 *
 * Alerts are state-transition based, not per-run: an outage mails once when it
 * starts, once more if it is still down after ALERT_REPEAT_HOURS, and a
 * recovery mail when the stack comes back. A cron running this every 10 minutes
 * therefore cannot turn one incident into 144 emails.
 */

// Install (when the owner wants it, not automatically). Written as line
// comments on purpose: the cron field starts with "*/" and the sequence that
// closes a block comment is "*/" — inside a /* */ header the schedule silently
// ended the comment and the rest of the line became code.
//
//   * /10 * * * *  →  every 10 minutes; the real line is:
//   */10 * * * * cd <this backend dir> && node scripts/stack-monitor.js >> /tmp/stack-monitor.log 2>&1
//
// Environment it reads (all optional, from backend/.env):
//   STACK_MONITOR_API, STACK_MONITOR_SITE, STACK_MONITOR_STATE,
//   ALERT_REPEAT_HOURS, CHAIN_REST, CHAIN_RPC, MONGO_URI, REDIS_PORT

const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const https = require('https');
const { execFile } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
// Loaded by explicit path so the monitor behaves the same from cron, from the
// repo root, or from an interactive shell — index.js relies on dotenv's cwd
// default, which a cron job does not have.
require('dotenv').config({ path: path.join(ROOT, '.env') });

const brevoService = require(path.join(ROOT, 'src/services/brevoService'));

const STATE_FILE = process.env.STACK_MONITOR_STATE || '/tmp/stack-monitor-state.json';
const ALERT_REPEAT_MS = Number(process.env.ALERT_REPEAT_HOURS || 6) * 3600_000;
const CHAIN_STALL_SAMPLES = 2;
const CHAIN_SAMPLE_GAP_MS = 12_000;

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const VERBOSE = args.includes('--verbose') || args.includes('-v');

// ---- probes ----------------------------------------------------------------
// Each returns { name, ok, detail } — ok:false means "this surface is not
// serving users", ok:null means "could not tell" (never alerted as a failure,
// always reported, because a monitor that guesses causes worse downtime than
// the one it is watching).

function tcpProbe(name, port, host = '127.0.0.1', timeoutMs = 3000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: timeoutMs });
    const done = (ok, detail) => { socket.destroy(); resolve({ name, ok, detail }); };
    socket.once('connect', () => done(true, `tcp ${host}:${port}`));
    socket.once('timeout', () => done(false, `tcp ${host}:${port} timed out`));
    socket.once('error', (e) => done(false, `${e.code || e.message}`));
  });
}

function httpProbe(name, url, opts = {}) {
  const mod = url.startsWith('https') ? https : http;
  return new Promise((resolve) => {
    const req = mod.get(url, { timeout: opts.timeoutMs || 8000, headers: opts.headers }, (res) => {
      const location = res.headers.location || '';
      res.resume();
      if (opts.expectStatus && res.statusCode !== opts.expectStatus) {
        return resolve({ name, ok: false, detail: `HTTP ${res.statusCode}${location ? ` → ${location}` : ''}` });
      }
      if (/suspendedpage\.cgi/.test(location) || /Account Suspended/i.test(location)) {
        return resolve({ name, ok: false, detail: `hosting account suspended (302 → ${location})` });
      }
      resolve({ name, ok: true, detail: `HTTP ${res.statusCode}` });
    });
    req.once('timeout', () => { req.destroy(new Error('timed out')); });
    req.once('error', (e) => resolve({ name, ok: false, detail: e.code || e.message }));
  });
}

// The websocket half of the API is a separate failure mode from HTTP: Cloudflare
// answers 200 for REST while refusing an Upgrade, and curl only reports the
// truth over HTTP/1.1 (HTTP/2 rejects the upgrade request itself, which looks
// like a broken server and is not).
//
// Two details learned the hard way while pointing this at the live tunnel:
//   - do NOT send a fake `sid`. Engine.IO answers 400 for an sid it never
//     issued, so the probe would report "upgrade refused" on a working proxy.
//   - a successful handshake leaves the socket open, so curl exits on its own
//     timeout (code 28) AFTER printing 101. The http code is the verdict; the
//     exit status is not.
function websocketProbe(name, url) {
  return new Promise((resolve) => {
    execFile('curl', ['-sS', '--http1.1', '-m', '6', '-o', '/dev/null', '-w', '%{http_code}',
      '-H', 'Connection: Upgrade', '-H', 'Upgrade: websocket', '-H', 'Sec-WebSocket-Version: 13',
      '-H', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', url],
    (err, stdout) => {
      const code = String(stdout || '').trim();
      if (code === '101') return resolve({ name, ok: true, detail: 'upgrade → HTTP 101' });
      if (!code) return resolve({ name, ok: null, detail: `probe failed: ${err ? err.message : 'curl returned no status'}` });
      resolve({ name, ok: false, detail: `upgrade → HTTP ${code}` });
    });
  });
}

// CHAIN_RPC is configured as an origin (http://127.0.0.1:26657), and CometBFT
// answers something on `/`, so probing the bare value fails to parse as the
// status document and would be reported as "chain not producing blocks".
// Address /status explicitly while still accepting a value that includes it.
function rpcStatusUrl() {
  const configured = (process.env.CHAIN_RPC || 'http://127.0.0.1:26657').replace(/\/+$/, '');
  return /\/status$/.test(configured) ? configured : `${configured}/status`;
}

// Resolves { height, reason }. A null height always carries a reason: "RPC
// refused the connection" and "RPC answered without a status document" are
// different incidents, and a monitor that only says it could not read the
// height sends whoever reads it to the wrong service.
function chainHeight() {
  return new Promise((resolve) => {
    const req = http.get(rpcStatusUrl(), { timeout: 5000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        let height = null;
        try { height = JSON.parse(body)?.result?.sync_info?.latest_block_height ?? null; } catch { height = null; }
        if (height === null) {
          return resolve({ height: null, reason: `${rpcStatusUrl()} answered HTTP ${res.statusCode} with no sync_info.latest_block_height` });
        }
        resolve({ height: Number(height), reason: null });
      });
    });
    req.once('error', (e) => resolve({ height: null, reason: `${rpcStatusUrl()} → ${e.code || e.message}` }));
    req.once('timeout', () => { req.destroy(); resolve({ height: null, reason: `${rpcStatusUrl()} timed out after 5s` }); });
  });
}

async function chainProbe() {
  const heights = [];
  for (let i = 0; i < CHAIN_STALL_SAMPLES; i += 1) {
    const { height, reason } = await chainHeight();
    if (height === null) {
      return { name: 'chain:block-production', ok: false, detail: `cannot read height — ${reason}` };
    }
    heights.push(height);
    if (i < CHAIN_STALL_SAMPLES - 1) await new Promise((r) => setTimeout(r, CHAIN_SAMPLE_GAP_MS));
  }
  const [first, last] = [heights[0], heights[heights.length - 1]];
  return {
    name: 'chain:block-production',
    ok: last > first,
    detail: last > first ? `height ${first} → ${last}` : `STALL at height ${last}`,
  };
}

// The burn backlog is not a user-facing outage, but an unbounded backlog means
// cash-outs are being paid while the supply reduction quietly fails; surface it
// as its own check rather than leaving it in Mongo unread.
function burnBacklogProbe() {
  return new Promise((resolve) => {
    const name = 'treasury:burn-backlog';
    let mongoose;
    try { mongoose = require('mongoose'); } catch { return resolve({ name, ok: null, detail: 'mongoose unavailable' }); }
    const uri = process.env.MONGO_URI;
    if (!uri) return resolve({ name, ok: null, detail: 'MONGO_URI not set' });
    mongoose.createConnection(uri, { serverSelectionTimeoutMS: 6000 })
      .asPromise()
      .then(async (conn) => {
        const col = conn.db.collection('mallcoinsales');
        // Deliberately the same predicate as CANDIDATE_FILTER in
        // src/services/burnBacklogService.js: a sale that failed once and was
        // later burned carries a burnTxHash, and counting it here would report
        // a backlog the replay endpoint cannot replay.
        const candidates = {
          burnStatus: 'failed',
          burnAmount: { $gt: 0 },
          $or: [{ burnTxHash: null }, { burnTxHash: '' }, { burnTxHash: { $exists: false } }],
        };
        const sales = await col.countDocuments(candidates);
        const owed = await col.aggregate([
          { $match: candidates },
          { $group: { _id: null, total: { $sum: '$burnAmount' } } },
        ]).toArray();
        await conn.close();
        const total = owed[0]?.total || 0;
        resolve({
          name,
          ok: sales === 0,
          detail: sales === 0 ? 'no unburned sales' : `${sales} sale(s) awaiting burn, ${total} MLCNS owed — POST /api/admin/treasury/burn-backlog/replay`,
        });
      })
      .catch((e) => resolve({ name, ok: null, detail: `db probe skipped: ${e.message}` }));
  });
}

async function collectChecks() {
  const apiBase = process.env.STACK_MONITOR_API || 'https://api.mallchain.network';
  const siteUrl = process.env.STACK_MONITOR_SITE || 'https://mallchain.network';
  const probes = [
    tcpProbe('mongo:replset', 27020),
    tcpProbe('redis', Number(process.env.REDIS_PORT || 6379)),
    httpProbe('chain:rest', `${(process.env.CHAIN_REST || 'http://127.0.0.1:1317').replace(/\/$/, '')}/cosmos/base/tendermint/v1beta1/node_info`),
    httpProbe('backend:local', 'http://127.0.0.1:4000/api/health'),
    httpProbe('api:public', `${apiBase}/api/health`, { timeoutMs: 15000 }),
    // No `sid`: Engine.IO rejects an unknown session id with 400, which would
    // look exactly like a proxy that refuses the upgrade.
    websocketProbe('api:websocket', `${apiBase}/socket.io/?EIO=4&transport=websocket`),
    httpProbe('frontend:public', siteUrl, { timeoutMs: 15000 }),
    burnBacklogProbe(),
  ];
  const results = await Promise.all([chainProbe(), ...probes]);
  return results.filter(Boolean);
}

// ---- state + alerting ------------------------------------------------------

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return { failures: {}, lastAlertAt: null, lastStatus: null }; }
}

function writeState(state) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); } catch (e) { console.error('state write failed:', e.message); }
}

/**
 * The alerting rule, kept apart from I/O so it can be tested.
 *
 * A monitor that mails every run turns one incident into 144 messages a day and
 * is unread within a week; a monitor that mails only on the first failure goes
 * quiet during the incident it should be escalating. This does both: fire on a
 * transition, then repeat at most every `repeatMs` while it stays down, and say
 * so when surfaces recover.
 */
function decideNotifications({ previousFailures = {}, currentFailures = {}, lastAlertAt = null, now = Date.now(), repeatMs = ALERT_REPEAT_MS }) {
  const previousNames = Object.keys(previousFailures);
  const currentNames = Object.keys(currentFailures);
  const newlyFailed = currentNames.filter((n) => !(n in previousFailures));
  const recovered = previousNames.filter((n) => !(n in currentFailures));
  const down = currentNames.length > 0;
  const repeatDue = down && lastAlertAt && (now - Date.parse(lastAlertAt)) > repeatMs;
  return {
    newlyFailed,
    recovered,
    alert: down && (newlyFailed.length > 0 || previousNames.length !== currentNames.length || repeatDue),
    notifyRecovery: !down && recovered.length > 0,
  };
}

function superadminEmails() {
  // Emails are encrypted at rest, so the recipient list has to be decrypted —
  // same rule as the pending-task notifier. Returns [] rather than throwing if
  // FIELD_ENCRYPTION_KEY is missing; a monitor that cannot mail still logs.
  //
  // fieldEncryption pulls in src/config, which throws when a required secret is
  // absent. Requiring it lazily keeps `require('scripts/stack-monitor.js')` from
  // an alerting-rule test depending on a fully configured environment.
  const mongoose = require('mongoose');
  const { decryptField } = require(path.join(ROOT, 'src/utils/fieldEncryption'));
  return mongoose.createConnection(process.env.MONGO_URI, { serverSelectionTimeoutMS: 6000 }).asPromise()
    .then(async (conn) => {
      const users = await conn.db.collection('users').find({ role: 'superadmin', banned: false, erasedAt: null }).toArray();
      await conn.close();
      return users.map((u) => {
        try { return decryptField(u.email) || null; } catch { return null; }
      }).filter(Boolean);
    })
    .catch(() => []);
}

function buildEmail({ status, checks, kind }) {
  const rows = checks
    .filter((c) => c.ok !== true)
    .map((c) => `<tr><td style="padding:6px 10px;border-bottom:1px solid #eee">${c.name}</td>
      <td style="padding:6px 10px;border-bottom:1px solid #eee;color:${c.ok === null ? '#8a6d3b' : '#b00020'}">${c.ok === null ? 'UNKNOWN' : 'FAIL'}</td>
      <td style="padding:6px 10px;border-bottom:1px solid #eee">${c.detail}</td></tr>`)
    .join('');
  const headline = kind === 'recovered'
    ? 'All monitored Mallchain surfaces are healthy again.'
    : `Mallchain stack monitor: ${status}`;
  return `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#1b1b1f">
<h2>${headline}</h2>
<p>Checked at ${new Date().toISOString()} (UTC). This message is informational —
the monitor does not restart or stop anything; see <code>backend/scripts/stack-monitor.js</code>.</p>
<table style="border-collapse:collapse;font-size:14px">
<tr><th align="left" style="padding:6px 10px">Surface</th><th align="left" style="padding:6px 10px">Status</th><th align="left" style="padding:6px 10px">Detail</th></tr>
${rows || '<tr><td colspan="3" style="padding:6px 10px">every check passed</td></tr>'}
</table>
${brevoService.complianceFooter()}
</body></html>`;
}

async function main() {
  const started = Date.now();
  const checks = await collectChecks();
  const failed = checks.filter((c) => c.ok === false);
  const unknown = checks.filter((c) => c.ok === null);
  const status = failed.length ? 'DOWN' : unknown.length ? 'DEGRADED-UNKNOWN' : 'HEALTHY';

  const previous = readState();
  const currentFailures = Object.fromEntries(failed.map((c) => [c.name, c.detail]));
  const { newlyFailed, recovered, alert, notifyRecovery } = decideNotifications({
    previousFailures: previous.failures || {},
    currentFailures,
    lastAlertAt: previous.lastAlertAt,
    now: started,
  });
  const statusChanged = previous.lastStatus !== status;

  for (const c of checks) {
    if (VERBOSE || c.ok !== true) {
      console.log(`${c.ok === true ? 'OK  ' : c.ok === null ? '??  ' : 'FAIL'} ${c.name.padEnd(24)} ${c.detail}`);
    }
  }
  console.log(`status=${status} checks=${checks.length} failed=${failed.length} unknown=${unknown.length} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  if (newlyFailed.length) console.log(`newly failing: ${newlyFailed.join(', ')}`);
  if (recovered.length) console.log(`recovered: ${recovered.join(', ')}`);

  const shouldAlert = !DRY_RUN && alert;
  const shouldNotifyRecovery = !DRY_RUN && notifyRecovery;
  if (shouldAlert) {
    const recipients = await superadminEmails();
    const subject = `[Mallchain monitor] ${status}: ${failed.map((f) => f.name).join(', ')}`;
    if (!recipients.length) {
      console.error('no superadmin recipients resolvable (FIELD_ENCRYPTION_KEY?) — alert NOT sent:', subject);
    } else {
      for (const to of recipients) {
        try { await brevoService.sendEmail(to, subject, buildEmail({ status, checks, kind: 'alert' })); }
        catch (e) { console.error(`alert email to ${to} failed:`, e.message); }
      }
      console.log(`alert sent to ${recipients.length} recipient(s)`);
    }
  } else if (shouldNotifyRecovery) {
    const recipients = await superadminEmails();
    for (const to of recipients) {
      await brevoService.sendEmail(to, '[Mallchain monitor] recovered', buildEmail({ status, checks, kind: 'recovered' })).catch((e) => console.error('recovery mail failed:', e.message));
    }
    if (recipients.length) console.log(`recovery notice sent to ${recipients.length} recipient(s)`);
  } else if (DRY_RUN) {
    console.log('dry-run: no email sent');
  }

  writeState({
    lastRunAt: new Date().toISOString(),
    lastStatus: status,
    failures: currentFailures,
    lastAlertAt: shouldAlert ? new Date().toISOString() : previous.lastAlertAt || null,
  });
  return 0;
}

// Exported before the run so a test can require this file and exercise the
// alerting rule without firing probes or sending mail. Requiring it as a module
// has no side effects beyond loading dotenv.
module.exports = { decideNotifications, buildEmail };

if (require.main === module) {
  main().then((code) => process.exit(code)).catch((e) => {
    console.error('stack-monitor crashed:', e.message);
    // A monitor that dies quietly is indistinguishable from a healthy stack, so
    // failure is loud on stdout too — cron mail-catching aside.
    process.exit(1);
  });
}
