# Back-system access hardening — 2026-11-30

Scope: reduce the chance of an unauthorized outsider (or a local process) reaching
administrative or custody-bearing surface on this machine. Every item below was
re-checked live on 2026-11-30 after the changes, not carried over from an earlier
run.

## Changes applied

| # | Finding | Change | Evidence of effect |
| --- | --- | --- | --- |
| 1 | Redis listened on every interface with no password (`bind` unset), so anything on the LAN could read/write queues, sessions and caches | Redis is started with `--bind 127.0.0.1` and that flag is persisted in `START_ALL.sh` and `scripts/health-guard.sh` so a restart or watchdog heal does not reopen it | `ss -ltnp`: `127.0.0.1:6379`; `CONFIG GET bind` → `127.0.0.1`; `protected-mode yes`; 25 keys preserved across the restart |
| 2 | Superadmin credential documents were world-readable (`664`) | Both files set to `600` (owner-only) | `stat`: `600 elle_bryson:elle_bryson` on `docs/SUPERADMIN_CREDENTIALS_FIXED.md` and `docs/SUPERADMIN_LOGIN_WORKING.md` |
| 3 | A request from a foreign `Origin` returned `500 INTERNAL_ERROR` ("Not allowed by CORS"), making every bot probe look like a backend crash and returning a body that contradicted its own status | `getAllowedOrigins()` in `backend/src/config/index.js` now rejects with `403 cors_origin_denied`; the global error handler honours an explicitly exposed 4xx (`err.expose`) instead of flattening it to a generic 500 body. This also fixes the translated Daraja refusals in `routes/buy.js` / `routes/badge.js`, which previously reached clients as `400` + "Internal server error" | `curl -H 'Origin: https://evil.example' /api/health` → `403` `{"error":{"code":"cors_origin_denied",...}}`, no `Access-Control-Allow-Origin`; allowed origin → `200` with ACAO; no-Origin server-to-server → `200`. Suites: `cors-config`, `cors-integration` (rewritten from 500 to 403), new `exposedClientError`, `buyMpesaRoute`, `badgeRoutes`, `malformedIdResponds400` — 82 tests green |
| 4 | (Already in place, re-verified) admin and bootstrap surface refuses anonymous callers | No change needed | `/api/admin/users` → `401`; `/api/admin/platform/audit-chain` → `401`; `/api/auth/bootstrap-superadmin` → `404` (fails closed when `BOOTSTRAP_SECRET_FILE` is not configured) |

`backend/.env` and the Vault custody directory were also checked: `.env` is `600`;
`~/mallchain-vault-custody` is `700` with every unseal key at `600`. The two
`mallchain-wallet-*.txt` files in `~/Downloads` are 45-word mnemonic-shaped files,
already `600`, and were not opened.

## Verified listening surface (2026-11-30)

| Port | Process | Bind |
| --- | --- | --- |
| 5173 | Vite dev server | `127.0.0.1` |
| 4000 | backend | `*` (all interfaces) |
| 6379 | Redis | `127.0.0.1` |
| 27020 | mongod (replica set `mallchain`) | `127.0.0.1` |
| 26657 / 1317 | marketplaced RPC / REST | `127.0.0.1` |

## Residual risks (not changed — each needs an owner decision)

1. **Production is served with `NODE_ENV=development`.** The public host
   (`api.mallchain.network`) reaches this backend over the tunnel, so production
   traffic currently runs with dev-mode behaviour: the loopback-origin CORS
   allowance and non-secure cookies. Flipping `NODE_ENV=production` is not a
   one-line change — startup then *requires* `VAULT_ADDR`/`VAULT_TOKEN` and
   `PAYMENT_WEBHOOK_SECRET`, and Vault boots sealed, so the backend would fail to
   start until a human unseals it. Do this deliberately, with the unseal step
   scheduled.
2. **The backend binds `*:4000`.** The Cloudflare tunnel needs it to be reachable
   locally; on an untrusted LAN that also means it is reachable from the LAN.
   Prefer a host firewall rule over rebinding, which would break the tunnel.
3. **Redis still has no `requirepass`.** Loopback-only is the control. Adding a
   password requires every worker/queue consumer to read `REDIS_PASSWORD` in the
   same change; do it as one coordinated edit.
4. **Credential material in `~/Downloads`** (two mnemonic-shaped files, an access
   keys CSV) is owner-only but sits in a directory that browsers and other tools
   treat as a drop zone. Move it into the `700` custody directory or a password
   manager, or delete it once the wallets are re-secured elsewhere.
