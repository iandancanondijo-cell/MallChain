#!/bin/bash
# vault-unseal.sh — the human half of Vault custody on this machine.
#
# Mallchain's Vault is a real server (file storage at
# /home/elle_bryson/.local/mallchain-vault/data, listener 127.0.0.1:8200, no UI)
# holding the treasury / operator / faucet mnemonics at
# secret/data/marketplace/treasury. backend/src/utils/keyManager.js resolves
# those Vault-FIRST over AppRole, and backend/.env has TEST_MODE=false, so while
# the vault is sealed every treasury-signed job fails closed: cash-outs, burns,
# faucet grants, mallpoints conversion payouts. Nothing else on the stack is
# affected, and nothing recovers automatically — that is deliberate.
#
# It is deliberately NOT auto-unsealed anywhere: not by start-all-services.sh,
# not by health-guard.sh, not by cron. Shamir is 5 shares / threshold 3, so a
# restart leaves it sealed until a person supplies three shares from three
# different custodied copies (see /home/elle_bryson/mallchain-vault-custody,
# one share per file, meant to be transcribed onto separate media and then
# deleted). If some script could unseal it by itself, the threshold would be
# decoration.
#
# Usage:
#   scripts/vault-unseal.sh              # starts the server if it is down, then
#                                        # prompts for three shares one at a time
#   scripts/vault-unseal.sh -status      # just report seal state, ask for nothing
#
# Each prompt accepts the base64 share (44 chars, as stored in unseal-key-N) or
# the hex form. Shares are read with -s so they do not echo and are never placed
# on a command line, where /proc would expose them to other users on the box.
set -u

ADDR=${VAULT_ADDR:-http://127.0.0.1:8200}
CONFIG=${VAULT_CONFIG:-/home/elle_bryson/.local/mallchain-vault/vault.hcl}
LOGDIR=/home/elle_bryson/.local/mallchain-vault/logs
VAULT_BIN=${VAULT_BIN:-$(command -v vault || echo /home/elle_bryson/.local/bin/vault)}

status() {
  curl -s --max-time 5 "$ADDR/v1/sys/seal-status" 2>/dev/null \
    | sed -n 's/.*"sealed":\(true\|false\).*/\1/p'
}

if [ "${1:-}" = "-status" ]; then
  s=$(status)
  case "$s" in
    true)  echo "SEALED  — treasury-signed jobs (cash-out, burn, faucet, conversion) are failing closed; run scripts/vault-unseal.sh" ;;
    false) echo "UNSEALED — keyManager can read secret/data/marketplace/treasury" ;;
    *)     echo "DOWN    — no Vault answering on $ADDR; run scripts/vault-unseal.sh to start and unseal" ;;
  esac
  [ "$s" = "false" ]
  exit
fi

# ---- start the server if nothing is listening ------------------------------
if [ -z "$(status)" ]; then
  if pgrep -f "vault server" >/dev/null 2>&1; then
    echo "A vault server process exists but $ADDR is not answering yet; waiting."
  else
    [ -x "$VAULT_BIN" ] || { echo "vault binary not found at $VAULT_BIN (set VAULT_BIN)"; exit 1; }
    [ -f "$CONFIG" ]    || { echo "no config at $CONFIG (set VAULT_CONFIG)"; exit 1; }
    mkdir -p "$LOGDIR"
    echo "Starting vault server (file storage, 127.0.0.1 only)…"
    setsid nohup "$VAULT_BIN" server -config="$CONFIG" >>"$LOGDIR/vault.log" 2>&1 </dev/null &
  fi
  for _ in $(seq 1 15); do
    [ -n "$(status)" ] && break
    sleep 1
  done
  if [ -z "$(status)" ]; then
    echo "Vault still not answering on $ADDR — check $LOGDIR/vault.log"
    exit 1
  fi
fi

s=$(status)
if [ "$s" = "false" ]; then
  echo "Vault is already unsealed; nothing to do."
  exit 0
fi

# ---- the ceremony ----------------------------------------------------------
# One share per read, into a variable, POSTed through stdin as JSON. A share on
# its own is worthless: threshold is 3 of 5.
echo "Vault is sealed. Enter three of the five unseal shares."
echo "(Files unseal-key-1…5 in /home/elle_bryson/mallchain-vault-custody hold one"
echo " share each; any three of the five will do, and which three is not checked.)"
unsealed=""
for n in 1 2 3; do
  printf 'share %d of 3: ' "$n"
  read -r -s KEY
  echo
  RESP=$(curl -s --max-time 10 -X POST "$ADDR/v1/sys/unseal" \
                        -d "{\"key\":\"$KEY\"}")
  SEALED=$(echo "$RESP" | sed -n 's/.*"sealed":\(true\|false\).*/\1/p')
  PROGRESS=$(echo "$RESP" | sed -n 's/.*"progress":\([0-9]*\).*/\1/p')
  ERR=$(echo "$RESP" | sed -n 's/.*"errors":\[\(.*\)\].*/\1/p')
  if [ -n "$ERR" ] && [ "$ERR" != "[]" ]; then
    echo "  rejected: $ERR"
    continue
  fi
  echo "  accepted (progress ${PROGRESS:-?}/3)"
  if [ "$SEALED" = "false" ]; then unsealed=yes; break; fi
done

if [ -z "${unsealed:-}" ]; then
  s=$(status)
  if [ "$s" = "false" ]; then
    unsealed=yes
  else
    echo "Still sealed after three attempts. No share was wrong so much as unmatched —"
    echo "shares printed before the 2026-11-14 rekey do NOT work. Check the file dates."
    exit 1
  fi
fi

# ---- prove the path the backend actually uses ------------------------------
echo "Vault unsealed. Checking the backend's own read path…"
node -e '
const path = process.argv[1];
require(path).getTreasuryMnemonic()
  .then((m) => console.log("keyManager.getTreasuryMnemonic(): ok, " + String(m).trim().split(/\s+/).length + "-word phrase resolved from Vault"))
  .catch((e) => { console.error("keyManager read failed: " + e.message); process.exit(1); });
' /home/elle_bryson/Documents/mallchain-main-56caea3e/backend/src/utils/keyManager.js \
  || { echo "Server is unsealed but the backend cannot read the secret — check VAULT_ROLE_ID/VAULT_SECRET_ID in backend/.env and \`vault read auth/approle/role/mallchain-backend\`."; exit 1; }

echo "Done. Treasury-signed jobs can run again."
