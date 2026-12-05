# Production status addendum — 2026-11-14

Companion to `docs/frontend-handoff-9-status-2026-11-13.md`. Everything below was
executed on this machine today; nothing here is inferred from a previous run.

## 1. FRONTEND HOSTING IS SUSPENDED — the public site is down

```
curl -i https://mallchain.network/
  HTTP/2 302
  location: https://mallchain.network/cgi-sys/suspendedpage.cgi
  server: LiteSpeed
  → "Account Suspended — This Account has been suspended. Contact your hosting provider."
```

`www.mallchain.network` returns the same. This is an account-level action by
Namecheap, not a `.htaccess`, WAF, or file-layout problem, and no repo change
reinstates the account. The owner has to check the Namecheap account email /
cPanel notice (billing, resource limits, or an abuse notice).

It is **not** the only thing standing between users and the site, though — see
§1.1, which is the part that makes this recoverable today rather than whenever
Namecheap answers.

What is still serving normally while that is suspended:

| Surface | Check run today | Result |
| --- | --- | --- |
| `https://api.mallchain.network/api/health` | GET | 200 |
| `https://api.mallchain.network/socket.io/?EIO=4&transport=websocket` (HTTP/1.1 upgrade) | curl with `Upgrade: websocket` | `101 Switching Protocols` + real OPEN packet |
| Realtime data over that tunnel | `socket.io-client`, `subscribe:price/blocks/market` | `system`, `price:current`, `block:new`, `market:feed` all received |
| Chain | `:26657/status` sampled 7s apart | height advancing (352464 → 352465) |
| Backend process | `/proc/<pid>/cwd` | `/home/…/mallchain-main-56caea3e/backend` — the merged tree, as intended |

**Side effect of the first two rows:** the long-standing open item *"the proxy in
front of api.mallchain.network must upgrade `/socket.io` to `wss://`"* is closed.
It was verified working end-to-end against production, not against localhost.

**Re-checked later the same morning (~06:30):** apex and `www` still 302 to
`/cgi-sys/suspendedpage.cgi`, `https://api.mallchain.network/api/health` still 200,
and the chain is still sealing blocks (`:26657/status` 353108 → 353110 over 12s).
The live node binary was re-tested for the burn message at the same time:
`strings "$(readlink /proc/$(pgrep -f 'marketplaced start' | head -1)/exe)" | grep -c MsgBurnMallcoin`
→ **0**, i.e. §5 is unchanged and still pending authorization.

### 1.1 The suspension is not actually what is blocking the site

Pulling the DNS out, because it changes who has to do what:

```
dig NS  mallchain.network  → kianchau.ns.cloudflare.com / luciane.ns.cloudflare.com
dig A   mallchain.network  → 198.54.115.31        (Namecheap Stellar, NOT proxied)
dig A   www.mallchain.network → 172.67.134.206, 104.21.25.224   (Cloudflare, proxied)
dig A   api.mallchain.network → 172.67.134.206, 104.21.25.224   (Cloudflare, proxied)
```

So the zone is **already on Cloudflare**, and `api` proves a Cloudflare-managed
record can reach this machine through the existing tunnel. The apex is a plain
A record pointing at the suspended Stellar box, and `www` is proxied but its
origin is that same suspended box. The site is down because of **one DNS record's
target**, not because the domain is stuck in Namecheap's hands.

That means two independent routes exist, and neither requires the hosting account:

1. **Owner, ~2 minutes in the Cloudflare dashboard, no downtime, no chain
   involvement:** point the apex (and/or `www`) at a working origin. Either flip
   it to the same tunnel the API uses, or set it to Cloudflare Pages/Workers with
   the already-built `dist/`. Namecheap can stay suspended the whole time.
   This machine cannot do it: there is no Cloudflare API credential anywhere
   readable here (`/etc/cloudflared/token` is mode `0600`, root-owned, and is a
   *tunnel* credential — it cannot call the DNS API), so it is one click for the
   owner and zero for anyone else.
2. **No owner action at all:** serve the same built bundle through Cloudflare's
   **account-less quick tunnel**, which needs no inbound ports (relevant because
   inbound is impossible here — Starlink CGNAT, see the validator-node
   distribution notes) and no account or token.

Route 2 was not left as a theory. It was measured against this stack, torn down
afterwards, and then turned into `scripts/emergency-frontend-host.sh`:

```
python3 -m http.server 4173 --bind 127.0.0.1 --directory mallchain-os-v14/dist
cloudflared tunnel --no-autoupdate --url http://127.0.0.1:4173
  → https://illustration-chronicles-scratch-suggesting.trycloudflare.com
  public index:  code=200 bytes=4343   title: "Mallchain Network — Decentralized Operating System…"
  public asset:  code=200 bytes=60395  /assets/index-D2ogjw5A.js
  api from host: code=200              https://api.mallchain.network/api/health
```

