#!/usr/bin/env node
/* eslint-env node */
/* global require, module, process, console */

/**
 * chain-liveness-monitor.js — read-only, sub-minute block-production monitor.
 *
 * The hourly health-guard and 10-minute stack-monitor both sample the chain,
 * but a validator that stops producing blocks for several minutes between
 * those passes goes unreported. This script is meant to run every minute from
 * OS cron, compare the latest block height with the previous sample, and mail
 * superadmins only on state transitions:
 *
 *   node scripts/chain-liveness-monitor.js            # probe, update state, alert on transition
 *   node scripts/chain-liveness-monitor.js --dry-run  # probe and print, write nothing, send no email
 *   node scripts/chain-liveness-monitor.js --verbose  # also print healthy samples
 *
 * It never restarts or repairs anything. A stall is declared after the height
 * has stayed unchanged for STALL_SECONDS (default 180s, far above the ~5s
 * block time) across at least two consecutive samples, so a single slow block
 * or a brief RPC timeout does not page anyone.
 *
 * Cron line (every minute):
 *   * * * * * cd <backend dir> && /usr/bin/node scripts/chain-liveness-monitor.js >> /tmp/chain-liveness-monitor.log 2>&1
 *
 * Environment (all optional, read from backend/.env):
 *   CHAIN_RPC, CHAIN_LIVENESS_STATE, CHAIN_STALL_SECONDS,
 *   CHAIN_LIVENESS_REPEAT_MINUTES, MONGO_URI
 */

const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
require('dotenv').config({ path: path.join(ROOT, '.env') });

const brevoService = require(path.join(ROOT, 'src/services/brevoService'));

const STATE_FILE = process.env.CHAIN_LIVENESS_STATE || '/tmp/chain-liveness-state.json';
const STALL_MS = Math.max(60, Number(process.env.CHAIN_STALL_SECONDS || 180)) * 1000;
const REPEAT_MS = Math.max(1, Number(process.env.CHAIN_LIVENESS_REPEAT_MINUTES || 60)) * 60_000;
const RPC_FAILURE_THRESHOLD = 2;

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const VERBOSE = args.includes('--verbose') || args.includes('-v');

function rpcStatusUrl() {
  const configured = (process.env.CHAIN_RPC || 'http://127.0.0.1:26657').replace(/\/+$/, '');
  return /\/status$/.test(configured) ? configured : `${configured}/status`;
}

function chainHeight() {
  return new Promise((resolve) => {
    const url = rpcStatusUrl();
    const req = http.get(url, { timeout: 4000 }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        let height = null;
        try {
          height = JSON.parse(body)?.result?.sync_info?.latest_block_height ?? null;
        } catch {
          height = null;
        }
        if (height === null) {
          return resolve({ height: null, reason: `${url} answered HTTP ${res.statusCode} with no sync_info.latest_block_height` });
        }
        resolve({ height: Number(height), reason: null });
      });
    });
    req.once('error', (e) => resolve({ height: null, reason: `${url} → ${e.code || e.message}` }));
    req.once('timeout', () => {
      req.destroy();
      resolve({ height: null, reason: `${url} timed out after 4s` });
    });
  });
}

/**
 * Pure state machine: takes the previous persisted state and one sample and
 * returns the next state plus whether this run should alert or announce
 * recovery. Kept free of I/O so the stall/repeat/recovery rules are testable.
 */
