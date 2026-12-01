#!/bin/bash
# Start all Mallchain services: blockchain → backend → frontend.
# The blockchain startup is self-healing: it validates genesis integrity
# and repairs it automatically if stale data is detected.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The chain and genesis live in this repository, while the maintained backend
# and frontend live in the sibling active tree. Fall back to this repository
# only when that sibling checkout is absent.
if [[ -d "${REPO_DIR}/../mallchain-main-56caea3e/backend" ]]; then
    DEFAULT_SERVICES_ROOT="$(cd "${REPO_DIR}/../mallchain-main-56caea3e" && pwd)"
else
    DEFAULT_SERVICES_ROOT="$REPO_DIR"
fi
SERVICES_ROOT="${SERVICES_ROOT:-$DEFAULT_SERVICES_ROOT}"
BINARY="${REPO_DIR}/marketplaced"
CHAIN_HOME="${REPO_DIR}/blockchain_working"
GO_BIN="${GO_BIN:-/usr/local/go/bin/go}"
MONGO_DBPATH="${MONGO_DBPATH:-${HOME}/mongodb-data}"
MONGO_LOGPATH="${MONGO_LOGPATH:-/tmp/mongo-rs.log}"
MONGO_REPLSET="${MONGO_REPLSET:-mallchain}"
BACKEND_STARTUP_TIMEOUT="${BACKEND_STARTUP_TIMEOUT:-120}"

echo "=== MALLCHAIN STARTUP ==="
echo ""

# ──────────────────────────────────────────────────────────────────────────────
# STEP 0: Stop any running instances cleanly
# ──────────────────────────────────────────────────────────────────────────────
echo "Stopping any existing processes..."
pkill -TERM -f "marketplaced start" 2>/dev/null || true
pkill -TERM -f "node src/index.js"  2>/dev/null || true
pkill -TERM -f "vite"               2>/dev/null || true
pkill -TERM -f "npm start"          2>/dev/null || true
pkill -TERM -f "npm run dev"        2>/dev/null || true
sleep 3
pkill -9 -f "marketplaced start" 2>/dev/null || true
pkill -9 -f "node src/index.js"  2>/dev/null || true
pkill -9 -f "vite"               2>/dev/null || true
for port in 4000 5173 26657 26656 1317 9090; do
    fuser -k "${port}/tcp" 2>/dev/null || true
done
sleep 1

# ──────────────────────────────────────────────────────────────────────────────
# STEP 1: Build binary if missing
# ──────────────────────────────────────────────────────────────────────────────
if [[ ! -x "$BINARY" ]]; then
    echo "Building blockchain binary..."
    cd "$REPO_DIR"
    "$GO_BIN" build -o marketplaced ./cmd/marketplaced
    echo "✅ Binary built."
fi

# ──────────────────────────────────────────────────────────────────────────────
# STEP 1.5: Clean stale atomic-write temp files left behind by a crashed
# CometBFT process (write-file-atomic-* in config/), and recreate
# priv_validator_state.json if a prior crash deleted it mid-write.
# ──────────────────────────────────────────────────────────────────────────────
rm -f "${CHAIN_HOME}"/config/write-file-atomic-*
VAL_STATE="${CHAIN_HOME}/data/priv_validator_state.json"
if [[ ! -f "$VAL_STATE" ]]; then
    echo "⚠️  priv_validator_state.json missing. Recreating default state..."
    mkdir -p "${CHAIN_HOME}/data"
    printf '{\n  "height": "0",\n  "round": 0,\n  "step": 0\n}\n' > "$VAL_STATE"
fi

# ──────────────────────────────────────────────────────────────────────────────
# STEP 2: Validate genesis integrity — repair without touching wallets
# ──────────────────────────────────────────────────────────────────────────────
echo "Validating genesis..."

python3 "${REPO_DIR}/scripts/ensure_genesis.py" "${CHAIN_HOME}"

echo "✅ Genesis validated."