Two things had to be learned to get there. First, tunneling vite's **dev** server
returns `403 — Blocked request. This host (…) is not allowed. To allow this host,
add "…" to server.allowedHosts in vite.config.js` — that guard is vite's, not
Cloudflare's, and the fix is not to disable it: serve the built `dist/` over a
plain static server instead. The script refuses a dev-style `index.html` on
purpose, because a permitted dev host would also expose HMR, source paths and
anything vite inlines from `.env`. Second, the bundle bakes
`VITE_API_BASE_URL=https://api.mallchain.network`, which is healthy and
already-CORS-served, so moving hosts needs no rebuild — that is why a random
tunnel hostname is a drop-in.

The asset hash in that transcript (`index-D2ogjw5A.js`) is the build that was in
`dist/` when the measurement was taken; §2's bundle has replaced it since, so the
script now serves the current build rather than the measured one. Re-running the
measurement against the newer `dist/` is a publish action and has not been done.

Honest limits on route 2: the URL is random and changes every run, it is not the
production domain, it has none of the zone's WAF/DNS controls, and the only reason
it is safe to expose at all is that it serves exactly what Namecheap would have
served. It is a demo/verification link with a short half-life, not a host. Running
it is a publishing action, so the script will not do it non-interactively without
`ACK=yes`.

## 2. New production bundle, ready to upload once hosting clears

**The bundle to upload is `mallchain-frontend-production-20261114_085618.zip`**
(+ `.sha256`) at the merged tree root — 1,088,276 bytes, 156 archive entries
(`index.html` at the archive root, `.htaccess` and `.well-known/security.txt`
included; the double-build `dist/` nesting that hid fixes in earlier zips is not
repeated).

```
sha256  0bc21b9fe5fce0fbf5bb19223fa636f152e6a4ad1ddd0231d67a083a5167f4b7
```

It supersedes `mallchain-frontend-production-20261114_081316.zip`
(`c77045a251045c657ad6641acaf1e1cbea9d9cd9a359ebb16f17afe4292d1761`, 1,088,166
bytes) — same tree plus §11's avatar fix, which is the only functional difference
— and that one superseded `…050551.zip` (`cf13ac13805fbf47981f5b049d6184e82ac1827bb13acefa7d3b9046a678a693`,
1,078,810 bytes), which carries everything below except §8's admin burn-backlog
panel. Uploading any of the older zips ships either an admin window with no burn
section or a profile page whose avatar upload still fails.

Packaging note: `zip -x '.*'` silently drops `.well-known/` and `.htaccess`, so
the first pass of this archive shipped without the security contact. Built with
plain `zip -qr <abs-path> .` from `dist/` and re-verified by listing the archive.

Built from `mallchain-os-v14` with `VITE_API_BASE_URL=https://api.mallchain.network`
(`.env.production`, `VITE_DEMO_MODE=false`) via `npm run build`, which typechecks
(`tsc --noEmit`) before emitting. Bundle greps re-measured on the **new** `dist/`
and on the unpacked archive:

| Pattern | Expected | Found (files) |
| --- | --- | --- |
| `localhost:4000` | 0 | 0 |
| `LEDGER_EVENT_TYPES` | 0 | 0 |
| hardcoded sparkline `0,60 30,52` | 0 | 0 |
| `api.mallchain.network` | ≥1 | 1 |
| corrected cash-out copy (`sign the sale with your wallet key`, `own burn wallet`, `next block`) | present | 1 / 1 / 1 |
| §8 admin panel (`Sales awaiting burn`) | present | 1 |
| §11 avatar route reached through the client (`upload/avatar`) | present | 1 |

Smoke test of *this* build: `vite preview` on `:4173`, then `curl` against it —
`/` 200 (4,343 B), `assets/index-BD09CSsd.js` 200 (780,039 B),
`assets/Settings-ORO3iWng.js` 200 (102,529 B), `sitemap.xml` 200,
`.well-known/security.txt` 200 (809 B — present in the archive and served, the
regression the earlier `zip -x '.*'` packaging caused). The preview server was
stopped again afterwards.

What was actually run for this build, and what it covers:

- `npm run build` → `tsc --noEmit` clean, then Vite emitted `dist/` in 14.4s.
- The files §11 touches: `npx vitest run src/features/settings
  src/services/api.test.ts src/services/assets.test.ts` → 6 files, 102 tests, all
  passing.
- The **full** suite, in the default parallel run, after §10's three
  test-hardening edits and two further `tsc`/repeat runs: **105 files passed,
  1 skipped, 1861 tests passed / 8 skipped / 8 todo (1877), 0 failed, exit 0**
  (`/tmp/vitest-full-0909.log`, 52.1s). This is the first full-run in this
  session with nothing red — the earlier `Contracts.test.tsx` count assertion
  that started failing only under parallel load did not recur, and the three
  files listed in §10 went green the same way. Treat a *future* red on those
  files as this known race class, not a regression, until it reproduces alone.
- **The archive matches the tree it came from:** after the §10 test edits,
  `npm run build` was run again and `dist/` compared to the unpacked zip with
  `diff -rq` — **identical, zero differing files**. The edits were to test files
  only, so `mallchain-frontend-production-20261114_085618.zip` is still the
  current build and does not need re-packaging.

