#!/usr/bin/env bash
# Start / stop the isolated MsgBurnMallcoin dry-run chain.
#
# This is a throwaway single-validator network built from the live genesis
# with: a different chain-id, a freshly generated validator key, a freshly
# generated node key, its own home directory and its own ports. It cannot
# affect mallchain-1 — see scripts/burn-dryrun-genesis.py for how it is made.
#
#   scripts/burn-dryrun-chain.sh start
#   scripts/burn-dryrun-chain.sh stop
#   scripts/burn-dryrun-chain.sh status
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN="${REPO}/build/marketplaced-burn"
LIVE_HOME="${LIVE_HOME:-/home/elle_bryson/Documents/MarketplaceBlockchain-Mallchain/blockchain_working}"
DRY_HOME="${DRY_HOME:-/home/elle_bryson/burn-dryrun}"
IDENTITY="${IDENTITY:-/tmp/burndry-identity.json}"
LOG="${DRY_HOME}/burndry.log"
PID_FILE="${DRY_HOME}/burndry.pid"

RPC_PORT=28657
API_PORT=1337

case "${1:-}" in
  build)
    (cd "${REPO}" && PATH=/usr/local/go/bin:${PATH} go build -o build/marketplaced-burn ./cmd/marketplaced)
    ;;
  prepare)
    (cd "${REPO}/backend" && node ../scripts/burn-dryrun-identity.js "${IDENTITY}")
    rm -rf "${DRY_HOME}"
    python3 "${REPO}/scripts/burn-dryrun-genesis.py" "${IDENTITY}" "${LIVE_HOME}" "${DRY_HOME}"
    # CometBFT refuses to sign from an absent last-sign-state file; -1/-1/0 is
    # what `init` writes for a genesis-height chain.
    mkdir -p "${DRY_HOME}/data"
    printf '{\n  "height": "-1",\n  "round": -1,\n  "step": 0,\n  "signature": null,\n  "sign_bytes": null\n}\n' \
      > "${DRY_HOME}/data/priv_validator_state.json"
    "${BIN}" comet show-address --home "${DRY_HOME}"
    ;;
  start)
    nohup "${BIN}" start --home "${DRY_HOME}" --minimum-gas-prices 0.01stake \
      > "${LOG}" 2>&1 &
    echo $! > "${PID_FILE}"
    echo "started pid $(cat "${PID_FILE}"), log ${LOG}"
    ;;
  stop)
    if [[ -f "${PID_FILE}" ]]; then
      kill "$(cat "${PID_FILE}")" 2>/dev/null || true
      rm -f "${PID_FILE}"
      echo "stopped"
    fi
    ;;
  status)
    curl -s "http://127.0.0.1:${RPC_PORT}/status" | python3 -c '
import json,sys
d=json.load(sys.stdin)["result"]
print("network", d["node_info"]["network"], "height", d["sync_info"]["latest_block_height"])'
    curl -s "http://127.0.0.1:${API_PORT}/cosmos/base/tendermint/v1beta1/node_info" >/dev/null \
      && echo "api ${API_PORT} up" || echo "api ${API_PORT} down"
    ;;
  *)
    echo "usage: $0 build|prepare|start|stop|status" >&2
    exit 2
    ;;
esac