# ──────────────────────────────────────────────────────────────────────────────
# STEP 3: Check MongoDB
# The backend needs a replica set (transactions require it), so it runs its
# own mongod on a dedicated port/dbpath rather than the system package's
# plain single-node instance on the default port. `pgrep -x mongod` alone
# can't tell those two apart — it matches whichever is running — so we
# check the actual port from backend/.env's MONGO_URI instead.
# ──────────────────────────────────────────────────────────────────────────────
MONGO_URI_VAL="$(grep -m1 '^MONGO_URI=' "${SERVICES_ROOT}/backend/.env" 2>/dev/null | cut -d'=' -f2-)"
MONGO_PORT=27020
if [[ "$MONGO_URI_VAL" =~ :([0-9]+)/ ]]; then
    MONGO_PORT="${BASH_REMATCH[1]}"
fi

# Never silently reuse a mongod backed by a different dbpath. The persistent
# application data lives in ${HOME}/mongodb-data; an older script used a stale
# .local/mallchain-mongo copy, which made a successful boot serve old accounts.
if nc -z 127.0.0.1 "$MONGO_PORT" 2>/dev/null; then
    MONGO_RUNNING_PID="$(pgrep -f "mongod .*--port ${MONGO_PORT}" | head -1 || true)"
    if [[ -n "$MONGO_RUNNING_PID" ]]; then
        MONGO_CMDLINE="$(ps -p "$MONGO_RUNNING_PID" -o args= || true)"
        if [[ "$MONGO_CMDLINE" != *"--dbpath ${MONGO_DBPATH}"* && "$MONGO_CMDLINE" != *"--dbpath=${MONGO_DBPATH}"* ]]; then
            echo "⚠️  MongoDB on :${MONGO_PORT} uses a different dbpath. Restarting with ${MONGO_DBPATH}..."
            kill -TERM "$MONGO_RUNNING_PID" 2>/dev/null || true
            for _ in {1..15}; do
                kill -0 "$MONGO_RUNNING_PID" 2>/dev/null || break
                sleep 1
            done
            if kill -0 "$MONGO_RUNNING_PID" 2>/dev/null; then
                kill -KILL "$MONGO_RUNNING_PID" 2>/dev/null || true
            fi
        fi
    fi
fi

if ! nc -z 127.0.0.1 "$MONGO_PORT" 2>/dev/null; then
    echo "⚠️  MongoDB (replica set ${MONGO_REPLSET}, port ${MONGO_PORT}) not running. Starting..."
    mkdir -p "$MONGO_DBPATH" "$(dirname "$MONGO_LOGPATH")"
    mongod --bind_ip 127.0.0.1 --port "$MONGO_PORT" --replSet "$MONGO_REPLSET" \
      --dbpath "$MONGO_DBPATH" --logpath "$MONGO_LOGPATH" --fork

    for _ in {1..30}; do
        nc -z 127.0.0.1 "$MONGO_PORT" 2>/dev/null && break
        sleep 1
    done
fi

RS_STATE="$(mongosh --host 127.0.0.1 --port "$MONGO_PORT" --quiet --eval "try { const s = rs.status(); print(s.set === '${MONGO_REPLSET}' && s.ok === 1 && s.members.some(m => m.stateStr === 'PRIMARY') ? 'PRIMARY' : 'WRONG_SET') } catch (e) { print('noRS') }" 2>/dev/null | tail -1)"
if [[ "$RS_STATE" == "noRS" ]]; then
    echo "Initializing replica set ${MONGO_REPLSET}..."
    mongosh --host 127.0.0.1 --port "$MONGO_PORT" --quiet --eval \
      "rs.initiate({_id: '${MONGO_REPLSET}', members: [{_id: 0, host: '127.0.0.1:${MONGO_PORT}'}]})" > /dev/null 2>&1 || true
fi

MONGO_READY=0
for _ in {1..30}; do
    RS_STATE="$(mongosh --host 127.0.0.1 --port "$MONGO_PORT" --quiet --eval "try { const s = rs.status(); print(s.set === '${MONGO_REPLSET}' && s.ok === 1 && s.members.some(m => m.stateStr === 'PRIMARY') ? 'PRIMARY' : 'WAIT') } catch (e) { print('WAIT') }" 2>/dev/null | tail -1)"
    if [[ "$RS_STATE" == "PRIMARY" ]]; then
        MONGO_READY=1
        break
    fi
    sleep 1
