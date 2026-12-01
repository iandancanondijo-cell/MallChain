#!/bin/bash
# health-guard.sh — idempotent self-healing check for the Mallchain local stack.
#
# Safe to run any time (after boot, wake from sleep/hibernate, or on a schedule).
# Checks every service; starts ONLY the ones that are down; never disturbs a
# healthy process. Prints one line per service:
#   OK <name>                     — already healthy
#   REPAIRED <name>               — was down, this script restarted it
#   FAILED <name> <detail>        — could not fix automatically, needs a human
#   STUCK chain                   — chain process alive but block height frozen
#
# Exit code: 0 when everything ended OK/REPAIRED, 1 when anything FAILED/STUCK.
#
# CRITICAL MongoDB rule: mongod MUST use --dbpath /home/elle_bryson/mongodb-data
# (persistent). NEVER /tmp — tmpfs wipes the whole database on power loss.
#
# SINGLE INSTANCE: this runs from three places now (@reboot, a */10 system cron,
# and the Qoder watchdog automation). Two overlapping passes could each decide a
# service is down and start it twice — worst case a second `marketplaced` node on
# the same home dir, which wedges the chain. An exclusive lock makes any second
# invocation exit immediately instead of racing the first.
set -u

# Two roots, because the repo has two git worktrees checked out side by side.
#
# CHAIN_ROOT owns the compiled node binary and the on-disk chain state
# (`build/marketplaced`, `blockchain_working/`). That is data, not code, and it
# must stay exactly where the running validator already has it — starting a
# second `marketplaced` against the same home wedges the chain.
#
# SERVICES_ROOT is which checkout the API (:4000) and the frontend dev server
# (:5173) are started from. This MUST track the worktree the current work is
# happening in. It used to be hardcoded to the same path as CHAIN_ROOT, and that
# was the reason features kept coming back as "not working": every 10 minutes a
# healthy-looking :4000 was (re)started from the older snapshot worktree, whose
# branch does not contain the newer routes at all, so freshly built and tested
# endpoints answered `Cannot GET /api/...` no matter how many times they were
# verified. Override with an env var if the working checkout moves again.
CHAIN_ROOT=${CHAIN_ROOT:-/home/elle_bryson/Documents/MarketplaceBlockchain-Mallchain}
SERVICES_ROOT=${SERVICES_ROOT:-/home/elle_bryson/Documents/mallchain-main-56caea3e}
# Kept as an alias for the chain-side callers below; never repoint this to
# SERVICES_ROOT unless build/marketplaced + blockchain_working exist there too.
REPO=$CHAIN_ROOT
# The explorer has its own node_modules; it only runs where they are installed.
EXPLORER_ROOT=${EXPLORER_ROOT:-$CHAIN_ROOT}
MONGO_DBPATH=/home/elle_bryson/mongodb-data
STATUS=0

# fd 9 must NOT be handed to the services we start: an inherited open fd keeps
# the flock held for the lifetime of that process, so after the first pass that
# launched a long-lived service, every later scheduled pass found the lock "held"
# and exited 0 having checked nothing. Verified 2026-11-11: marketplaced, mongod,
# redis-server and the explorer all still had fd 9 -> /tmp/health-guard.lock open,
# and /tmp/health-guard-cron.log was a run of "another health-guard pass holds the
# Every launch below therefore ends in `9>&-`.
#
# The path is versioned rather than reused: services started before this fix are
# still alive and still hold a locked fd on /tmp/health-guard.lock, and a flock
# cannot be taken away from a running process without restarting it (restarting
# the producing validator is exactly what this script must never do). Moving to a
# fresh file makes the next scheduled pass actually run again, while the `9>&-`
# above guarantees it can never be silenced the same way.
# Liveness beats strict exclusion (2026-12-01 incident): a pass whose launcher is
# killed (agent tool timeout, closed session) can survive as orphaned wait4-ing
# subshells that hold $LOCK for their whole lifetime, and every later pass then
# exits with "another pass holds the lock" — the healer silently off again. A
# flock cannot be taken from a live process, so if the holder has not touched the
# heartbeat for STALE_AFTER seconds it is wedged: move to a fresh versioned inode
# and heal anyway. Duplicate starts are covered by the pgrep checks below.
LOCK=/tmp/health-guard.lock.v2
HB=/tmp/health-guard.heartbeat
STALE_AFTER=${STALE_AFTER:-900}
exec 9>"$LOCK" || exit 0
if ! flock -n 9; then
  age=$(( $(date +%s) - $(stat -c %Y "$HB" 2>/dev/null || echo 0) ))
  if [ "$age" -lt "$STALE_AFTER" ]; then
    echo "OK guard (another health-guard pass holds $LOCK; skipping this run)"
    exit 0
  fi
  LOCK="$LOCK.$(date +%s)"
  exec 9>"$LOCK" || exit 0
  flock -n 9 || { echo "OK guard (fresh lock $LOCK also held; skipping this run)"; exit 0; }
  echo "WARN guard (previous holder idle ${age}s; took fresh lock $LOCK and continued)"
