# Mallchain full-stack verification — 2026-11-28

## Outcome

The local Mallchain stack was brought up and verified. Core service health, the live read-only API sweep, regression suites, production frontend build, and browser activity sweep all passed.

This is not a production all-clear. Vault remains intentionally sealed, the running chain binary does not expose the new activity-position ledger, parity therefore remains `unverified`, and no financial transaction was broadcast during this verification.

## Scope and safety boundaries

The verification covered service startup, health, chain progress, public and authenticated reads, marketplace catalog/detail/shop/media, account order history, admin parity and flow-sync views, economy and explorer pages, browser errors, responsive layout, and the relevant Go/backend/frontend regression suites.

No escrow purchase, order transition, dispute release, deposit, withdrawal, swap, burn, Vault unseal, or other financial write was performed. The mandatory age gate was observed but not bypassed. No application code, credentials, Git history, or production configuration was changed for this report.

## Services running at completion

| Service | Address / process | Result |
|---|---|---|
| Application MongoDB | `127.0.0.1:27020`, replica set `mallchain`, PID 80807 | PRIMARY; persistent dbpath `/home/elle_bryson/mongodb-data` |
| Redis | `127.0.0.1:6379`, PID 80934 | `PONG` |
| Backend | `http://localhost:4000`, PID 80941 | liveness, readiness, and health all HTTP 200; background workers started |
| Chain RPC | `http://localhost:26657`, PID 80943 | HTTP 200; height 79,526; `catching_up: false` |
| Chain data | `/home/elle_bryson/Documents/MarketplaceBlockchain-Mallchain/blockchain_working` | Running the configured legacy binary |
| Frontend Vite | `http://localhost:5173`, PID 81058 | HTTP 200 |
| Explorer API | `http://127.0.0.1:4100`, PID 81034 | `/health` HTTP 200 |
| Explorer indexer | PID 81324 | Running; reached block 79,518 while the chain was at 79,526 |
| Vault | `127.0.0.1:8200`, PID 81050 | Running and sealed, version 1.17.2 |
| Cloudflared | PID 15128 | Active; public API health returned HTTP 200 when DNS was pinned to either resolved Cloudflare address |

`start-all-services.sh` started MongoDB, Redis, backend, and chain. Vite, explorer API/indexer, and Vault are outside that script and were already running or started separately. Cloudflared and the unrelated root MongoDB on port 27017 were not modified.

The explorer indexer initially emitted to its default port 5000. It was restarted with `EXPLORER_EMIT_API_URL=http://127.0.0.1:4100/internal/emit`; indexing then progressed normally.

## Automated verification results

| Check | Result | Evidence |
|---|---|---|
| Stack smoke script | 5/5 passed | `/tmp/mallchain-smoke-test` run output; backend live/ready/health, chain RPC, frontend assets |
| Live API activity sweep | 37 requests, 37 expected statuses, 0 failures | `/tmp/mallchain-live-activity-20261128.json` |
| Browser activity sweep | 24/24 checks passed, 0 failures | `/tmp/mallchain-browser-smoke-20261128.json` |
| Backend Jest | 150/150 suites; 1,728/1,728 tests; 386.204 s | `/tmp/mallchain-backend-live-regression-20261128.log` |
| Frontend Vitest | 114 files passed, 1 skipped; 1,977 tests passed, 8 skipped, 8 todo; 94.05 s | `/tmp/mallchain-frontend-live-regression-20261128.log` |
| Frontend typecheck and production build | TypeScript passed; 2,916 modules transformed; built in 36.61 s | `/tmp/mallchain-frontend-live-build-20261128.log` |
| Go `x/mlcoin/keeper` | Passed | `/tmp/mallchain-go-live-regression-20261128.log` |
| Go `x/mlcoin/types` | Passed | `/tmp/mallchain-go-live-regression-20261128.log` |
| Go `x/mlcoin/module`, `x/mlcoin/simulation` | No test files | `/tmp/mallchain-go-live-regression-20261128.log` |

The frontend build still emits large-chunk warnings. The Go result covers the listed `x/mlcoin` packages, not an assertion that every Go package in the repository has tests.

## Live activity checks

### Authentication and access control

