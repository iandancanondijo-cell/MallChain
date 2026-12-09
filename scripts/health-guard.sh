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
#
# The lock is held by a detached holder process, NOT by this shell's fd table.
# Read the LOCK section below before changing it — the previous design leaked the
# lock to every child and silently disabled the healer.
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
# Resolve to a tree that actually exists (2026-12-02 outage, hardened 2026-12-03).
# This default used to point at .../mallchain-main-56caea3e, which has since been
# renamed to ....archived-20261202. Because the cwd check below is a raw string
# compare, leaving it stale made the guard pkill the healthy API and vite (serving
# from the archived tree) every pass and then fail to restart them.
#
# The candidate list fixed that one rename but not the class of failure: any future
# move of the working checkout re-creates it, and the guard's own cwd test is
# strictly less informed than the process already holding :4000. So resolve in
# this order — explicit env override, then the cwd of the live API process, then
# the known candidates — and hard-fail rather than act if none has a backend/.
# Deriving the root from the running service means a renamed tree is adopted, not
# killed: the guard now follows the stack instead of overwriting it.
if [ -z "${SERVICES_ROOT:-}" ]; then
  for _p in $(pgrep -f 'node src/index\.js' 2>/dev/null); do
    _cwd=$(readlink "/proc/$_p/cwd" 2>/dev/null) || continue
    case "$_cwd" in */backend) if [ -d "${_cwd%/backend}/mallchain-os-v14" ]; then
      SERVICES_ROOT=${_cwd%/backend}; break; fi ;; esac
  done
fi
if [ -z "${SERVICES_ROOT:-}" ]; then
  for _cand in \
    /home/elle_bryson/Documents/mallchain-main-56caea3e \
    /home/elle_bryson/Documents/mallchain-main-56caea3e.archived-20261202; do
    if [ -d "$_cand/backend" ]; then SERVICES_ROOT=$_cand; break; fi
  done
fi
if [ -z "${SERVICES_ROOT:-}" ] || [ ! -d "$SERVICES_ROOT/backend" ]; then
  echo "FATAL: SERVICES_ROOT '$SERVICES_ROOT' has no backend/ — refusing to run so a stale path cannot take the API down" >&2
  exit 1
fi

# Kept as an alias for the chain-side callers below; never repoint this to
# SERVICES_ROOT unless build/marketplaced + blockchain_working exist there too.
REPO=$CHAIN_ROOT
# The explorer has its own node_modules; it only runs where they are installed.
EXPLORER_ROOT=${EXPLORER_ROOT:-$CHAIN_ROOT}
MONGO_DBPATH=/home/elle_bryson/mongodb-data
STATUS=0

# THE LOCK MUST NOT LIVE IN THIS SHELL'S FD TABLE (2026-12-03, third occurrence).
#
# The previous form was `exec 9>"$LOCK"; flock -n 9`, and every child of this shell
# inherited that open fd. So when a pass was killed mid-flight — an agent Bash-tool
# timeout, the wrapper's `timeout --foreground`, a closed session — only the guard
# shell died. Whatever it was waiting on at the time survived and kept the flock:
# a hung `mongosh --eval` (there was no timeout on it), the indexer's `node -e`
# PostgreSQL query, or a plain async subshell. From then on every scheduled pass
# found $LOCK held. Proven A/B on 2026-12-03: kill a guard that owns fd 9 -> the
# lock stays HELD indefinitely; kill one that handed the lock to a holder -> the
# lock is FREE within ~2s while its `sleep 60` children are still running.
#
# The damage was silent: /tmp/health-guard-cron.log shows 27 "skipping this run"
# passes and 18 "took fresh lock /tmp/health-guard.lock.v2.<ts>" lines — the heartbeat
# fallback only fires after STALE_AFTER=900s, which is longer than nothing but
# shorter than the 1200s those skips added up to. Net effect: the healer ran every
# *other* pass (once per 20 min instead of 10) and leaked a new lock file each time.
#
# Fix: take the flock on fd 9 to get an authoritative, synchronous answer, then
# hand the resulting open file description to a detached holder and close fd 9 here.
# A flock belongs to the open file description, not the process, so the holder keeps
# it while this shell owns nothing that a service or probe can inherit. The holder
# polls for the guard's death and releases within a second, so a killed pass can no
# longer blind the next one. No versioned inodes, no heartbeat arithmetic.
LOCK=/tmp/health-guard.lock
GPID=$$
exec 9<>"$LOCK" || exit 0
if ! flock -n 9; then
  echo "OK guard (another health-guard pass holds $LOCK; skipping this run)"
  exit 0
