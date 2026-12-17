# Production Acceptance Matrix

**Last updated:** 2026-12-15 (supersedes the 2026-09-28 forensic snapshot)

This revision replaces a stale 2026-09-28 audit (height 38,605, MongoDB on 27017, "DNS pending", zero on-chain MLCNS) whose findings have been largely remediated since. Every row below is either **probed in this pass** or marked **not re-verified** — do not read code presence as a live pass.

---

## 1. Live stack snapshot (probed 2026-12-15)

| Component | Status | Evidence |
|-----------|--------|----------|
| Chain `mallchain-1` | PASS | `:26657/status` height **307,432**, network `mallchain-1`, moniker `AvastaIan`, block time current |
| Chain REST | LISTEN | `127.0.0.1:1317` |
| Chain gRPC (h2c) | LISTEN | `127.0.0.1:9099` (keep gRPC off `:9090` — collides with REST) |
| Backend API | PASS | `:4000/api/health` → `{"status":"ok"}`; pid cwd = repo `backend/`; log `/tmp/backend.log` |
| Explorer API | PASS | `:4100/health` → ok; pid cwd = repo `explorer/backend/` |
| Frontend (Vite dev) | PASS | `:5173/` → HTTP 200; pid cwd = repo `mallchain-os-v14/` |
| MongoDB | LISTEN | `127.0.0.1:27020` (live DB `marketplace`, replset `mallchain`) and stale `:27017` copy; dbpath `/home/elle_bryson/mongodb-data` |
| Redis | LISTEN | `:6379` (not independently PINGed in this pass) |
| Vault | NOT RUNNING | `:8200` not listening (expected since boot; unseal is an owner action) |

All three node processes are serving from this repository tree, not from an archived or stale copy.

---

## 2. Historical P0/P1 findings (2026-09-28 matrix)

Status is **not re-audited in this pass** unless stated. Refer to the corresponding test suites and commit history for current coverage.

| Old finding | Current note |
|-------------|--------------|
| C-1 unauthenticated wallet balance endpoint | Not re-probed here; wallet routes require auth in the current tree. |
| C-2 route parameter collisions | Not re-probed here; route files in `backend/src/routes/` were reorganized and covered by Jest route suites. |
| H-1 custom module gRPC-gateway 501s | Custom modules now served; wasm/MsgStoreCode and burn paths have since been deployed and exercised on the live chain (see chain/rotation logs in `docs/`). |
| H-2 `/api/edu/courses` 500 | Education courses/enrollment/progress/certificates implemented with backend tests. |
| H-3 missing marketplace listings endpoint | Marketplace catalogue routes and tests exist in `backend/src/routes/marketplace*.js`. |
| H-4 send/transfer failure | Send flow reworked; open KYC-unverified wallet send fault tracked in project memory. |
| H-5 frontend/backend route drift | Partially re-verified; frontend deploy parity (production bundle vs repo) remains owner-gated. |
| M-1 mallpoints balance "balance" param bug | Addressed in current routes; not re-probed here. |
| M-2 CSRF friction | Unchanged; logout/POSTs still require CSRF token. |
| M-4 HTML 404 responses | JSON 404 handling added in `backend/src/index.js`; spot-checked. |
| M-5/M-6 notification/rewards routes | Notifications pipeline wired (Brevo email, in-app socket, SMS/WhatsApp via Brevo config); provider status endpoint now reports real env configuration. |
| G-3 custom module queries 501 | Superseded by later chain work; re-verify with `:1317` before any release claim. |
| G-8 domain/DNS pending | Superseded: production frontend hosted on Cloudflare (apex) with API tunnel; see deployment docs. |
| G-10 zero MLCNS / zero module balances | Superseded: MLCNS supply, conversions, burns and governance have been exercised on the live chain. |

---

## 3. Open / owner-gated gaps (as of 2026-12-15)

These are not code-fixable in this repository alone or require an explicit owner action:

| Area | Blocker |
|------|---------|
| IBC / ICS-20 transfer | Osmosis relayer wallet unfunded; channel not yet opened |
| M-Pesa B2C payouts | Daraja B2C product/credentials not enabled (purchases work) |
| KYC/AML vendor screening | No live vendor; fails closed to manual review |
| Native mobile/desktop push | Needs FCM/APNs credentials + native shells |
| WhatsApp notifications | `BREVO_WHATSAPP_SENDER` unset; needs Brevo WhatsApp sender/template approval |
| Frontend production redeploy | Owner's Cloudflare login required |
| Chain binary changes (Go) | Rebuild + approved restart window required |
| Vault unseal | Owner custody action |
| Public inbound `26656` | No public VPS seed; behind CGNAT |
| Sub-minute chain liveness monitor | Implemented 2026-12-15: `backend/scripts/chain-liveness-monitor.js` + per-minute cron (read-only, transition-based superadmin mail; stall after 3 min unchanged height or 2 consecutive RPC failures) |

---

## Verification method

- Live probes were read-only (`curl`, `ss -ltnp`, `/proc/<pid>/cwd`).
- Code claims in this file refer to files in this repository; they do not assert production deployment unless explicitly stated.
- Re-run the probes in section 1 before treating this file as current on another date.