fi
touch "$HB"

# Cold-boot patience (2026-11-09): after a power loss the node has to replay
# blocks before :26657 answers, and systemd takes a minute to bring the tunnel
# up. The old fixed 40s chain wait / instant cloudflared check declared both
# FAILED on the 06:34 boot while they were still legitimately starting — which
# made a normal boot look like an outage. BOOT_WAIT multiplies those budgets.
BOOT_WAIT=${BOOT_WAIT:-1}

say() { echo "$@"; }

# ------------------------------------------------------------------ MongoDB
check_mongo() {
  if mongosh --port 27020 --quiet --eval 'rs.status().ok' >/dev/null 2>&1; then
    say "OK mongo (rs0 mallchain :27020, persistent dbpath)"
    return
  fi
  # Not healthy — start it (guarded: only if no mongod on 27020 at all)
  if ! pgrep -f "mongod.*27020" >/dev/null; then
    mkdir -p "$MONGO_DBPATH"
    mongod --replSet mallchain --port 27020 --dbpath "$MONGO_DBPATH" \
           --logpath /tmp/mongo-rs.log --bind_ip 127.0.0.1 --fork >/dev/null 2>&1 9>&-
  fi
  for i in $(seq 1 15); do
    if mongosh --port 27020 --quiet --eval 'rs.status().ok' >/dev/null 2>&1; then break; fi
    if [ "$i" = 1 ]; then
      mongosh --port 27020 --quiet --eval "try { rs.initiate() } catch(e) { rs.status() }" >/dev/null 2>&1
    fi
    sleep 2
  done
  if mongosh --port 27020 --quiet --eval 'rs.status().ok' >/dev/null 2>&1; then
    say "REPAIRED mongo (replset restarted on :27020)"
  else
    say "FAILED mongo — not responding on :27020; check /tmp/mongo-rs.log (dbpath $MONGO_DBPATH)"
    STATUS=1
  fi
}

# -------------------------------------------------------------------- Redis
check_redis() {
  if redis-cli ping 2>/dev/null | grep -q PONG; then
    say "OK redis (:6379)"
    return
  fi
  pgrep -x redis-server >/dev/null || redis-server --daemonize yes --logfile /tmp/redis.log >/dev/null 2>&1 9>&-
  for i in $(seq 1 10); do redis-cli ping 2>/dev/null | grep -q PONG && break; sleep 1; done
  if redis-cli ping 2>/dev/null | grep -q PONG; then
    say "REPAIRED redis"
  else
    say "FAILED redis — not responding on :6379 (background workers/crons need it)"
    STATUS=1
  fi
}

# ------------------------------------------------------------------ Chain
chain_height() {
  curl -s --max-time 5 http://localhost:26657/status 2>/dev/null \
    | grep -o '"latest_block_height":"[0-9]*"' | grep -o '[0-9]*'
}

check_chain() {
  local h1 h2
  h1=$(chain_height)
  if [ -z "$h1" ]; then
    pgrep -x marketplaced >/dev/null || {
      cd "$REPO" && nohup "$REPO/build/marketplaced" start \
        --home "$REPO/blockchain_working" --minimum-gas-prices "0.01stake" \
        > /tmp/chain.log 2>&1 9>&- &
    }
    for i in $(seq 1 $((20 * BOOT_WAIT))); do h1=$(chain_height); [ -n "$h1" ] && break; sleep 2; done
    if [ -z "$h1" ]; then
      say "FAILED chain — no RPC response on :26657; check /tmp/chain.log"
      STATUS=1
      return
    fi
    say "REPAIRED chain (marketplaced restarted, height $h1)"
  fi
  sleep 9
  h2=$(chain_height)
  if [ -n "$h2" ] && [ "$h2" -gt "$h1" ]; then
    say "OK chain (advancing: $h1 -> $h2)"
  elif [ -n "$h2" ] && [ "$h2" = "$h1" ]; then
    say "STUCK chain — process responds but block height frozen at $h1 (check /tmp/chain.log; validator state may need intervention)"
    STATUS=1
  else
    say "FAILED chain — height went unresponsive mid-check"
    STATUS=1
  fi
}

