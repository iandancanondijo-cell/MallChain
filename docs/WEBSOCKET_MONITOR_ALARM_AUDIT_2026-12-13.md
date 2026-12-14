# Monitor alarm audit — `api:websocket` (2026-12-13)

Status: **two alerts, no outage.** Nothing was restarted and no repair was applied.
The monitored path is healthy on replay, but the public leg has measurably less
headroom for new WebSocket handshakes than the backend does, and the probe has no
retry — so one transient is enough to mail both superadmins.

This file also carries a **correction** to what was first reported in channel.

## 1. What fired

| | |
|---|---|
| Reporter | `backend/scripts/stack-monitor.js` (observation only; never restarts) |
| Schedule | crontab `25 * * * *` from `backend/`, appended to `/tmp/stack-monitor.log` |
| State file | `/tmp/stack-monitor-state.json` |
| Target | `STACK_MONITOR_API` unset → default `https://api.mallchain.network`, so the probe walks Cloudflare → tunnel → `backend:4000` |
| Check | `GET /socket.io/?EIO=4&transport=websocket` with upgrade headers, `curl --http1.1 -m 6`, verdict = `%{http_code}`, success only on `101` |

Alarm sequence today (`/tmp/stack-monitor.log`, UTC):

- `11:25:14Z` — `FAIL api:websocket  upgrade → HTTP 000`, `status=DOWN checks=9 failed=1`, two
  `[Mallchain monitor] DOWN: api:websocket` emails sent (`enochbosire@…`, `iandancan@…`).
- `12:25Z` — pass HEALTHY, `recovered: api:websocket`, two "recovered" emails.
- `13:25Z` — pass HEALTHY.
- `14:25:15Z` — `FAIL api:websocket  upgrade → HTTP 000` again, two more DOWN emails.

Every other surface passed in the same passes that failed the websocket check:
`api:public` (REST over the *same* hostname) returned 200, `frontend:public`
returned 200, `backend:local`, `mongo:replset`, `redis`, `chain:rest`, the chain
sample and the burn-backlog probe were all green. `ALERT_REPEAT_HOURS` is at its
default 6, so no repeat alert was due — these were two independent transitions.

## 2. Correction to the first report

My first read of this alarm, in channel, said the upgrade was answered with
**HTTP 404** and inferred that the socket.io route was not mounted. **That was
wrong.** The recorded detail is `HTTP 000`, which in curl means *no HTTP response
was received at all* (timeout / connection / TLS failure) — not a status the
server produced. A 404 would have meant a missing route; `000` means the request
never completed. The route is in fact mounted and serving: see §3.

Recorded here so the 404 claim does not get repeated from memory.

## 3. Evidence (all re-measured during this audit, not inferred)

Backend was not involved:

- `node src/index.js` is pid **97426**, started `Sat Dec 12 20:00:10 2026` — no
  restart before, between or after the two alarms.
- `/tmp/backend.log` is continuous through both alarm minutes, including the
  guard's 15-second health beats (`14:25:02`, `14:25:05`, `14:25:07`, `14:25:20`),
  so the event loop was not stalled.
- Direct against the backend, `GET /socket.io/?EIO=4&transport=websocket` with
  upgrade headers returns **101**, including **12/12 under 12 parallel
  handshakes** (see §4).
- The five `level:50` entries in today's log are all pre-existing and unrelated:
  the AML placeholder-key pair (06:44Z), the `$expr` unverified-send 500 (06:56Z),
  two brevo `[object Object]` delivery failures. None near 11:25Z or 14:25Z.

Tunnel was not restarted:

- `systemctl status cloudflared` → active since **2026-12-12 16:38:05 EAT**, main
  pid **1921** unchanged, `tunnel run --token-file /etc/cloudflared/token`.

Rest of the stack, hourly passes bracketing each alarm
(`/tmp/health-guard-hourly.log`, all exit 0):

```
2026-12-13T11:05:02Z  OK chain (advancing: 280265 -> 280267) … 10/10 OK
2026-12-13T12:05:01Z  OK chain (advancing: 280936 -> 280938) … 10/10 OK
2026-12-13T14:05:01Z  OK chain (advancing: 282279 -> 282280) … 10/10 OK
```

Live replay of the exact probe command against the public hostname, during this
audit: **22/22 → 101**, `dns≈0.01s connect≈0.07s tls≈0.14s ttfb≈0.28s`. Each
success ends with `curl exit 28` — expected, the handshake leaves the socket
open, and the http code (not the exit status) is the verdict.