function evaluateSample(previous = {}, sample = {}, options = {}) {
  const now = options.now ?? Date.now();
  const stallMs = options.stallMs ?? STALL_MS;
  const repeatMs = options.repeatMs ?? REPEAT_MS;
  const rpcFailureThreshold = options.rpcFailureThreshold ?? RPC_FAILURE_THRESHOLD;
  const iso = new Date(now).toISOString();

  const prevStatus = previous.status || 'healthy';
  const wasDown = prevStatus === 'stalled' || prevStatus === 'rpc-down';

  let lastHeight = previous.lastHeight ?? null;
  let lastProgressAt = previous.lastProgressAt ?? null;
  let unchangedSamples = previous.unchangedSamples || 0;
  let rpcFailures = previous.rpcFailures || 0;
  let stalledSince = previous.stalledSince ?? null;
  let status;
  let detail;

  if (sample.height === null || sample.height === undefined) {
    rpcFailures += 1;
    if (rpcFailures >= rpcFailureThreshold) {
      status = 'rpc-down';
      if (prevStatus !== 'rpc-down' || !stalledSince) stalledSince = iso;
      detail = `RPC unreadable for ${rpcFailures} consecutive samples — ${sample.reason || 'no reason given'}`;
    } else if (wasDown) {
      status = prevStatus;
      detail = `RPC sample failed (${rpcFailures}/${rpcFailureThreshold}) — holding previous status (${prevStatus})`;
    } else {
      status = 'healthy';
      detail = `RPC sample failed (${rpcFailures}/${rpcFailureThreshold}) — within retry grace; ${sample.reason || 'no reason given'}`;
    }
    unchangedSamples = previous.unchangedSamples || 0;
  } else {
    rpcFailures = 0;
    const height = Number(sample.height);
    if (lastHeight === null) {
      lastHeight = height;
      lastProgressAt = iso;
      unchangedSamples = 0;
      stalledSince = null;
      status = 'healthy';
      detail = `height ${height} (baseline recorded)`;
    } else if (height > lastHeight) {
      const prior = lastHeight;
      lastHeight = height;
      lastProgressAt = iso;
      unchangedSamples = 0;
      stalledSince = null;
      status = 'healthy';
      detail = `height ${prior} → ${height}`;
    } else {
      const backwards = height < lastHeight;
      unchangedSamples += 1;
      const baseline = Date.parse(lastProgressAt || iso);
      const stalledFor = Math.max(0, now - baseline);
      if ((unchangedSamples >= 2 && stalledFor >= stallMs) || backwards) {
        status = 'stalled';
        if (!stalledSince) stalledSince = iso;
        detail = backwards
          ? `height moved backwards: ${lastHeight} → ${height}`
          : `STALL at height ${lastHeight} for ${Math.round(stalledFor / 1000)}s (${unchangedSamples} unchanged samples)`;
        if (backwards) lastHeight = height;
      } else {
        status = 'healthy';
        stalledSince = null;
        detail = `height ${height} unchanged for ${Math.round(stalledFor / 1000)}s (${unchangedSamples} sample, within ${Math.round(stallMs / 1000)}s grace)`;
      }
    }
  }

  const down = status === 'stalled' || status === 'rpc-down';
  const transition = down && status !== prevStatus;
  const repeatDue = down && Boolean(previous.lastAlertAt)
    && (now - Date.parse(previous.lastAlertAt)) > repeatMs;
  const alert = down && (transition || repeatDue);
  const recovery = status === 'healthy' && wasDown;

  const nextState = {
    lastHeight,
    lastHeightAt: previous.lastHeightAt || iso,
    lastProgressAt,
    unchangedSamples,
    rpcFailures,
    stalledSince,
    status,
    lastStatus: prevStatus,
    lastAlertAt: alert ? iso : (previous.lastAlertAt || null),
    lastRunAt: iso,
  };
  // lastHeightAt tracks when the current height was first seen.
  if (previous.lastHeight !== lastHeight) nextState.lastHeightAt = iso;

  return { state: nextState, status, detail, alert, recovery };
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeState(state) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (e) {
    console.error('state write failed:', e.message);
  }
}

function superadminEmails() {
  let mongoose;
  try {
    mongoose = require('mongoose');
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
  } catch {
    return Promise.resolve([]);
  }
}

function buildEmail({ status, detail, kind }) {
  const headline = kind === 'recovered'
    ? 'Mallchain block production has recovered.'
    : `Mallchain chain liveness alert: ${status}`;
  const color = kind === 'recovered' ? '#1b5e20' : '#b00020';
  return `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#1b1b1f">
<h2 style="color:${color}">${headline}</h2>
<p>Observed at ${new Date().toISOString()} (UTC): ${detail}</p>
<p>This monitor is read-only — it never restarts or repairs the node. See
<code>backend/scripts/chain-liveness-monitor.js</code> and the hourly health-guard.</p>
${brevoService.complianceFooter()}
</body></html>`;
}

async function main() {
  const sample = await chainHeight();
  const previous = readState();
  const result = evaluateSample(previous, sample, { stallMs: STALL_MS, repeatMs: REPEAT_MS });

  if (VERBOSE || result.status !== 'healthy' || DRY_RUN) {
    console.log(`${result.status.toUpperCase().padEnd(9)} ${result.detail}`);
  } else {
    console.log(`HEALTHY   ${result.detail}`);
  }

  if (!DRY_RUN) {
    if (result.alert) {
      const recipients = await superadminEmails();
      const subject = `[Mallchain liveness] ${result.status}: ${result.detail}`;
      if (!recipients.length) {
        console.error('no superadmin recipients resolvable (FIELD_ENCRYPTION_KEY?) — alert NOT sent:', subject);
      } else {
        for (const to of recipients) {
          try {
            await brevoService.sendEmail(to, subject, buildEmail({ status: result.status, detail: result.detail, kind: 'alert' }));
          } catch (e) {
            console.error(`alert email to ${to} failed:`, e.message);
          }
        }
        console.log(`alert sent to ${recipients.length} recipient(s)`);
      }
    } else if (result.recovery) {
      const recipients = await superadminEmails();
      for (const to of recipients) {
        await brevoService.sendEmail(
          to,
          '[Mallchain liveness] recovered',
          buildEmail({ status: result.status, detail: result.detail, kind: 'recovered' }),
        ).catch((e) => console.error('recovery mail failed:', e.message));
      }
      if (recipients.length) console.log(`recovery notice sent to ${recipients.length} recipient(s)`);
    }
    writeState(result.state);
  } else {
    console.log('dry-run: no state written, no email sent');
  }
  return 0;
}

module.exports = { evaluateSample, buildEmail };

if (require.main === module) {
  main().then((code) => process.exit(code)).catch((e) => {
    console.error('chain-liveness-monitor crashed:', e.message);
    process.exit(1);
  });
}