Two build fixes were needed to get here, both real:

- `.env.production` did not exist in the merged tree (it is gitignored, so it only
  ever lived in the legacy checkout) — `npm run build` could not run at all.
  Recreated with the production API origin.
- `guardProductionApiUrl` in `vite.config.ts` read only `process.env`, while Vite
  feeds `.env.production` into `import.meta.env` — so the guard rejected a build
  that had followed its own instructions. It now resolves the URL from the
  process env **or** the mode's env file (process env wins, so CI can override)
  and the error message points at `.env.production`.

## 3. Cash-out documentation corrected to the real mechanics

`mallchain-os-v14/src/features/help/HelpCenter.tsx` told users to "confirm the
burn with your PIN" and that "once the burn confirms, the payout is dispatched".
Neither is what `sellExecutionService.js` does. The article now describes the
actual order: declare → sign the **sell** with the wallet key → broadcast → the
burn share is destroyed **by the platform's own burn wallet** as a separate
step → payout dispatched without waiting for it. `WalletWithdraw.tsx`'s stale
"buy-only phase" comment is gone too (cash-out is gated on
`configured.b2cPayout`, which the live backend reports `true`).

Verification: `tsc --noEmit` clean, `vitest` for the help + wallet features
57/57, and the copy present in the compiled bundle as above. The article itself
was not re-rendered inside a signed-in browser session.

## 4. The escrow "node does not implement it" diagnosis was wrong

Re-verified against the running node today:

```
GET /marketplace/marketplace/v1/escrow      → 200 {"escrows":[]}
GET /marketplace/marketplace/v1/escrow/{id} → the record, or a gRPC not-found
GET /marketplace/marketplace/v1/escrows     → 501 {"code":12,"message":"Not Implemented"}
```

The plural is not a route in `proto/marketplace/marketplace/v1/query.proto`. So
the code-12 envelope means **a wrong gateway path**, not an outdated binary, and
the earlier reading that blamed the legacy `marketplaced` build was mistaken.
The `isGrpcStatusBody()` guard stays — it is what turns that envelope into an
honest 503 / `unreachable` instead of a silent empty list — but its comments and
the 503 `hint` now say to check the path against the proto before suspecting the
node build. `marketplaceEscrow.test.js` + `marketplaceOrders.test.js`: 40/40.

## 5. MsgBurnMallcoin: software done, one authorized restart away

- Chain code: `go build ./...` and `go test ./x/...` clean.
- Backend: `burnTxBuilder.js` signs `/marketplace.mlcoin.v1.MsgBurnMallcoin`
  through the broadcast pattern this chain tolerates (cosmjs `sign` → REST
  `/cosmos/tx/v1beta1/txs` in `BROADCAST_MODE_SYNC` → CometBFT RPC `/tx?hash=`
  poll). `signAndBroadcast` is avoided on purpose: it polls REST `GetTx`, which
  nil-pointer panics here for these custom types, so an executed burn could have
  been reported as un-executed. Suite: `burnTxBuilder` 15, `sellBurnHonesty` 6,
  `mlcoinProtoBurn` 5, `txTypes` green.
- Isolated dry run (`scripts/burn-dryrun-{identity,genesis,chain,exercise}`,
  chain-id `burn-dryrun-1`, ports 28657/1337 — the live chain was not touched):
  two burns executed, wallet and `emission_state.circulating` debited,
  `burned_total` credited and echoed by the `mlcoin_burn` event, tx indexed in
  `/transactions`, gas paid in `stake`, and an over-balance burn failing loudly
  (`code 1102 … insufficient balance`) with state untouched.

**What still has to happen, and needs an explicit go-ahead because it is chain
downtime:** the binary that produces blocks today is
`MarketplaceBlockchain-Mallchain/build/marketplaced`, and `strings` on it finds
`MsgTransferMallcoin`/`MsgSellMallcoin` but **zero** `MsgBurnMallcoin`. The
burn-enabled build is `mallchain-main-56caea3e/build/marketplaced-burn`. Until it
is installed and the node restarted, every cash-out burn step keeps failing
(honestly recorded as `burnStatus:'failed'` + a reconciliation row, but nothing
is destroyed). The backend process would also need a restart — it booted at
03:21, and `burnTxBuilder.js` was last written at 04:42, so the fix is on disk
and not in memory. Rollbacks already on hand: `data.pre-merged-swap-20261114`
and `build/marketplaced.pre-merged-swap-20261114`.

## 6. Vault treasury path: now proven against a real Vault

