#!/bin/bash
# Rotating local backup of the live data stores onto the SanDisk USB stick.
#
# Why a USB stick: it is the only healthy removable media on this PC. It is NOT
# a performance device — measured 20.3 MB/s write over USB 2.0 (480M link)
# against 102 MB/s on the internal SATA disk (2026-12-01), so putting swap,
# caches or databases on it would slow the machine down. Its job is durability:
# an off-spindle copy that survives a root-disk failure.
#
# Cron-friendly: exits 0 silently when the stick is not plugged in, so booting
# or working without it never produces noise.
set -u

DEST=${DEST:-/media/elle_bryson/CAEF-6524/mallchain-backups}
KEEP=${KEEP:-7}
REPO=$(cd "$(dirname "$0")/.." && pwd)
stamp=$(date +%Y%m%d_%H%M)

[ -d "$(dirname "$DEST")" ] || exit 0
mkdir -p "$DEST" 2>/dev/null || exit 0
[ -w "$DEST" ] || exit 0

# MongoDB (replica set on :27020) — gzip archive, one file.
mongodump --port 27020 --db marketplace --gzip \
          --archive="$DEST/marketplace_$stamp.archive.gz" --quiet \
  >> /tmp/backup-flash.log 2>&1 || echo "WARN mongodump failed ($stamp)"

# Explorer PostgreSQL (mallscan) — plain SQL, gzip.
ENVF="$REPO/explorer/backend/.env"
DB_NAME=$(grep -E '^DB_NAME=' "$ENVF" 2>/dev/null | cut -d= -f2- | tr -d '"' | tr -d "'")
DB_USER=$(grep -E '^DB_USER=' "$ENVF" 2>/dev/null | cut -d= -f2- | tr -d '"' | tr -d "'")
DB_PASS=$(grep -E '^DB_PASSWORD=' "$ENVF" 2>/dev/null | cut -d= -f2- | tr -d '"' | tr -d "'")
DB_HOST=$(grep -E '^DB_HOST=' "$ENVF" 2>/dev/null | cut -d= -f2- | tr -d '"' | tr -d "'")
DB_PORT=$(grep -E '^DB_PORT=' "$ENVF" 2>/dev/null | cut -d= -f2- | tr -d '"' | tr -d "'")
PGPASSWORD=${DB_PASS:-postgres} pg_dump -h "${DB_HOST:-localhost}" -p "${DB_PORT:-5432}" \
          -U "${DB_USER:-postgres}" "${DB_NAME:-mallscan}" 2>> /tmp/backup-flash.log \
  | gzip > "$DEST/mallscan_$stamp.sql.gz" \
  || echo "WARN pg_dump failed ($stamp)"

# Chain config only — NEVER priv_validator_key.json/node_key.json/priv keys.
tar -czf "$DEST/chain-config_$stamp.tar.gz" -C "$REPO/blockchain_working" \
    config/genesis.json config/app.toml config/config.toml 2>> /tmp/backup-flash.log

# Rotate: keep the newest $KEEP of each series.
for prefix in marketplace_ mallscan_ chain-config_; do
  ls -1t "$DEST/$prefix"* 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r old; do
    rm -f "$old"
  done
done

echo "backup $stamp -> $DEST ($(du -sh "$DEST" 2>/dev/null | cut -f1))"