- Real browser login succeeded and landed on the superadmin dashboard.
- The `auth_token` session cookie was present and `httpOnly`.
- Anonymous admin and contracts requests were rejected as expected.
- Authenticated profile, compliance, own-order, dashboard, treasury, audit, parity, and flow-sync reads succeeded.
- The account Orders panel rendered the honest empty state because this account has no live orders.
- The age-verification gate was present and enforced.

### Marketplace

- Public catalog, listing detail, seller shop, and product media reads succeeded.
- The active listing was `Nairobi Roast Coffee — 500g` from Safari Beans Co., priced at 29.99 MALL, SKU `NC-500G-2026`.
- Both uploaded PNG product images decoded in the browser.
- Seller identity, shop details, stock, and full product facts were visible.
- Mobile marketplace width was 390 px with no horizontal overflow.
- Live order counts were zero for `processing`, `shipped`, `transit`, `disputed`, `delivered`, and `cancelled`; no live disputed order existed to exercise in the browser.

### Economy, treasury, audit, and synchronization

- Economy data reported `basis: "chain"`, current month 1, monthly cap 250,000 MLCNS, daily limit 100,000 MLCNS, circulating supply 4,500,000 MLCNS, total supply 670,000,000 MLCNS, and emitted total 0.
- The API correctly exposed `capsDisagree: true`; the running binary's stored caps disagree with the corrected schedule.
- Treasury pool inflow was KES 342: KES 62 from MLCNS purchases plus KES 280 from Mallpoints, with badge purchases excluded. Paid out was KES 0, reserve floor KES 68.4, drawable KES 273.6, and the 72-hour payment ceiling configured.
- The audit chain verified as valid with 20 entries and five confirmed on-chain anchors; no divergence or anchor mismatch was reported.
- All five flow-sync components were registered and resident in the current process, with zero open incidents.
- The latest parity verdict was `unverified`, with chain state unavailable. The admin UI explicitly said the chain state was unreadable rather than claiming the system was balanced.

### Public pages and browser quality

Landing, marketplace, listing detail, seller shop, Terms, Privacy, Tokenomics, Documentation, Security & Disclosure, Economy, Explorer, and Admin Platform pages were exercised. The final browser sweep recorded no uncaught page errors, no console errors, and no HTTP 5xx responses.

Screenshots are under `/tmp/mallchain-ui-*-20261128.png`, including marketplace desktop/mobile, listing detail, seller shop, public documents, orders, economy, explorer, and Admin Platform.

## Known limitations and follow-ups

1. Vault is sealed by design. Treasury jobs that require unsealing cannot be exercised until the owner supplies the required unseal shares.
2. The running chain binary predates the new on-chain activity-position ledger. Parity is correctly `unverified`; this run cannot prove chain/backend supply agreement.
3. The running chain reports emission caps that disagree with the corrected schedule. The API surfaces this mismatch instead of hiding it.
4. The explorer validator metrics tracker repeatedly receives HTTP 404 from `/signing_infos`. Indexing continues and caught up, but signing-info-derived metrics are incomplete. The warning appeared 3,443 times in the captured indexer log.
5. MongoDB emitted duplicate-index and slow-query warnings, including some `MarketPriceSample.updateOne` calls over two seconds. No health check failed, but query performance deserves follow-up.
6. Ordinary DNS resolution for `api.mallchain.network` was intermittent during the final probe. `getent` resolved Cloudflare addresses, and health returned `{"status":"ok"}` through both addresses using `curl --resolve`; this points to local DNS flakiness rather than a tunnel outage.
7. Chain REST `/status` returning 501 and explorer `/api/explorer/latest` returning 404 were invalid probe paths, not service outages. Chain RPC `/status`, explorer `/health`, and the backend explorer proxy are the valid checks.
8. No live financial activity was created. Marketplace order/dispute states, payments, burns, swaps, deposits, and withdrawals were covered only by existing automated tests and read-only UI/API checks in this run.

## Conclusion

Local stack status: **passed with the limitations above**.

Regression status: **passed for the executed suites**.

Production readiness: **not established by this run**, principally because Vault is sealed, the deployed chain binary lacks the new position ledger, parity is unverified, and live financial writes were intentionally excluded.