# ----------------------------------------------------------------- Backend
backend_health() {
  curl -s --max-time 5 -o /dev/null -w '%{http_code}' http://localhost:4000/api/health 2>/dev/null
}

check_backend() {
  local code
  code=$(backend_health)
  # A 200 from the WRONG checkout is the failure mode this guard used to hide:
  # the legacy worktree answers /api/health perfectly while every newer route
  # 404s. So the cwd of the process holding the port decides, not just the code.
  local wrong
  wrong=$(pgrep -f "node src/index.js" | while read -r p; do
    [ "$(readlink /proc/$p/cwd 2>/dev/null)" = "$SERVICES_ROOT/backend" ] || echo "$p"
  done)
  if [ -n "$wrong" ]; then
    say "REPAIRING backend (running from a stale checkout: $(readlink /proc/$(echo "$wrong" | head -1)/cwd 2>/dev/null); restarting from $SERVICES_ROOT/backend)"
    pkill -f "node src/index.js" 2>/dev/null
    sleep 3
    code=000
  fi
  if [ "$code" = "200" ]; then
    say "OK backend (:4000 health 200)"
    return
  fi
  pgrep -f "node src/index.js" >/dev/null && {
    # process alive but unhealthy — give it a moment, then restart it
    sleep 5
    code=$(backend_health)
    if [ "$code" = "200" ]; then say "OK backend (recovered without restart)"; return; fi
    pkill -f "node src/index.js" 2>/dev/null; sleep 3
  }
  cd "$SERVICES_ROOT/backend" && nohup node src/index.js > /tmp/backend.log 2>&1 9>&- &
  for i in $(seq 1 30); do
    code=$(backend_health); [ "$code" = "200" ] && break; sleep 4
  done
  if [ "$code" != "200" ]; then
    say "FAILED backend — /api/health not 200 after 120s; check /tmp/backend.log"
    STATUS=1
    return
  fi
  # Redis-race trap: backend can boot healthy yet silently disable background
  # workers if Redis wasn't ready. Verify the marker line; restart once if absent.
  sleep 3
  if grep -q "Background workers started" /tmp/backend.log; then
    say "REPAIRED backend (health 200, background workers active)"
  else
    pkill -f "node src/index.js" 2>/dev/null; sleep 3
    cd "$SERVICES_ROOT/backend" && nohup node src/index.js > /tmp/backend.log 2>&1 9>&- &
    for i in $(seq 1 30); do
      code=$(backend_health); [ "$code" = "200" ] && break; sleep 4
    done
    sleep 3
    if [ "$code" = "200" ] && grep -q "Background workers started" /tmp/backend.log; then
      say "REPAIRED backend (restarted; workers now active)"
    else
      say "FAILED backend — up but background workers not confirmed; check /tmp/backend.log"
      STATUS=1
    fi
  fi
}

# --------------------------------------------------------------- Explorer
check_explorer() {
  # Probe the real stats endpoint (root returns 404 and the indexer can be
  # slow on cold queries, so give it 8s and check the payload, not just TCP).
  if curl -s --max-time 8 http://127.0.0.1:4100/api/explorer/stats 2>/dev/null | grep -q '"success":true'; then
    say "OK explorer (:4100)"
    return
  fi
  if ! pgrep -f "explorer.*server.js" >/dev/null && ! ss -tln 2>/dev/null | grep -q ':4100'; then
    cd "$EXPLORER_ROOT/explorer/backend" && nohup node server.js >> /tmp/explorer.log 2>&1 9>&- &
  fi
  for i in $(seq 1 10); do
    curl -s --max-time 5 http://127.0.0.1:4100/api/explorer/stats 2>/dev/null | grep -q '"success":true' && break
    sleep 2
  done
  if curl -s --max-time 5 http://127.0.0.1:4100/api/explorer/stats 2>/dev/null | grep -q '"success":true'; then
    say "REPAIRED explorer"
  else
    # Non-fatal: frontend explorer endpoints are served locally by the backend.
    say "OK explorer (optional :4100 service not up; backend serves /api/explorer locally)"
  fi
}