done

if [[ $MONGO_READY -eq 1 ]]; then
    echo "✅ MongoDB responding on :${MONGO_PORT} (${MONGO_REPLSET}, dbpath ${MONGO_DBPATH})"
else
    echo "❌ MongoDB replica set ${MONGO_REPLSET} failed to become PRIMARY on :${MONGO_PORT}."
    tail -30 "$MONGO_LOGPATH" 2>/dev/null || true
    exit 1
fi

# ──────────────────────────────────────────────────────────────────────────────
# STEP 3.5: Check and start Redis
# ──────────────────────────────────────────────────────────────────────────────
if ! redis-cli -h 127.0.0.1 -p 6379 ping 2>/dev/null | grep -q '^PONG$'; then
    echo "⚠️  Redis not running. Starting..."
    redis-server --daemonize yes > /dev/null 2>&1
fi

# Verify Redis is actually responding. Do not invoke sudo here: this script is
# used interactively on machines where sudo requires a password, which turned a
# recoverable fallback into a blocking prompt.
REDIS_READY=0
for _ in {1..15}; do
    if redis-cli -h 127.0.0.1 -p 6379 ping 2>/dev/null | grep -q '^PONG$'; then
        REDIS_READY=1
        echo "✅ Redis responding"
        break
    fi
    sleep 1
done

if [[ $REDIS_READY -eq 0 ]]; then
    echo "❌ Redis failed to start on :6379."
    exit 1
fi

# ──────────────────────────────────────────────────────────────────────────────
# STEP 4: Start blockchain
# ──────────────────────────────────────────────────────────────────────────────
echo "Starting blockchain (RPC :26657, REST :1317)..."
"$BINARY" start \
  --home="$CHAIN_HOME" \
  --minimum-gas-prices="0.01stake" \
  --rpc.laddr=tcp://0.0.0.0:26657 \
  --api.enable \
  --api.address=tcp://0.0.0.0:1317 \
  --grpc.enable=false \
  > /tmp/blockchain.log 2>&1 &
BLOCKCHAIN_PID=$!

BLOCKCHAIN_READY=0
for _ in {1..60}; do
    if curl --noproxy '*' -sf --max-time 3 http://127.0.0.1:26657/status > /dev/null 2>&1; then
        BLOCKCHAIN_READY=1
        break
    fi
    sleep 1
done

if [[ $BLOCKCHAIN_READY -eq 0 ]]; then
    echo "❌ Blockchain failed to start. Check /tmp/blockchain.log:"
    tail -20 /tmp/blockchain.log
    exit 1
fi
echo "✅ Blockchain running (PID: $BLOCKCHAIN_PID)"

# Wait for REST API
for _ in {1..30}; do
    if curl --noproxy '*' -sf --max-time 3 "http://127.0.0.1:1317/cosmos/base/tendermint/v1beta1/blocks/latest" > /dev/null 2>&1; then
        echo "✅ Blockchain REST API available"
        break
    fi
    sleep 1
done

# Wait for P2P port to be listening
for _ in {1..15}; do
    if nc -z 127.0.0.1 26656 2>/dev/null; then
        echo "✅ Blockchain P2P port (26656) listening"
        break
    fi
    sleep 1
done

# ──────────────────────────────────────────────────────────────────────────────
# STEP 5: Install workspace dependencies and start backend
# npm workspaces share the root node_modules directory, so installing from each
# workspace separately can remove binaries required by another workspace.
# ──────────────────────────────────────────────────────────────────────────────
echo "Installing workspace dependencies..."
cd "$SERVICES_ROOT"
npm ci --prefer-offline > /tmp/workspace-install.log 2>&1

echo "Starting backend (:4000)..."
cd "${SERVICES_ROOT}/backend"
node src/index.js > /tmp/backend.log 2>&1 &
BACKEND_PID=$!

