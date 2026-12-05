#!/usr/bin/env bash
#
# emergency-frontend-host.sh — take the built frontend public without Namecheap.
#
# WHY THIS EXISTS
#   mallchain.network returns "Account Suspended" (LiteSpeed 302 →
#   /cgi-sys/suspendedpage.cgi) since 2026-11-14, so the site is down even though
#   the API, the chain and the bundle are healthy. Clearing it is an owner action
#   inside the Namecheap account. This script is the workaround that needs nobody:
#   cloudflared's account-less quick tunnel dials *out* to Cloudflare, so it works
#   from this machine despite the CGNAT/Starlink situation that makes inbound
#   ports impossible (see docs/user-guides and the validator-node distribution
#   notes), and the production bundle talks to https://api.mallchain.network,
#   which is already proxied through Cloudflare and healthy — so the bundle is
#   origin-independent and needs no rebuild to move hosts.
#
# PROVEN ON 2026-11-14 against this exact stack (index 200 with the production
# title, hashed entry asset 200, /api/health 200 through the tunnel):
#   public index: code=200 bytes=4343
#   public asset: code=200 bytes=60395   (/assets/index-D2ogjw5A.js)
#
# WHAT IT IS NOT
#   This is not a hosting replacement. The URL is random, changes on every run,
#   is not linked from anywhere, and has none of the zone's WAF or DNS controls.
#   Use it to demo, verify or hand someone a working link while the account is
#   suspended; tear it down when you are done (Ctrl-C does that). Do not put it in
#   marketing material or tell users to bookmark it.
#
#   It serves the SAME build that would go to Namecheap, so anything that would
#   ship is exposed here. Do not use it with a dev tree: the script refuses a
#   vite DEV index.html (see the /@vite check below), because a dev host would
#   also expose HMR, source paths and anything vite inlines from .env.
#
# USAGE
#   scripts/emergency-frontend-host.sh              # serve dist/ + print the URL
#   scripts/emergency-frontend-host.sh 5173         # only if that port is a built app
#   HOST_DIR=path/to/dist scripts/emergency-frontend-host.sh
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST_DIR="${HOST_DIR:-$ROOT/mallchain-os-v14/dist}"
HOST_PORT="${1:-4173}"
CF="${CLOUDFLARED_BIN:-$HOME/.local/bin/cloudflared}"
[[ -x "$CF" ]] || CF="$(command -v cloudflared || true)"

say() { printf '%s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

[[ -n "$CF" ]] || die "cloudflared not found (set CLOUDFLARED_BIN)"
[[ -f "$HOST_DIR/index.html" ]] || die "no built frontend at $HOST_DIR — run the production build first, or set HOST_DIR"
grep -qE '<title>[^<]*Mallchain' "$HOST_DIR/index.html" || die "$HOST_DIR/index.html does not look like the Mallchain build"
ss -ltn 2>/dev/null | grep -q ":$HOST_PORT " && die "port $HOST_PORT is already in use — pass a different port"

# Refuse anything that is not a static build. vite's dev server answers 200 for a
# path that has no guard against a foreign Host header — it returned "Blocked
# request. This host (...) is not allowed" through the tunnel, which is a safe
# failure, but a *permitted* dev host would also expose HMR, source paths and any
# .env that the dev server inlines. Only the built dist goes public.
if grep -qE 'src="/@vite|src="[^"]*\.tsx"' "$HOST_DIR/index.html"; then
  die "$HOST_DIR looks like a vite DEV index (references /@vite or .tsx). Point HOST_DIR at the built dist."
fi

say "Serving $HOST_DIR on 127.0.0.1:$HOST_PORT, then opening an account-less Cloudflare tunnel."
say "The URL is public and unlisted. Ctrl-C to tear both down."
# The gate has to hold for non-interactive runs too. An earlier version only
# asked when stdin was a terminal, which meant piping this script into a shell,
# or running it from cron or an agent, published the site with no confirmation at
# all. Now publishing non-interactively takes an explicit ACK=yes.
if [[ "${ACK:-}" != "yes" ]]; then
  if [[ -t 0 ]]; then
    read -r -p "Type 'publish' to continue: " REPLY
    [[ "$REPLY" == "publish" ]] || die "not published; nothing was started"
  else
    die "refusing to publish non-interactively. Re-run with ACK=yes if you really mean it."
  fi
fi

LOG="$(mktemp /tmp/emergency-frontend-host.XXXXXX.log)"
cleanup() {
  say ""
  say "Tearing down."
  [[ -n "${SPID:-}"  ]] && kill  "$SPID"  2>/dev/null || true
  [[ -n "${TPID:-}"  ]] && kill  "$TPID"  2>/dev/null || true
  sleep 1
  [[ -n "${SPID:-}"  ]] && kill -9 "$SPID"  2>/dev/null || true
  [[ -n "${TPID:-}"  ]] && kill -9 "$TPID"  2>/dev/null || true
  rm -f "$LOG"
}
trap cleanup EXIT INT TERM

python3 -m http.server "$HOST_PORT" --bind 127.0.0.1 --directory "$HOST_DIR" >/dev/null 2>&1 &
SPID=$!

"$CF" tunnel --no-autoupdate --url "http://127.0.0.1:$HOST_PORT" >"$LOG" 2>&1 &
TPID=$!

# Match the issued address, not the word "trycloudflare.com": cloudflared logs
# "Requesting new quick Tunnel on trycloudflare.com..." about a second before the
# box that contains the URL, and racing it yields an empty result.
if ! timeout 60 sh -c "until grep -qE 'https://[a-z0-9-]+\.trycloudflare\.com' '$LOG'; do sleep 1; done"; then
  say "cloudflared did not issue a URL. Its log:"
  tail -25 "$LOG"
  die "quick tunnel did not start (check that api.cloudflare.com:443 and QUIC egress are allowed)"
fi
URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOG" | head -1)"
sleep 2

CODE="$(curl -s -o /dev/null -m 25 -w '%{http_code}' "$URL/" || true)"
[[ "$CODE" == "200" ]] || die "the tunnel reached the edge but the app returned HTTP $CODE"

say ""
say "  PUBLIC URL   $URL"
say "  serving      $HOST_DIR"
say "  verified     index HTTP $CODE at $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
say ""
say "  Keep this terminal open; closing it (or Ctrl-C) takes the site down."

while kill -0 "$TPID" 2>/dev/null; do sleep 5; done
say "tunnel process exited; stopping."