fi
(
  # Watch for the guard's death without forking a probe per second: read the
  # process state with bash builtins only. A zombie must count as dead — kill -0
  # succeeds on one, and if the parent never reaps it this holder would sit on the
  # lock forever, which is the exact failure being fixed.
  while :; do
    IFS= read -r _line </proc/$GPID/stat 2>/dev/null || break
    _st=${_line##*) }
    _st=${_st%% *}
    [ "$_st" = Z ] && break
    # `9>&-` because the holder legitimately has the lock fd and a child that
    # outlived it would reproduce the original bug (the test harness caught two
    # one-second sleeps holding it).
    sleep 1 9>&-
  done
) &
HOLDER=$!
exec 9>&-
# Belt and braces: release on any normal or signalled exit, and make sure the
# holder cannot outlive us if this shell is stopped rather than killed.
cleanup_guard() { kill "$HOLDER" 2>/dev/null; }
trap cleanup_guard EXIT
trap 'cleanup_guard; exit 143' TERM INT
HB=/tmp/health-guard.heartbeat
touch "$HB"


# Cold-boot patience (2026-11-09): after a power loss the node has to replay
# blocks before :26657 answers, and systemd takes a minute to bring the tunnel
# up. The old fixed 40s chain wait / instant cloudflared check declared both
# FAILED on the 06:34 boot while they were still legitimately starting — which
# made a normal boot look like an outage. BOOT_WAIT multiplies those budgets.
BOOT_WAIT=${BOOT_WAIT:-1}

say() { echo "$@"; }

# ---------------------------------------------------------------- Process lookup
# Anchor every pattern on argv. An unanchored `pgrep -f "node src/index.js"` also
# matches any shell, editor, test run or agent whose command text merely mentions
# that path — and the `pkill -f` built on it killed those too (the indexer pattern
# made the same mistake on 2026-12-01 and took out the invoking shell). Match the
# executable itself instead: a shell's argv starts with bash/sh, not with `node`.
api_pids() { pgrep -f '^node .*src/index\.js$' 2>/dev/null; }

# ------------------------------------------------------------------ MongoDB
check_mongo() {
  # Every mongosh call is bounded (2026-12-03): an unguarded `mongosh --eval`
  # against a mongod that is up but wedged blocks for as long as the driver
  # retries. That hung process is precisely what used to inherit the lock fd and
  # keep it after the pass above it was killed.
  if timeout 10 mongosh --port 27020 --quiet --eval 'rs.status().ok' >/dev/null 2>&1; then
    say "OK mongo (rs0 mallchain :27020, persistent dbpath)"
    return
  fi
  # Not healthy — start it (guarded: only if no mongod on 27020 at all)
  if ! pgrep -f "mongod.*27020" >/dev/null; then
    mkdir -p "$MONGO_DBPATH"
    mongod --replSet mallchain --port 27020 --dbpath "$MONGO_DBPATH" \
           --logpath /tmp/mongo-rs.log --bind_ip 127.0.0.1 --fork >/dev/null 2>&1 </dev/null
  fi
  for i in $(seq 1 15); do
    if timeout 10 mongosh --port 27020 --quiet --eval 'rs.status().ok' >/dev/null 2>&1; then break; fi
    if [ "$i" = 1 ]; then
      timeout 15 mongosh --port 27020 --quiet --eval "try { rs.initiate() } catch(e) { rs.status() }" >/dev/null 2>&1
    fi
    sleep 2
  done
  if timeout 10 mongosh --port 27020 --quiet --eval 'rs.status().ok' >/dev/null 2>&1; then
    say "REPAIRED mongo (replset restarted on :27020)"
  else
    say "FAILED mongo — not responding on :27020; check /tmp/mongo-rs.log (dbpath $MONGO_DBPATH)"
    STATUS=1
  fi
}


# -------------------------------------------------------------------- Redis
check_redis() {
  if timeout 5 redis-cli ping 2>/dev/null | grep -q PONG; then
    say "OK redis (:6379)"
    return
  fi
  pgrep -x redis-server >/dev/null || redis-server --daemonize yes --logfile /tmp/redis.log >/dev/null 2>&1 </dev/null
  for i in $(seq 1 10); do timeout 5 redis-cli ping 2>/dev/null | grep -q PONG && break; sleep 1; done
  if timeout 5 redis-cli ping 2>/dev/null | grep -q PONG; then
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
        > /tmp/chain.log 2>&1 </dev/null &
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
  local code p right="" wrong=""
  code=$(backend_health)
  # A 200 from the WRONG checkout is the failure mode this guard used to hide:
  # the legacy worktree answers /api/health perfectly while every newer route
  # 404s. So the cwd of the process holding the port decides, not just the code.
  wrong=""
  for p in $(api_pids); do
    if [ "$(readlink "/proc/$p/cwd" 2>/dev/null)" = "$SERVICES_ROOT/backend" ]; then
      right="$right $p"
    else
      wrong="$wrong $p"
    fi
  done
  if [ -n "${wrong// /}" ]; then
    say "REPAIRING backend (running from a stale checkout: $(readlink "/proc/$(echo $wrong | awk '{print $1}')/cwd" 2>/dev/null); restarting from $SERVICES_ROOT/backend)"
    # These exact PIDs only — never `pkill -f "node src/index.js"`, which reaches
    # any unrelated process whose command line happens to contain that string.
    kill $wrong 2>/dev/null
    sleep 3
    # Re-probe instead of assuming damage: when a leftover from another worktree
    # shares the box with a healthy API, removing the leftover IS the whole repair.
    # Forcing code=000 here restarted the correct process too, which is how a pass
    # could take a working :4000 down on an otherwise healthy stack.
    code=$(backend_health)
    if [ "$code" = "200" ] && [ -n "${right// /}" ]; then
      say "OK backend (:4000 health 200 from $SERVICES_ROOT/backend; stale process removed, nothing restarted)"
      return
    fi
    [ "$code" = "200" ] && code=000
  fi
  if [ "$code" = "200" ]; then
    say "OK backend (:4000 health 200)"
    return
  fi
  [ -n "$(api_pids)" ] && {
    # process alive but unhealthy — give it a moment, then restart it
    sleep 5
    code=$(backend_health)
    if [ "$code" = "200" ]; then say "OK backend (recovered without restart)"; return; fi
    kill $(api_pids) 2>/dev/null; sleep 3
  }
  cd "$SERVICES_ROOT/backend" && nohup node src/index.js > /tmp/backend.log 2>&1 </dev/null &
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
    kill $(api_pids) 2>/dev/null; sleep 3
    cd "$SERVICES_ROOT/backend" && nohup node src/index.js > /tmp/backend.log 2>&1 </dev/null &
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
  # The explorer's argv is literally `node server.js` — the old pattern asked for
  # "explorer" in it, so it never matched and the liveness test silently fell back
  # to the port check alone. Match the real argv; the :4100 probe still gates it.
  if ! pgrep -f '^node server\.js$' >/dev/null && ! ss -tln 2>/dev/null | grep -q ':4100'; then
    cd "$EXPLORER_ROOT/explorer/backend" && nohup node server.js >> /tmp/explorer.log 2>&1 </dev/null &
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

# --------------------------------------------------- Explorer indexer
# server.js only exports helpers; it never starts the indexer. On 2026-12-01
# that meant no `node indexer.js` process at all: PostgreSQL sat frozen at
# block 80,015 while the chain passed 112k, and /api/explorer/stats still
# answered success, so the explorer looked healthy with 32k blocks missing.
# The indexer is a long-running loop, and its emit target is the API on :4100,
# so it starts only after check_explorer and is probed by indexed height —
# TCP liveness would have missed the entire failure.
explorer_index_head() {
  # Bounded (2026-12-03): this node process talks to PostgreSQL with no timeout of
  # its own. When pg was slow it hung, the guard hung waiting on the command
  # substitution, the wrapper's `timeout --foreground` killed only the guard shell,
  # and the orphaned node kept the flock — the exact leak the holder above exists
  # to make impossible. 25s is well past a healthy query on this box.
  ( cd "$EXPLORER_ROOT/explorer/backend" 2>/dev/null || exit 1
    DOTENV_CONFIG_QUIET=true timeout 25 node -e 'require("dotenv").config();
      const p=require("./db");
      p.query("select coalesce(max(height),0)::bigint as h from blocks")
       .then(r=>{console.log(String(r.rows[0].h));process.exit(0)})
       .catch(e=>{console.error(e.message);process.exit(1)})' 2>/dev/null \
    | grep -E '^[0-9]+$' | tail -1 )
}


check_explorer_indexer() {
  local head chain_h lag started=0
  # Same stale-checkout trap as the backend and dev server: a leftover indexer
  # from the other worktree would write into the wrong database, or fail to
  # load its modules at all.
  local wrong
  # Anchored on purpose: a bare `pgrep -f "node indexer.js"` also matches any
  # shell, editor or agent whose command text merely mentions that string, and
  # the repair below would then kill the wrong process (observed 2026-12-01:
  # it took out the invoking shell). ^...$ requires the exact argv.
  wrong=$(pgrep -f '^node indexer\.js$' | while read -r p; do
    [ "$(readlink /proc/$p/cwd 2>/dev/null)" = "$EXPLORER_ROOT/explorer/backend" ] || echo "$p"
  done)
  if [ -n "$wrong" ]; then
    say "REPAIRING explorer-indexer (running from stale checkout $(readlink /proc/$(echo "$wrong" | head -1)/cwd 2>/dev/null); restarting)"
    kill $wrong 2>/dev/null
    sleep 2
  fi
  if ! pgrep -f '^node indexer\.js$' >/dev/null; then
    # Launch detached: `</dev/null` so it cannot keep the pass's stdin open, and a
    # top-level `cd ... && nohup ... &`. Do NOT wrap it in `( ... & )` — verified
    # 2026-12-01 that the parenthesised form leaves a lingering bash subshell behind,
    # which is how this guard went silent once already. It can no longer take the
    # lock with it (the lock now lives in the holder process, not in this shell's fd
    # table), but a stray subshell still pollutes the process list the next pass
    # greps, so keep the launch shape as written.
    cd "$EXPLORER_ROOT/explorer/backend" || true
    EXPLORER_EMIT_API_URL="http://127.0.0.1:4100/internal/emit" \
      nohup node indexer.js > /tmp/explorer-indexer.log 2>&1 </dev/null &
    for i in $(seq 1 10); do
      pgrep -f '^node indexer\.js$' >/dev/null && break
      sleep 1
    done
    if ! pgrep -f '^node indexer\.js$' >/dev/null; then
      say "FAILED explorer-indexer — could not start; check /tmp/explorer-indexer.log"
      STATUS=1
      return
    fi
    started=1
  fi
  head=$(explorer_index_head)
  chain_h=$(chain_height)
  chain_h=${chain_h:-$head}
  if [ -z "$head" ]; then
    say "WARN explorer-indexer (process alive but PostgreSQL unreadable; check /tmp/explorer-indexer.log)"
    return
  fi
  lag=$(( chain_h - head ))
  [ "$lag" -lt 0 ] && lag=0
  if [ "$started" = "1" ]; then
    say "REPAIRED explorer-indexer (started; head $head, chain $chain_h, $lag behind — catching up)"
  elif [ "$lag" -le 50 ]; then
    say "OK explorer-indexer (head $head, chain $chain_h)"
  else
    say "OK explorer-indexer (catching up: head $head, chain $chain_h, $lag behind)"
  fi
}

# ------------------------------------------------------------- Dev server
# Is this pid the `npm run dev` / `sh -c vite` launcher, or a supervisor that
# merely happens to have adopted the orphan? Only the launcher may be torn down.
# Found while testing the stale-vite branch (2026-12-03): a vite detached with
# setsid is reparented to systemd --user, which is this machine's subreaper, and
# a `ppid != 1` test alone would have sent it SIGTERM — taking every user service
# (mongod, the tunnel, this session) down with it.
is_npm_launcher() {
  local cmd
  [ -n "$1" ] && [ "$1" != 1 ] || return 1
  cmd=$(tr '\0' ' ' < "/proc/$1/cmdline" 2>/dev/null) || return 1
  case "$cmd" in
    *'npm run dev'* | *'npm-cli.js'*'run dev'* | *'sh -c vite'*) return 0 ;;
  esac
  return 1
}

check_devserver() {
  # Same stale-checkout trap as the backend: :5173 answers for any vite, and a
  # vite started from the other worktree serves that branch's source.
  local right="" wrong="" p pp
  wrong=""
  for p in $(pgrep -f '\.bin/vite$' 2>/dev/null); do
    if [ "$(readlink /proc/$p/cwd 2>/dev/null)" = "$SERVICES_ROOT/mallchain-os-v14" ]; then
      right="$right $p"
    else
      wrong="$wrong $p"
    fi
  done
  if [ -n "${wrong// /}" ]; then
    say "REPAIRING devserver (vite serving a stale checkout: $(readlink /proc/$(echo $wrong | awk '{print $1}')/cwd 2>/dev/null); restarting from $SERVICES_ROOT/mallchain-os-v14)"
    # Kill vite and its own parent, not every `npm run dev` on the box: the
    # unanchored pattern also matched the agent/editor shell that invoked the
    # guard, and killing that is how a pass lost its stdin mid-run. The parent has
    # to go or the port stays claimed by npm's esbuild tree.
    for p in $wrong; do
      pp=$(awk '{print $4}' "/proc/$p/stat" 2>/dev/null)
      kill "$p" 2>/dev/null
      # The parent has to go or npm keeps the port tree alive — but only if it is
      # genuinely the launcher, and only if it belongs to the stale checkout.
      if is_npm_launcher "$pp" && \
         [ "$(readlink "/proc/$pp/cwd" 2>/dev/null)" = "$(readlink "/proc/$p/cwd" 2>/dev/null)" ]; then
        kill "$pp" 2>/dev/null
      fi
    done
    sleep 4
    # Same re-probe as the backend: if a vite from the live tree is already serving
    # :5173, deleting the stale one is the repair. Falling through here started a
    # second vite, which silently takes :5174 and leaves the browser on the tree the
    # guard was trying to retire.
    if [ -n "${right// /}" ] && curl -s --max-time 4 -o /dev/null http://localhost:5173/ 2>/dev/null; then
      say "OK devserver (:5173 from $SERVICES_ROOT/mallchain-os-v14; stale process removed, nothing restarted)"
      return
    fi
  elif curl -s --max-time 4 -o /dev/null http://localhost:5173/ 2>/dev/null; then
    say "OK devserver (:5173)"
    return
  fi
  cd "$SERVICES_ROOT/mallchain-os-v14" && nohup npm run dev > /tmp/vite-dev.log 2>&1 </dev/null &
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

# ------------------------------------------------- Trapped treasury mlcoin
check_trapped_treasury() {
  # Advisory only: one REST read, no state change on the chain.
  #
  # x/mlcoin's DistributeFees sends the treasury leg of each fee sweep to
  # authtypes.NewModuleAddress("treasury"). That address is not in
  # app_config.go's moduleAccPerms, so auth never materialises it as a
  # ModuleAccount — bank writes coins to a keyless BaseAccount that nothing can
  # ever sign from. Every tick therefore buries more mlcoin. This is fixed at
  # the node (app_config.go + a redeploy), not from the backend, so the guard
  # only makes the growth visible instead of silently tolerating it.
  #
  # The 470,835 mlcoin already there is a genesis allocation, not DistributeFees
  # output, so the alarm is about growth on top of it: 600,000 means roughly
  # 130,000 mlcoin of fee sweeps have been buried.
  local addr="${TRAPPED_TREASURY_ADDR:-mall1vmafl8f3s6uuzwnxkqz0eza47v6ecn0tznkrak}"
  local warn_at="${TRAPPED_TREASURY_WARN:-600000}"
  local state=/tmp/health-guard.trapped-treasury balance prev delta
  balance=$(curl -s --max-time 5 "http://localhost:1317/cosmos/bank/v1beta1/balances/$addr" 2>/dev/null \
            | grep -o '{"denom":"mlcoin","amount":"[0-9]*"}' | grep -o '[0-9]*' | head -1)

  if [ -z "$balance" ]; then
    say "WARN trapped-treasury — no mlcoin balance readable from $addr (node or REST down?)"
    return
  fi

  prev=$(cat "$state" 2>/dev/null || echo "")
  delta=""
  if [ -n "$prev" ] && [ "$prev" -eq "$prev" ] 2>/dev/null; then
    delta=" (+$((balance - prev)) since last pass)"
  fi

  echo "$balance" > "$state"

  if [ "$balance" -ge "$warn_at" ]; then
    say "WARN trapped-treasury — $balance mlcoin$delta sits on the keyless treasury module account and cannot be spent; fix moduleAccPerms in app/app_config.go"
  else
    say "OK trapped-treasury ($balance mlcoin unreachable on the unregistered treasury module account, threshold $warn_at)$delta"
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
check_explorer_indexer
touch "$HB"
check_devserver
touch "$HB"
check_cloudflared
touch "$HB"
check_stake_watcher
touch "$HB"
check_trapped_treasury

exit $STATUS
