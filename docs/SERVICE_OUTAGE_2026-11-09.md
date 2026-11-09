# Service outage — 2026-11-09 (owner report: "services are really down")

Reported ~06:45 EAT (03:45Z). Diagnosed and restored by ~07:15 EAT.
No application code was broken; the failure was in the **recovery layer**, not the stack.

## What was actually down

| Window (EAT) | What was down | Why |
|---|---|---|
| 06:34 → ~06:38 | everything public (api.mallchain.network 530s, site data dead) | cold boot: backend, mongod, redis, node all start from zero; the node needs 1–3 min of block replay before `:26657` answers |
| 06:34 → 07:02 | no monitoring / no self-healing | the standing watchdog automation was **disabled**, so nothing re-checked or repaired after the boot pass |
| 2026-11-04 → 2026-11-09 | silent: no watchdog at all | automation hit its failure circuit breaker (3 × `session-failed`) and paused itself on 11-04 |

Everything else the owner may have seen as "down" was already healthy or is expected behaviour:

- `https://mallchain.network/login` → LiteSpeed 404. **Expected**: the v14 app is hash-routed
  (`#/auth`, `#/wallet`, `#/admin`), so path-style deep links were never routes. No rewrite file is needed.
- Maintenance mode: `global:false`, `scopes.buy:false` — nothing was paused.
- The 522 × `429 /blocks` burst at 02:33 EAT (11-09) was a one-minute loop from `::1`
  (admin "Recent blocks" panel refreshing every 15 s on the dev server); it has not recurred,
  and the loopback bucket is back to 299/300 remaining.
- 11,552 × `401 GET /metrics` over 3 days: local **Prometheus** (pid 865) scrapes
  `localhost:4000/metrics` without the metrics API key. Harmless but it dominates the
  error telemetry — fixing it needs a sudo edit of `/etc/prometheus/prometheus.yml`.
- Redis listens on `0.0.0.0:6379` with no password. Not reachable from the internet
  (Starlink CGNAT), but it is open to the LAN — worth binding to 127.0.0.1.

## Root cause

The keep-alive mandate (2026-11-03) was implemented as **one** Qoder automation running every
10 minutes, plus a **single** `@reboot` pass of `scripts/health-guard.sh` 30 seconds after boot.
Both halves failed quietly:

1. The automation paused itself on 2026-11-04 (`enabled:false`, `pauseReason:"failureCircuit"`,
   `consecutiveFailures:3`, `lastError:{"type":"session-failed"}`) and stayed paused for 5 days.
   Nothing else was watching.
2. The one-shot boot pass ran far too early for a cold boot. Its chain check waited a fixed
   40 s and its cloudflared check did not wait at all, so `/tmp/health-guard-boot.log` recorded:

   ```
   FAILED chain — no RPC response on :26657; check /tmp/chain.log
   ...
   FAILED cloudflared — tunnel process not running; needs: sudo ...
   ```

   Both were false alarms — the node was still replaying and systemd had not registered the
   tunnel yet — but with the automation paused there was no second pass to correct them, so the
   boot log read as an outage all morning.

## Fixes applied

1. **Watchdog re-enabled** (`2b388689-3381-4e75-8b46-371ca6953eb5`, every 10 min,
   `consecutiveFailures` reset to 0, `pauseReason` cleared).
2. **Recovery no longer depends on Qoder being up** — new `scripts/health-guard-run.sh`
   wraps the guard for cron use, and the crontab is now two layers:

   ```
   @reboot  .../scripts/health-guard-run.sh boot     # patient pass + re-verify after 3 min
   */10 * * * * .../scripts/health-guard-run.sh cron # OS-level healer, independent of Qoder
   ```

   The boot mode does a patient pass (`BOOT_WAIT=5`) and then a fast confirmation pass 180 s
   later, so a service that is merely still starting is never reported as an outage.
   Logs rotate at 2 MB: `/tmp/health-guard-boot.log`, `/tmp/health-guard-cron.log`.
3. **`scripts/health-guard.sh` hardened**:
   - exclusive `flock` on `/tmp/health-guard.lock` — three schedulers can now fire the same
     script without two passes both deciding to start `marketplaced` (a second node on the
     same home dir is the classic way to wedge this chain);
   - chain RPC wait scaled by `BOOT_WAIT` (default 1 → 40 s; boot → 200 s);
   - cloudflared polled up to ~60 s before reporting FAILED, and the repair hint now points at
     `sudo systemctl restart cloudflared` (still never auto-started, per standing rule).

## Verification (post-fix)

`bash scripts/health-guard.sh` — all green, exit 0:

```
OK chain (advancing: 294993 -> 294995)   OK mongo (rs0 mallchain :27020, persistent dbpath)
OK redis (:6379)                         OK backend (:4000 health 200)
OK explorer (:4100)                      OK devserver (:5173)
OK cloudflared (api.mallchain.network)   OK treasury (1151997846 stake)
```

Concurrent-pass test: second invocation printed `OK guard (another health-guard pass holds
/tmp/health-guard.lock; skipping this run)` and exited 0 without touching anything.

Live surface, from this machine and from the public internet:

- `:26657/status` height advancing, `catching_up:false`; REST `:1317` 200.
- `/api/health` 200 (6 ms), `/api/economy/state` buy 0.62 / sell 0.58 KES, `pointPriceKes` 2.
- `https://api.mallchain.network/api/health` 200 (0.21 s); `mallchain.network` + `www` 200.
- CORS verified for `https://mallchain.network`, `https://www.mallchain.network`,
  `http://localhost:5173` — real origin echoed, `allow-credentials:true`, preflight 204,
  `RateLimit`/`Retry-After` exposed.
- Real user path in a browser on the **production** site: login 200 → `/api/auth/me` 200 →
  admin control center rendered with live chain data (height 294,978, block 11 s ago,
  1 bonded validator, 1,000,000,000 stake) → dashboard loaded with 32/32 API calls at 200
  (notifications, mines submissions/campaigns, reviewer profile, staking summary, fx rate,
  economy state). Zero failed requests.
- Last hour of production API log: no error-level lines; the only non-2xx is the
  Prometheus `/metrics` 401 noted above.

## Still needing the owner

1. **Upload the production frontend** — `mallchain-frontend-production-20261109_013811.zip`
   is built and verified but not on Namecheap. The live bundle is still the 2026-11-02 build
   (`assets/ui-pc6Lm9Zb.js` deployed vs `ui-C2HvuYFY.js` local), so the cipher-wall custody,
   receive-intent, Mines proof-upload and withdrawal-quote work is not yet visible to users.
2. Optional, needs sudo: bind Redis to 127.0.0.1; give Prometheus the metrics API key.
3. Nothing in this pass is committed (working tree still carries the Mines/notification work
   from 2026-11-09 plus these two ops scripts).
