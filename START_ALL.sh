#!/bin/bash
# Start all Mallchain services: blockchain → backend → frontend.
# The blockchain startup is self-healing: it validates genesis integrity
# and repairs it automatically if stale data is detected.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BINARY="${REPO_DIR}/marketplaced"
CHAIN_HOME="${REPO_DIR}/blockchain_working"
GO_BIN="${GO_BIN:-/usr/local/go/bin/go}"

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
MONGO_HOME="${HOME}/.local/mallchain-mongo"
MONGO_URI_VAL="$(grep -m1 '^MONGO_URI=' "${REPO_DIR}/backend/.env" 2>/dev/null | cut -d'=' -f2-)"
MONGO_PORT=27017
if [[ "$MONGO_URI_VAL" =~ :([0-9]+)/ ]]; then
    MONGO_PORT="${BASH_REMATCH[1]}"
fi

if ! nc -z localhost "$MONGO_PORT" 2>/dev/null; then
    echo "⚠️  MongoDB (replica set rs0, port ${MONGO_PORT}) not running. Starting..."
    mkdir -p "${MONGO_HOME}/data" "${MONGO_HOME}/logs"
    nohup mongod --bind_ip 127.0.0.1 --port "$MONGO_PORT" --replSet rs0 \
      --dbpath "${MONGO_HOME}/data" --logpath "${MONGO_HOME}/logs/mongod.log" \
      > /dev/null 2>&1 &
    disown

    for i in {1..20}; do
        nc -z localhost "$MONGO_PORT" 2>/dev/null && break
        sleep 1
    done
fi

MONGO_READY=0
for i in {1..15}; do
    if mongosh --port "$MONGO_PORT" --quiet --eval 'db.runCommand({ping:1}).ok' 2>/dev/null | grep -q '^1$'; then
        MONGO_READY=1
        break
    fi
    sleep 1
done

if [[ $MONGO_READY -eq 1 ]]; then
    # Fresh dbpath (e.g. first run on a new machine) won't have a replica
    # set initiated yet — self-heal that the same way genesis is repaired.
    RS_STATE="$(mongosh --port "$MONGO_PORT" --quiet --eval 'try { rs.status().ok } catch (e) { print("noRS") }' 2>/dev/null | tail -1)"
    if [[ "$RS_STATE" == "noRS" ]]; then
        echo "Initializing replica set rs0..."
        mongosh --port "$MONGO_PORT" --quiet --eval 'rs.initiate()' > /dev/null 2>&1 || true
        sleep 2
    fi
    echo "✅ MongoDB responding on :${MONGO_PORT} (rs0)"
else
    echo "❌ MongoDB failed to start on :${MONGO_PORT}. Backend will run in degraded mode."
fi

# ──────────────────────────────────────────────────────────────────────────────
# STEP 3.5: Check and start Redis
# ──────────────────────────────────────────────────────────────────────────────
if ! pgrep -x redis-server > /dev/null; then
    echo "⚠️  Redis not running. Starting..."
    sudo systemctl start redis 2>/dev/null || sudo systemctl start redis-server 2>/dev/null || true
    sleep 3
fi

# Verify Redis is actually responding
REDIS_READY=0
for i in {1..10}; do
    if redis-cli ping > /dev/null 2>&1; then
        REDIS_READY=1
        echo "✅ Redis responding"
        break
    fi
    sleep 1
done

if [[ $REDIS_READY -eq 0 ]]; then
    echo "❌ Redis failed to respond. Starting manually..."
    # Loopback-only: Redis holds BullMQ jobs, session caches and login-lockout
    # stamps. A bare `redis-server` binds every interface with no password, so
    # any other host on the network could read or flush that state. The backend
    # connects to 127.0.0.1 (REDIS_HOST), so nothing on the LAN needs the port.
    redis-server --daemonize yes --bind 127.0.0.1 > /dev/null 2>&1
    sleep 2
    if redis-cli ping > /dev/null 2>&1; then
        echo "✅ Redis responding (manual start)"
    else
        echo "❌ Redis failed to start. Backend may not work properly."
    fi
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
for i in {1..60}; do
    if curl -sf http://localhost:26657/status > /dev/null 2>&1; then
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
for i in {1..15}; do
    if curl -sf "http://localhost:1317/cosmos/base/tendermint/v1beta1/blocks/latest" > /dev/null 2>&1; then
        echo "✅ Blockchain REST API available"
        break
    fi
    sleep 1
done

# Wait for P2P port to be listening
for i in {1..15}; do
    if nc -z localhost 26656 2>/dev/null; then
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
cd "$REPO_DIR"
npm ci --prefer-offline > /tmp/workspace-install.log 2>&1

echo "Starting backend (:4000)..."
cd "${REPO_DIR}/backend"
node src/index.js > /tmp/backend.log 2>&1 &
BACKEND_PID=$!

BACKEND_READY=0
for i in {1..20}; do
    if curl -sf http://localhost:4000/api/health > /dev/null 2>&1; then
        BACKEND_READY=1
        break
    fi
    sleep 1
done

if [[ $BACKEND_READY -eq 0 ]]; then
    echo "❌ Backend failed to start. Check /tmp/backend.log:"
    tail -20 /tmp/backend.log
    exit 1
fi
echo "✅ Backend running (PID: $BACKEND_PID)"

# ──────────────────────────────────────────────────────────────────────────────
# STEP 6: Start frontend
# ──────────────────────────────────────────────────────────────────────────────
echo "Starting frontend (:5173)..."
cd "${REPO_DIR}/mallchain-os-v14"
npm run dev -- --host 127.0.0.1 --port 5173 > /tmp/frontend.log 2>&1 &
FRONTEND_PID=$!

FRONTEND_READY=0
for i in {1..20}; do
    if curl -sf http://localhost:5173 > /dev/null 2>&1; then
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