## 4. Reproduction: where the headroom actually is

Same command shape as the probe (`-m 6`), fired N ways at once from this box:

| Test | Public `api.mallchain.network` | Local `127.0.0.1:4000` |
|---|---|---|
| 1 handshake, repeated ×22 | 22 × `101` | — |
| Monitor's own burst shape (2 public HTTPS + 1 WS) ×10 | 10 × `101`, 0 failures | — |
| 4 parallel WS | 3 × `101`, **1 × `000`** | — |
| 6 parallel WS | 2 × `101`, **4 × `000`** | — |
| 12 parallel WS | 4 × `101`, **8 × `000`** | **12 × `101`, 0 failures** |

Reading:

1. The failure is **specific to the public leg**. Identical parallel load against
   the backend directly is clean, so this is not an application, route, or
   Node-side limit.
2. It is **concurrency-triggered**, not time-of-day: a single handshake has not
   failed once in 22 tries, while bursts of 4+ fail at 25–67 %.
3. The monitor's *own* concurrency does **not** explain the alarms — replicating
   its exact burst shape (REST + site + WS in parallel) gave 0 failures in 10
   runs. So the two `000`s came from load outside the monitor sharing this
   uplink/edge, not from the monitor tripping over itself.

## 5. What could not be proven

- **Tunnel-side view.** `journalctl -u cloudflared` returns "No entries" for this
  user (needs `adm`/`systemd-journal`, i.e. sudo, which was not run). Whether
  cloudflared logged stream-setup errors at `11:25:14Z` / `14:25:15Z` is unknown.
- **Cause of `000`.** `websocketProbe` uses
  `execFile('curl', …, (err, stdout) => …)` and reads only `stdout`'s
  `%{http_code}`. curl's stderr — which is what distinguishes exit 28 (timed out
  at 6s), 56 (recv failure/reset), 35 (TLS), 6 (DNS) — is discarded. A `000`
  therefore cannot be attributed after the fact, and cannot be recovered by
  replay since it did not persist.
- **No user impact either way.** No other probe, log line, or alarm moved at
  those minutes, and this box is the only client of the API over this uplink.

## 6. Design observations — owner's decisions, no code was changed

1. **`000` is scored as a failure, but it is a non-observation.** The probe
   reserves `ok:null` for "could not tell" and the script's own header says null
   is *never* alerted, "because a monitor that guesses causes worse downtime
   than the one it is watching". Its guard is `if (!code)` — and curl prints
   `000`, a non-empty string, when nothing responded. The one case that most
   deserves the UNKNOWN branch falls into FAIL instead.
2. **One attempt, six seconds, no debounce.** A single losing round-trip mails
   two superadmins. A retry-before-flip (or 2-of-3) keeps real detection and
   drops this class of alarm; today's two alerts cost four emails for zero
   outage.
3. **The state file lags up to an hour.** Recovery is only recorded on the next
   run, so `/tmp/stack-monitor-state.json` still reads
   `lastStatus: DOWN, api:websocket: "upgrade → HTTP 000"` (from `14:25:16Z`)
   even though the path has answered 22/22 since. The `15:25Z` pass will emit the
   "recovered" mail. Expect it; it is the correct order of events, not a
   regression.
4. **Header comment vs installed cron.** The file documents `*/10 * * * *`;
   crontab runs `25 * * * *`. Detection latency is therefore up to an hour,
   which is what makes point 3's lag visible.

## 7. Replay commands

```bash
# the monitor's own check, verbatim
curl -sS --http1.1 -m 6 -o /dev/null -w '%{http_code}\n' \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  'https://api.mallchain.network/socket.io/?EIO=4&transport=websocket'
# expect: 101 (and curl exit 28 — not a failure)

# backend directly, to separate the tunnel from the app
… 'http://127.0.0.1:4000/socket.io/?EIO=4&transport=websocket'

# state and alarm history
cat /tmp/stack-monitor-state.json; grep -n "api:websocket" /tmp/stack-monitor.log
```

## 8. Needs a human

- **Cloudflare dashboard** for `api.mallchain.network`: websocket/edge errors
  around `11:25Z` and `14:25Z` on 2026-12-13. Owner's login only.
- **`sudo journalctl -u cloudflared`** over those minutes, if the tunnel side is
  wanted. Not run here.
- **Decision on §6.1 / §6.2** (score `000` as UNKNOWN; retry before alerting).
  Both change monitor behaviour, so they are the owner's call — this watchdog
  does not modify application code.