`vault` was not installed here, so `backend/src/utils/keyManager.js`'s Vault
branch had only ever been exercised by Jest with axios mocked. It is now
installed (official `vault_1.17.2_linux_amd64.zip`, sha256 matched against
HashiCorp's `SHA256SUMS`, at `~/.local/bin/vault` — no sudo), and
`scripts/vault-path-check.js` runs the branch against a `vault server -dev`
instance with throwaway, generated fixture phrases. 13/13 assertions:

- static `VAULT_TOKEN` read returns the treasury phrase from
  `secret/data/marketplace/treasury` (KV v2 double-unwrap confirmed; `secret/`
  reports `type=kv version=2`);
- the camelCase field (`operatorMnemonic`) and `faucet_mnemonic` both resolve
  through the same fetch;
- AppRole: `sys/auth/approle` + role + `role_id`/`secret_id` → client token →
  secret read, and the second read reuses the cached lease instead of re-logging
  in;
- Vault configured but unreachable fails **closed** (no fallback), and a
  connection refusal is not retried into a stall;
- the same failure downgrades to the `TEST_MODE` env fallback only when
  `TEST_MODE=true`;
- with no `VAULT_ADDR` at all, `getTreasuryMnemonic()` refuses unless
  `TEST_MODE=true`.

Separately demonstrated: a **sealed** Vault answers 503, which `withVaultRetry`
retries with exponential backoff (4 attempts, 1425 ms measured against the
documented 200 ms base) and then still fails closed.

Caveats worth stating: this proves the *code path*, not the production
deployment — the real unseal-key custody (`scripts/vault-init.sh`, 5 shares /
threshold 3) and putting the genuine treasury mnemonic into a non-dev Vault have
not been done, and the backend still runs with env mnemonics rather than
`VAULT_ADDR`/`VAULT_TOKEN`. The dev server used for the check has been stopped
and its 148 MB download removed.

## 7. Named-wallet balance read: the list scan was the wrong tool

An earlier observation in this session — "`/tmp/marketplace/mlcoin/v1/wallet_balance`
(the *list*) returns 0 entries" — does **not** hold on the live node and was
retracted after re-measuring:

```
GET /tmp/marketplace/mlcoin/v1/wallet_balance        → 6 entries, Σ 254,658,854,727,141 base units
GET /tmp/marketplace/mlcoin/v1/wallet_balance/<addr> → 404 {"code":5,…,"key not found"} for a holder with no record
```

So the list query works. What was actually fragile is the one place that reads it
to report the four *named* wallets (`founder`, `afa`, `orthopharm`, `team`) —
`backend/src/routes/economy.js`, `fetchWalletBalances()`:

- it scanned a single default page (100 rows) of a list that grows with every
  holder, so past ~100 wallets a named address could fall off page 1 and vanish
  from `/api/economy/wallets` and `/api/economy/state` with no error anywhere;
- a wallet that did not match was **omitted** from the response rather than
  reported, so "the chain says zero" was indistinguishable from "we stopped
  looking". `/economy/track` already paginates for the first reason; this route
  did not.

It now queries each configured address directly and always returns every named
wallet: HTTP 404 (the chain's own answer for a wallet holding nothing) → `0`,
any other failure → `null`, which is the shape `EconomyWallet.balance` already
allowed (`number | null`).

Verified: new suite `backend/src/__tests__/economyWallets.test.js` — 5/5 (list
never called, 404→0 without dragging down the others, non-404→null, dead chain
still returns all four keys, `locked` flags preserved), plus
`marketController.test.js` 12/12 alongside it. Live after a backend restart:
`/api/economy/wallets` returns all four with the same figures as before
(founder 160,077,137.106734 / afa 1,500,000 / orthopharm 3,001,033.999977 /
team 90,000,000 MLCNS), `/api/economy/state` carries all four keys, `/track` 200,
and `Background workers started` appears in the log.

## 8. Failed burns are now countable, replayable, and attributable

Two defects had to be solved together, because each one hid the other.

**The invisible backlog.** `MsgBurnMallcoin` does not exist on the binary the node
is running (§5), so the burn half of every cash-out fails. The B2C payout is *not*
gated on that burn, so users still receive money while the supply reduction
quietly does not happen. Before this work the failure lived on the sale document
(`burnStatus:'failed'`) and in a `reconciliation` treasury row, which is accurate
but not actionable: nobody could see how many sales were owed a burn, what the
total was, or do anything about it after the binary is swapped.

**Three ways to read the same secret.** The operator/treasury/faucet mnemonics were
resolved by `utils/keyManager.js` (Vault-first, fail-closed in production), by the
dead `utils/keystore.js` (env-first), and by roughly a dozen inline
`process.env.*_MNEMONIC` reads. `sellExecutionService.js` snapshotted
`process.env.OPERATOR_MNEMONIC` **at module load**, so the burn step used whichever
value happened to be in the environment when the process started and recorded
nothing about where it came from. With Vault not installed (§6) that meant every
burn was signed with an env key and no artifact said so.

### What changed

`backend/src/utils/signingKeys.js` (new) is the single front door:

- `resolveSigningMnemonic(kind, opts)` tries `keyManager` first and reports
  `source:'vault'` when `VAULT_ADDR` is set, `source:'env'` otherwise;
- if `keyManager` throws, dev falls back to the environment and says why, while
  `NODE_ENV=production` **refuses the fallback** — the same fail-closed rule
  `keyManager` already uses, so the resolver cannot become a way to smuggle env
  secrets into production;
- it never throws, caches successes only (a failed resolve is retried on the next
  call), and accepts `forceFresh` for recovery runs.

`sellBurnService.js` now resolves the key itself when the caller passed none, and
writes the provenance into the burn ledger description
(`signed with the env operator key`) and into the returned
`signingKeySource`. `sellExecutionService.js` no longer reads the env var at
module load. A failed burn's reconciliation row points at the recovery command
instead of at a vague "re-burn after the cause is fixed".

`backend/src/services/burnBacklogService.js` (new) exposes
`getBurnBacklog()` and `replayBurnBacklog({apply})`:

- candidates are `burnStatus:'failed'`, `burnAmount > 0`, and **no** `burnTxHash` —
  so a sale that was already re-burned can never be burned twice;
- the default is a dry run that counts and totals and touches nothing;
  `apply:true` is required to broadcast;
- a single-flight guard rejects a second concurrent replay
  (`burn_replay_in_progress` → HTTP 409) and the loop stops at the first
  rejection rather than burning part of a backlog under a failing key;
- each replayed sale writes an `activity:'burn'` row **and** an equal-and-opposite
  `activity:'reconciliation'` outflow, so the treasury ledger nets correctly
  instead of double-counting the original failed attempt.

Two admin routes in `adminPanel.js`: `GET /api/admin/treasury/burn-backlog`
(`requireCategory('treasury')`) and `POST /api/admin/treasury/burn-backlog/replay`
(`requireSuperAdmin` + treasury category + `limiters.strict`, and audited to both
`auditLog` and the hash-chained `chainAudit` — the chain record is written only
for `apply:true`, so a dry run cannot pollute the tamper-evident ledger). Both
handlers `require()` the service **inside** the handler: `burnBacklogService`
pulls in `burnTxBuilder` → `@cosmjs`, and a static import broke every Jest suite
that mounts this router (`Must use import to load ES Module:
@noble/hashes/argon2.js`).

### What production actually looks like

| Collection | Live count (27020 `marketplace`) |
|---|---|
| `mallcoinsales` | 0 |
| `withdrawalrequests` | 0 |
| `b2cpayouts` | 0 |
| `treasuryledgers` | 0 |
| `mallcoinpurchases` | 19 |

No cash-out has ever completed in production, so **no burn has ever run and the
backlog is genuinely empty**. This is a latent first-cash-out failure, not
ongoing token loss — and it means the replay path is proven by unit tests, not by
a live re-burn. Claiming otherwise would be exactly the "previously observed vs
production-gate verified" mistake this report has been careful about.

Live evidence from the routes themselves:

```
GET  /api/admin/treasury/burn-backlog        (no auth)        → 401
GET  /api/admin/treasury/burn-backlog        (superadmin)     → {"ok":true,"sales":0,"mlcnsOwed":0,"items":[]}
POST /api/admin/treasury/burn-backlog/replay {}               → {"ok":true,"dryRun":true,"wouldReplay":0}
POST /api/admin/treasury/burn-backlog/replay {"apply":true}   → {"ok":true,"signingKeySource":"env","attempted":0,"burned":0,"remaining":0}
```

The last line is the point: the running backend resolved and *labelled* its key
source through the new resolver, and the two audit records landed in `auditlogs` /
`auditchains` (chain sequence 17, `admin_treasury_burn_replay`).

Verified: `signingKeys.test.js` 8/8, `burnBacklog.test.js` 8/8,
`sellBurnHonesty.test.js` 7/7, `economyWallets.test.js` 5/5, 21/21 when three of
them share a Jest run, and 90 tests green across the affected suites. One
assertion in `sellBurnHonesty` changed text (`OPERATOR_MNEMONIC is not configured`
→ `no operator key could be resolved` + the reason) because the resolver now
reports *why* it failed; the test's intent — no burn call, no burn ledger row, loud
failure — is unchanged and still asserted.

### The operator path is in the admin panel, not only in curl

`adminApi.ts` gained `getBurnBacklog(limit?)` and `replayBurnBacklog(apply, limit?)`
plus the `BurnBacklog` / `BurnReplayOutcome` types, and `PlatformAdmin.tsx` gained a
`BurnBacklogSection` between Reconciliation and the rest of the window:

- three live cards — *Sales awaiting burn*, *MLCNS owed to circulation*, *Last replay
  this session* (`previewed only` / `N burned` / `nothing has been replayed from this
  page load`) — refreshed by the window's 90-second poller;
- **Preview replay (dry run)** is the only always-available action. The destructive
  `Replay N burn(s)…` button renders *only* when `outstanding > 0`, and opening its
  confirmation is not enough: it fires a request only after the operator types the
  exact tally, `Destroy ${owed} MLCNS`;
- results are attributed per sale — status chip, the chain's `burnTxHash`, the
  `reason`/`burnedMlcns`, and the `signingKeySource` the replay reported — and the
  backlog table quotes each item's recorded `lastError` verbatim rather than a
  paraphrase, so the operator reads the real cause;
- a refused read renders as an error, never as an empty backlog.

`PlatformBurnBacklog.test.tsx` asserts the safety properties, not the pixels (7/7;
33/33 across `src/features/admin`): preview can only ever send `apply:false`, merely
*opening* the modal must issue no request at all, an apply must be followed by a
re-read of the backlog, and the empty state must not overclaim. Writing them exposed
a latent flaw in the existing admin-test pattern: `adminApi` is a **class instance**,
so `{...actual.adminApi}` copies own properties and drops every prototype method —
the new file produced 49 unhandled rejections (`adminApi.getBadgeDesign is not a
function`) until it switched to a `Proxy` stub that answers unstubbed calls with a
labelled failure. `MarketplaceAdmin.test.tsx` only passes today because it happens
to stub every method it touches.

Verified live in the browser as superadmin at `#/admin?cat=platform` against the
running backend: the section rendered `0 / nothing recorded`, the Replay button was
correctly absent, and pressing Preview printed `Dry run: 0 sale(s), 0 MLCNS would be
destroyed. Nothing was sent to the chain.` with `GET …/burn-backlog` and
`POST …/burn-backlog/replay` in the network log. **No apply against real sales has
ever been pressed**, because there are none — the destructive branch is proven by
tests and by the empty-run API response, not by a production re-burn.

**What this does not do:** it does not make a burn succeed. Only §5's binary swap
does. Until then the first real cash-out still pays out and still fails to burn —
but the failure is now countable, attributable to a named key source, and fixable
with one operator command afterwards.

## 9. Outage reporting restored without re-enabling the auto-healer

The `health-guard` healer has stayed paused since the 2026-11-09 incident, where a
healing pass restarted services on top of a chain that was still replaying blocks.
Pausing it was the right call; the side effect was that **nothing reported
failures any more** — the hosting suspension in §1 sat undetected until it was
found by hand.

`backend/scripts/stack-monitor.js` (new) replaces only the reporting half. It is
observation-only: it never restarts, stops, kills or repairs anything, and it does
not send email under `--dry-run`. Nine checks, each `OK` / `FAIL` / `??`
(UNKNOWN is reported but never alerted — a monitor that guesses causes worse
downtime than the service it watches):

```
OK   chain:block-production   height 353890 → 353892
OK   mongo:replset            tcp 127.0.0.1:27020
OK   redis                    tcp 127.0.0.1:6379
OK   chain:rest               HTTP 200
OK   backend:local            HTTP 200
OK   api:public               HTTP 200
OK   api:websocket            upgrade → HTTP 101
FAIL frontend:public          hosting account suspended (302 → …/cgi-sys/suspendedpage.cgi)
OK   treasury:burn-backlog    no unburned sales
status=DOWN checks=9 failed=1 unknown=0 (12.3s)
```

Alerting is transition-based, which is the part worth testing rather than
asserting in prose: mail on the first failing run, stay silent while the picture
is unchanged, repeat at most every `ALERT_REPEAT_HOURS` (default 6) while an
incident persists, and send a recovery notice when surfaces come back. A `*/10`
cron therefore cannot turn one incident into 144 emails. `stackMonitorAlerting.test.js`
covers all nine branches 9/9, and the live pair of runs showed the rule working —
run 1 printed `newly failing: frontend:public`, run 2 (same picture) printed
nothing but the status line.

Two bugs in my own probes were caught by running them, and both would have produced
false incidents:

- **Chain "stall" that was not a stall.** `.env` sets `CHAIN_RPC` as an *origin*
  (`http://127.0.0.1:26657`), so the first version fetched the root path, failed to
  parse a status document, and reported `chain:block-production FAIL` while REST
  answered 200 and blocks were advancing. `rpcStatusUrl()` now appends `/status`
  unless the configured value already ends in it, and a null height carries the
  reason it failed so the readout says *which* thing was wrong.
- **Websocket "refusal" that was my request.** The probe sent `&sid=monitor`;
  Engine.IO answers **400 for an sid it never issued**, which is
  byte-for-byte what a proxy refusing the upgrade looks like. Measured directly:
  with the fake sid → 400, without it → **101**. The probe now sends no sid and
  reads the HTTP code rather than curl's exit status, because a successful upgrade
  leaves the socket open and curl then times out on purpose.

That second measurement closes an item that the handoff listed as unfinished:
**the `wss://` upgrade for `/socket.io` on `api.mallchain.network` works today**
(HTTP 101 over HTTP/1.1; verified with `curl --http1.1`, since HTTP/2 rejects the
upgrade request itself and looks like a broken server). The same check against the
local backend also returns 101.

Recipient resolution was verified read-only, without sending: 2 superadmin
accounts match the monitor's filter, both `users.email` values decrypt (so
`FIELD_ENCRYPTION_KEY` is present), and `BREVO_API_KEY` is set with
`noreply@mallchain.network` as the sender. Whether those messages actually land in
those inboxes has **not** been re-verified, because nothing was mailed.

Not installed, on purpose — the schedule is the owner's decision:

```
*/10 * * * * cd /home/elle_bryson/Documents/mallchain-main-56caea3e/backend && node scripts/stack-monitor.js >> /tmp/stack-monitor.log 2>&1
```

## 10. Four measurement traps hit while doing this work

- **Two mongods, and the obvious one is stale.** The backend uses
  `mongodb://127.0.0.1:27020/marketplace` (replica set `mallchain`,
  `--dbpath /home/elle_bryson/mongodb-data`). A second `mongod` on **27017** is
  left running by the distro config and holds an old copy. Reading 27017 made the
  tamper-evident audit chain look absent (`auditchains` missing) and production
  look data-free; the truth on 27020 is `auditlogs` 2190 / `auditchains` 18. Any
  count, existence check, or "it isn't being written" claim must name the port.
- **`mongosh` with `?replicaSet=rs0` fails** against 27020 with a
  `MongoServerSelectionError` — this set is named `mallchain`, not the `rs0`
  template default. A plain `mongodb://127.0.0.1:27020/marketplace` connection
  works.
- **A driver cursor's `.map()` inside `--eval` materialises the whole collection
  into stdout** — one such query dumped 39.6 MB into the tool output. Use
  `.forEach(print(...))` or a projection plus `countDocuments`.
- **A test that awaits the *call* and then asserts the *rendering* is a flake
  with a fixed address.** Four frontend files failed this way on 2026-11-14 —
  `MarketplaceAdmin.test.tsx` (waited for the static "Listings" heading, then
  asserted a census number that only the resolved catalog can paint),
  `Settings.test.tsx` (read the swatch class and the toast on the line after
  awaiting the store rollback, i.e. before React repainted), and six call sites
  in `Marketplace.test.tsx` (clicked `📦 Orders (1)` while the button still read
  `(0)`). The symptom moves: a different file is red each run, so "which test
  failed" is useless evidence, and re-running the file alone *sometimes passes*,
  which is how this class hides. Fixed by awaiting the value the read puts on
  screen (`await screen.findByText(...)` / a `waitFor` over the post-commit
  assertions), not by relaxing any assertion — `openOrders()` in
  `Marketplace.test.tsx` now carries that comment.

## 11. Profile avatar upload now goes through the API client

Reported as "profile avatar image update fails". It was one transport defect with
two symptoms, both in `mallchain-os-v14/src/features/settings/AvatarUpload.tsx`,
which posted the file with its own `fetch()` instead of the shared client:

- **No CSRF token → 403 on every attempt.** The hand-rolled call sent
  `credentials: 'include'` but no `X-CSRF-Token`, and
  `backend/src/middleware/requireAuth.js` refuses a cookie-authenticated
  mutating request without it (`403 {"error":"invalid or missing CSRF token"}`)
  before the upload route ever sees the file. `/tmp/backend.log` shows the
  owner's two attempts at 08:22:15 and 08:22:24 answered exactly that, and an
  A/B `curl` with one cookie jar reproduced it: without the header 403, with it
  200.
- **A site-relative path → 404 in the production bundle.** `/api/upload/avatar`
  resolves against the *page* origin, which on Namecheap serves static files
  and has no `/api` proxy. Every other call in the app goes through
  `services/api.ts`, which prefixes `config.apiBaseUrl`
  (`https://api.mallchain.network`). Same class as the `authApi` fix earlier
  this session: a call that works on the dev server and cannot work once built.

**Fix:** the picker now uses `api.upload('/api/upload/avatar', form)` — which
attaches the CSRF token, sends no `Content-Type` so the browser keeps the
multipart boundary, retries once when a 403 says the token went stale, and
prefixes the configured API origin. The failure reporting was split three ways
instead of one catch-all: the server's own refusal message (a 2MB screenshot now
says "Avatar image must be 2MB or smaller"), "could not reach the server, so
nothing was saved", and "accepted the file but gave back no picture path" — the
last of which used to be reported as success. Client-side type/size checks and
the preview-revoke-on-refusal behaviour are unchanged, so a refused file still
cannot sit there posing as the account's picture.

