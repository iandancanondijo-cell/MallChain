#!/bin/bash
# One-shot compressed-RAM swap for this 8 GB box.
#
# This is the real performance lever on this machine: it runs with ~4.8 GB RAM
# hot and about 1.6 GB of swap already in use on the spinning root disk
# (2026-12-01). zram keeps swapped pages compressed in RAM instead of seeking
# on that HDD. It needs root, so it is NOT run by the health guard — execute it
# yourself once:
#
#     sudo bash scripts/enable-zram.sh
#
# Idempotent: re-running finds the existing device and changes nothing.
# Not persistent across reboots by design; to make it permanent, add this line
# to root's crontab (sudo crontab -e):
#     @reboot /bin/bash <repo>/scripts/enable-zram.sh
#
# Deliberately refuses to put swap on the USB sticks: they measured 20.3 MB/s
# (USB 2.0) against 102 MB/s on the internal disk, so that would slow the
# machine down and wear the sticks out.
set -euo pipefail

if [ "$(id -u)" != "0" ]; then
  echo "run with sudo: sudo bash $0" >&2
  exit 1
fi

SIZE=${SIZE:-4G}
modprobe zram

DEV=$(zramctl --find --size "$SIZE" 2>/dev/null) || DEV=""
if [ -z "$DEV" ]; then
  # A device may already exist and be usable.
  DEV=$(zramctl -n -o NAME | head -1)
fi
if [ -z "$DEV" ]; then
  echo "no zram device available" >&2
  exit 1
fi

DEV="/dev/${DEV##*/}"
if ! swapon --show | grep -q "$DEV"; then
  mkswap "$DEV" >/dev/null
  swapon --priority 100 "$DEV"
fi
swapon --show
zramctl