# ------------------------------------------------------------- Dev server
check_devserver() {
  # Same stale-checkout trap as the backend: :5173 answers for any vite, and a
  # vite started from the other worktree serves that branch's source.
  local wrong
  wrong=$(pgrep -f '\.bin/vite' | while read -r p; do
    [ "$(readlink /proc/$p/cwd 2>/dev/null)" = "$SERVICES_ROOT/mallchain-os-v14" ] || echo "$p"
  done)
  if [ -n "$wrong" ]; then
    say "REPAIRING devserver (vite serving a stale checkout: $(readlink /proc/$(echo "$wrong" | head -1)/cwd 2>/dev/null); restarting from $SERVICES_ROOT/mallchain-os-v14)"
    kill $wrong 2>/dev/null
    # vite's esbuild/npm parent has to go too or the port stays claimed
    pkill -f 'npm run dev' 2>/dev/null
    sleep 4
  elif curl -s --max-time 4 -o /dev/null http://localhost:5173/ 2>/dev/null; then
    say "OK devserver (:5173)"
    return
  fi
  cd "$SERVICES_ROOT/mallchain-os-v14" && nohup npm run dev > /tmp/vite-dev.log 2>&1 9>&- &
  for i in $(seq 1 15); do
    curl -s --max-time 3 -o /dev/null http://localhost:5173/ 2>/dev/null && break
    sleep 2
  done
  if curl -s --max-time 3 -o /dev/null http://localhost:5173/ 2>/dev/null; then
    say "REPAIRED devserver (vite on :5173)"
  else
    say "FAILED devserver — :5173 not serving; check /tmp/vite-dev.log"
    STATUS=1
  fi
}

# -------------------------------------------------- Tunnel connector (root)
check_cloudflared() {
  # systemd owns this process (unit is enabled, runs as root with
  # /etc/cloudflared/token) and it can take the first minute of boot to
  # register, so poll before declaring it missing. Still never started from
  # here — it needs sudo, and the standing rule is to report rather than
  # sudo-start the tunnel.
  for i in $(seq 1 $((1 + 4 * BOOT_WAIT))); do
    pgrep -f "cloudflared.*tunnel run" >/dev/null && break
    sleep 15
  done
  if pgrep -f "cloudflared.*tunnel run" >/dev/null; then
    say "OK cloudflared (api.mallchain.network tunnel process alive)"
  else
    # Runs as root with /etc/cloudflared/token — cannot auto-start unprivileged.
    say "FAILED cloudflared — tunnel process not running; needs: sudo systemctl restart cloudflared (or: sudo /home/elle_bryson/.local/bin/cloudflared --no-autoupdate tunnel run --token-file /etc/cloudflared/token &)"
    STATUS=1
  fi
}

# ------------------------------------------------------------------ Watcher
check_stake_watcher() {
  # Advisory only: reads treasury balance; does NOT move funds.
  local tb
  tb=$(curl -s --max-time 5 http://localhost:1317/cosmos/bank/v1beta1/balances/mall1u9mqkl02w3g744va90ak338e80zlp3p4ehlwjp 2>/dev/null \
       | grep -o '"amount":"[0-9]*"' | grep -o '[0-9]*' | head -1)
  tb=${tb:-0}
  if [ "$tb" -lt 6000000 ]; then
    say "WARN treasury — stake balance $tb below 6000000; operatorStakeWatcher needs treasury > 5000000 (run ./FUND_TREASURY.sh)"
  else
    say "OK treasury ($tb stake)"
  fi
}

# Chain FIRST: whenever this runs (PC wake, cold boot, scheduled watchdog),
# confirming the blockchain is alive and advancing is the top priority —
# everything else (users, KYC, conversions) ultimately depends on it.
check_chain
touch "$HB"
check_mongo
touch "$HB"
check_redis
touch "$HB"
check_backend
touch "$HB"
check_explorer
touch "$HB"
check_devserver
touch "$HB"
check_cloudflared
touch "$HB"
check_stake_watcher

exit $STATUS