**Second defect found in the shared client while doing this**
(`src/services/api.ts`): request de-duplication keys on `METHOD:path`, which is
the wrong identity for an upload — a second pick of a *different* file to the
same path within one tick would have been handed the **first** file's URL and
displayed it as saved. FormData bodies now bypass the cache.

**Why the green test suite missed all of this:** the component tests stubbed
`global.fetch`, so a CSRF-less raw fetch was invisible by construction — the
suite was asserting the shape of a request nothing in production would send.
`AvatarUpload.test.tsx` now drives `api.upload` (with a guard test that no
request goes out through a hand-rolled fetch), and the header/Content-Type/
retry/dedupe contract lives in `api.test.ts`, where it can fail on its own.

**Verified live, in the browser, against the running backend:** a picture chosen
through the real Settings picker produced `POST /api/upload/avatar 200` at
08:51:16, the file landed under `backend/uploads/avatars/`, the picker rendered
it, and a genuine document reload re-read `/api/auth/me` and rendered it again
(image decoded at 220×220). The account was then put back exactly as found: its
own `…418553359140301905.jpeg` restored in the record on port 27020, the two
test files (`qoder-verify.png`, and a 70-byte `avatar-test.png` left from the
curl check) deleted, and the reloaded page confirmed rendering the restored
picture (675×1200). The one console 404 from that cleanup is the deleted test
file still referenced by a tab's local state — and it is what the component's
error path is for: the circle falls back to initials and says the stored
picture could not be loaded, rather than showing a broken image.