BACKEND_READY=0
for ((i=1; i<=BACKEND_STARTUP_TIMEOUT; i++)); do
    if ! kill -0 "$BACKEND_PID" 2>/dev/null; then
        break
    fi
    # /api/live proves the HTTP process is up; /api/health additionally waits
    # for Mongo, Redis, and a fresh chain block. A newly restarted chain can be
    # briefly degraded, so do not mistake that settling period for a crash.
    if curl --noproxy '*' -sf --max-time 3 http://127.0.0.1:4000/api/live > /dev/null 2>&1 \
       && curl --noproxy '*' -sf --max-time 12 http://127.0.0.1:4000/api/health > /dev/null 2>&1; then
        BACKEND_READY=1
        break
    fi
    sleep 1
done

if [[ $BACKEND_READY -eq 0 ]]; then
    echo "❌ Backend failed to become healthy within ${BACKEND_STARTUP_TIMEOUT}s. Check /tmp/backend.log:"
    tail -40 /tmp/backend.log
    exit 1
fi
echo "✅ Backend running (PID: $BACKEND_PID)"

# ──────────────────────────────────────────────────────────────────────────────
# STEP 6: Start frontend
# ──────────────────────────────────────────────────────────────────────────────
echo "Starting frontend (:5173)..."
cd "${SERVICES_ROOT}/mallchain-os-v14"
npm run dev -- --host 127.0.0.1 --port 5173 > /tmp/frontend.log 2>&1 &
FRONTEND_PID=$!

FRONTEND_READY=0
for _ in {1..45}; do
    if curl --noproxy '*' -sf --max-time 3 http://127.0.0.1:5173 > /dev/null 2>&1; then
        FRONTEND_READY=1
        break
    fi
    sleep 1
done

if [[ $FRONTEND_READY -eq 0 ]]; then
    echo "❌ Frontend failed to start. Check /tmp/frontend.log:"
    tail -20 /tmp/frontend.log
    exit 1
fi
echo "✅ Frontend running (PID: $FRONTEND_PID)"

# ──────────────────────────────────────────────────────────────────────────────
# STEP 7: Check additional services
# ──────────────────────────────────────────────────────────────────────────────
echo ""
echo "=== SERVICE STATUS ==="

# Check Redis
if pgrep -x redis-server > /dev/null; then
    REDIS_PID=$(pgrep -x redis-server)
    echo "✅ Redis running (PID: $REDIS_PID)"
else
    echo "❌ Redis not running"
fi

# Check MongoDB (the dedicated replica-set instance backend/.env points at —
# pgrep -x mongod alone would also match an unrelated system mongod, if any)
if nc -z localhost "$MONGO_PORT" 2>/dev/null; then
    MONGO_PID=$(pgrep -f "mongod .*--port $MONGO_PORT" | head -1)
    echo "✅ MongoDB running on :${MONGO_PORT} (PID: $MONGO_PID)"
else
    echo "❌ MongoDB not running"
fi

# Check P2P port
if nc -z localhost 26656 2>/dev/null; then
    echo "✅ Blockchain P2P port (26656) listening"
else
    echo "⚠️  Blockchain P2P port (26656) not listening"
fi

# ──────────────────────────────────────────────────────────────────────────────
# STEP 8: Save PIDs
# ──────────────────────────────────────────────────────────────────────────────
cat > /tmp/mallchain.pids << PIDS
BLOCKCHAIN_PID=$BLOCKCHAIN_PID
BACKEND_PID=$BACKEND_PID
FRONTEND_PID=$FRONTEND_PID
PIDS

echo ""
echo "=== ALL SERVICES RUNNING ==="
echo "  Frontend:       http://localhost:5173"
echo "  Backend API:    http://localhost:4000"
echo "  Blockchain RPC: http://localhost:26657"
echo "  Blockchain REST:http://localhost:1317"
echo "  Blockchain P2P: tcp://0.0.0.0:26656"
echo ""
echo "  Health: curl http://localhost:4000/api/health"
echo "  Logs:   /tmp/blockchain.log  /tmp/backend.log  /tmp/frontend.log"
echo ""
echo "  Stop:   ./STOP_ALL.sh"