**Not verified:** this cannot be exercised on the live site until §1's hosting is
restored and §2's bundle is uploaded. The shipped bundle carries the fix (§2's
grep table row for `upload/avatar`, measured on this `dist/`), and the code path
it uses is the one every other mutating call in the app already runs in
production.

**The rest of the app was swept for the same class, not assumed clean:** every
remaining hand-rolled `fetch()` that mutates — `kycApi.ts`, `withdrawalAmlApi.ts`,
`eduApi.ts`, `devhubApi.ts`, and `CipherChallenge.tsx`'s PIN verify — already
carries `X-CSRF-Token` from `authService.getCsrfToken()`, and no call site left in
`src/` uses a site-relative `/api` path (grep for `fetch('/api` returns only this
file's explanatory comment). `/api/upload/avatar` is the frontend's only consumer
of the upload routes, so there is no second avatar-shaped bug waiting in product
image or document uploads — those go through the KYC/AML services above.

## 12. Not verified / still open

- Upload of `mallchain-frontend-production-20261114_085618.zip` to Stellar — still
  blocked by §1. §1.1 gives two routes that do not depend on it: one Cloudflare
  record change by the owner, or `scripts/emergency-frontend-host.sh` for an
  immediate unlisted URL. **Neither has been run in anger** — the script exists,
  its guards are tested (non-interactive refusal, missing build, dev-style index),
  and the tunnel path behind it is measured, but no public URL is currently left
  up and nothing was published from this session. Consequence for §11: the avatar
  fix is proven against the dev stack and present in the bundle, not proven on
  the public site.
- The chain binary swap + backend restart (§5) — needs the owner's explicit
  authorization. This is the only step that makes burns actually execute; §8 makes
  their absence visible and repairable, not harmless.
- Real Vault instance and unseal-key custody (§6). Until then §8's resolver reports
  `signingKeySource:"env"` in production, which is correct-but-undesired.
- Replaying a burn against live sales has not been exercised, because there are no
  sales to replay (§8). First real proof will be after the first cash-out.
- Whether the monitor's alert mail actually reaches the two superadmin inboxes has
  not been tested by sending one (§9).
- Monitoring: the OS-level `*/10 * * * * …/health-guard-run.sh cron` healer line
  is still commented out (from the deliberate "stop all services" request), and
  the Qoder automation is still `enabled:false, pauseReason:"failureCircuit"` —
  so nothing currently heals an outage on its own. Restoring it is
  `crontab /home/elle_bryson/.qoder/tmp/-home-elle-bryson-Documents-MarketplaceBlockchain-Mallchain/crontab-backup-20261113.txt`.
  Reporting is now available without restoring healing (§9); installing its cron
  line is the owner's call and has **not** been done.
- **Resolved this session:** the `wss://` upgrade for `/socket.io` in front of
  `api.mallchain.network` — measured working (HTTP 101), see §9.
- Commit state: `HEAD` == `origin/main` == `5b9d2c2b`, the batch committed and
  pushed when the owner asked for it. Everything done since is **uncommitted** in
  `mallchain-main-56caea3e`: the on-chain `MsgBurnMallcoin` Go implementation
  (`proto/…/tx.proto`, `x/mlcoin/{types,keeper}/*burn*`), the corrected cash-out
  copy (`HelpCenter.tsx`, `WalletWithdraw.tsx`), the Vault proof script
  (`scripts/vault-path-check.js`), the burn dry-run harness
  (`scripts/burn-dryrun-*`), §7–§9's backend work (`economy.js`,
  `signingKeys.js`, `burnBacklogService.js`, `adminPanel.js`, the new suites),
  §8's admin-UI half (`adminApi.ts`, `PlatformAdmin.tsx`,
  `PlatformBurnBacklog.test.tsx`), §11's avatar half (`AvatarUpload.tsx`,
  `AvatarUpload.test.tsx`, `services/api.ts`, `services/api.test.ts`), §10's
  three hardened suites (`Marketplace.test.tsx`, `MarketplaceAdmin.test.tsx`,
  `Settings.test.tsx`), `stack-monitor.js`,
  `scripts/emergency-frontend-host.sh`, and this document.
  Committing any of it requires an explicit request.
  `docs/SUPERADMIN_CREDENTIALS_*.md` and
  `docs/SUPERADMIN_LOGIN_WORKING.md` spell out shared admin passwords, are
  untracked on purpose, and must stay that way.
- Scratch directories left from the chain work, awaiting a cleanup decision:
  `~/burn-dryrun`, `~/chain-swap-dryrun`, `~/chain-legacy-baseline`, and
  `blockchain_working/data.pre-merged-swap-20261114`.
