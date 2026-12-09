# Mallchain — Capability Enhancement & Feature Roadmap (2026-12-03)

Prepared from a live audit of the running stack (chain `mallchain-1` @ ~140k, backend :4000,
frontend dev :5173, Mongo :27020). Every technical claim below is tagged:

- **[VERIFIED LIVE]** — checked against the running node this session.
- **[STATIC AUDIT — verify before acting]** — found by code reading; one such finding (a
  "wrong REST prefix" bug) already turned out to be a **false positive** under live testing,
  so these are hypotheses, not facts.

Canonical source = the git repo `MarketplaceBlockchain-Mallchain/`. The dev servers currently
run an **untracked snapshot** `mallchain-main-56caea3e.archived-20261202/` (no `.git`). Decide
which tree is the source of truth before large edits (see §7).

---

## 1. Unique, daily-useful features (the ask)

Guiding test for every item: *would a normal person touch this more than once a month?* Mallchain
already has primitives most L1s don't — a fiat-pegged value unit (MLPTS), a real marketplace with
escrow + reviews, a task/attention economy (Mines), creator-space, KYC levels, badges, referral,
a burn + net-margin liquidity pool, device-backed cold storage, and M-Pesa rails. The features
below **combine** those rather than bolt on generic DeFi.

### Tier 1 — highest daily value, buildable on existing primitives

**1. AFA Support & Tipping Gateway** *(the example you gave — expanded)*
- **What:** one-tap giving/tipping/support that works cross-border and cross-currency. A sender
  pays in M-Pesa/card/MLCNS; the recipient (a person, creator, fundraiser, or org) receives stable
  value. Africa-first, global by default.
- **Differentiators most chains lack:** purpose-tagged + **milestone-released** support (funds land
  in escrow and release on proof-of-impact, not blind), KYC-verified recipient option to cut aid
  fraud, **recurring support** (a standing tip that debits monthly on-chain), split/collect (one
  tip auto-shared across N beneficiaries), and an **auto tax/receipt** artifact per donation.
- **Daily usefulness:** tip a creator, fund a medical/school drive, send family aid, sponsor a
  learner — the single most repeated "money leaves my phone" action.
- **Builds on:** escrow module, KYC levels, MLPTS stable unit, M-Pesa rail, notification pipeline,
  audit chain. **Effort:** backend + frontend (new `tips` routes + wallet flow); one escrow
  subtype. No consensus change.

**2. Send-to-phone-number / human address book ("Contacts")**
- **What:** recipients are names + phone numbers, not `mall1…` strings. Map phone→address with a
  signed lookup; a personal contacts list; "pay Grace" instead of pasting a hash.
- **Why unique:** almost no chain solves human addressing natively; it is the #1 usability blocker.
- **Daily:** every payment. **Builds on:** blind-index pattern already used for emails; add a
  phone blind-index directory + optional public claim. **Effort:** backend route + wallet UI.

**3. Airtime, data, electricity & bill pay (utility rail)**
- **What:** buy airtime/data/DSTV/electricity token and pay bills from the wallet, settled
  on-chain, funded by M-Pesa/MLCNS.
- **Why unique:** mobile-money's dominant daily use case; essentially absent on L1s.
- **Builds on:** M-Pesa integration, escrow (settle with the aggregator). **Effort:** aggregator
  adapter + backend service; **needs a third-party biller API** (external dependency to confirm).

**4. Pay-in-MLPTS / sponsored gas (paymaster)**
- **What:** users never need `stake` to transact — fees are paid in MLPTS or covered by a merchant/
  the pool for flagged flows (tips, conversions, marketplace).
- **Why unique:** removes the "need the gas token first" wall that kills new-user funnels.
- **Builds on:** faucet machinery + fee module config. **Effort:** medium; may touch ante handler
  **[needs a chain change — §6 gate]**.

**5. Chama / rotating savings circles (ROSCA) on-chain**
- **What:** a savings group where members fund a pot each cycle and take turns receiving it —
  transparent, enforced rotation, auto-refund if a member defaults, reputation-weighted entry.
- **Why unique:** culturally core to African (and global: tandas/hui/tontines) finance; no mainstream
  chain offers it as a first-class primitive.
- **Builds on:** escrow, scheduled payments, KYC/badge gating, MLPTS value. **Effort:** new module-
  lite contract + UI. Great trust/differentiation story.

### Tier 2 — strong differentiators, periodic (not daily) but high loyalty

**6. Stable-value transfers** — "send exactly KSh 500"; recipient receives equivalent stable value
at the oracle rate. Leverages the existing fiat-pegged MLPTS oracle. *(Daily for P2P.)*

**7. Recurring payments & subscriptions** — native scheduled transfers (salary, rent, support).
Pairs directly with the AFA gateway and chamas. *(Periodic.)*

**8. Crypto inheritance / dead-man's switch** — extend device-backed cold storage with "if I'm
inactive 180 days, release to beneficiary after co-sign." Nobody has this natively. *(Set-and-forget.)*

**9. Portable Trust Passport** — reuse KYC level + Mines review reputation as a privacy-preserving
(blind-indexed) trust score usable across marketplace, lending, and the gateway. *(Verified once,
reused everywhere.)*

**10. Gig/freelance escrow with proof-of-delivery** — productize existing escrow + reviewer oracle
into a milestone marketplace (post job → fund escrow → deliver → reviewers stake on verdict →
release). *(Daily income for a huge segment.)*

**11. Fiat cash-out agent network** — recipient collects KSh at a corner agent from an on-chain
order; solves the last-mile for unbanked users. *(Rare and very on-mission.)*

**12. Batch & scheduled payouts** — pay 50 people / a whole group in one transaction with a
Merkle claim pattern. *(Payroll, airdrops, group refunds.)*

**Recommended focus:** #1 (AFA gateway) + #2 (contacts) + #3 (utilities) + #4 (paymaster) as the
"daily driver" bundle — they turn Mallchain from a store-of-value chain into something people open
every day. #5 (chamas) is the single most differentiated flagship.

---

## 2. MLPTS → MLCNS conversion — status [VERIFIED LIVE]

Live `/api/mallpoints/price` returns the correct oracle: `1 MP ≈ 3.333333 MLCNS`, `mid = 0.60 KES`,
`clamped: false`, bounds `0.001–100`. The user-facing flow **works in this dev environment**: a
signed `/api/mallpoints/convert` debits Mongo MLPTS and credits MLCNS (via the faucet transfer),
and the UI polls until the wallet shows the new MALL amount.

But "works properly" has real gaps:

- **The payout is NOT on-chain minting.** [VERIFIED LIVE] bank supply is only `mlcoin` (941,666)
  + `stake`; MLCNS = bank denom `mlcoin`. Conversion is a Mongo debit paid out of a **faucet hot
  wallet** via `MsgTransferMallcoin`, capped at 10,000 MLCNS/request and sharing a 60 s faucet
  cooldown. **[STATIC AUDIT]** the on-chain `MsgConvertToMallcoin` exists but nothing sends it; in
  `NODE_ENV=production` the faucet path returns false → conversion would 502. **This is the
  central decision** (§7): keep the ledger+faucet payout (needs a real funding source for prod) or
  move to true on-chain minting (needs the chain-side fixes + a scheduled upgrade).
- **Frontend quote ≠ settlement** — **FIXED 2026-12-03, see
  [MLPTS_CONVERSION_FIX_2026-12-03.md](MLPTS_CONVERSION_FIX_2026-12-03.md).** `WalletPoints.tsx` used
  to preview with `buyKes` (0.62) → ≈3.23/MP while the backend settles at mid (0.60) → 3.33/MP, so
  users were shown ~3 % less than they received. The preview now reads the same
  `/api/mallpoints/price` → `conversion.valueRatio` the settle uses.
- **Two worse defects found while fixing that one** — also fixed in the same pass, both in the
  running tree: (1) the route debited Mongo balances *before* discovering the payout could not be
  paid, so every refusal arrived as a 502 whose detail described our infrastructure; a pre-flight of
  the payout now runs first and answers `pointsDeducted: false`. (2) **the rollback on a failed
  payout restored `MallPointAccount` but not `User.mlpts_balance`** — a failed conversion silently
  destroyed the Mines/Creator-Space-side balance. Restored, with tests.
- **On-chain MLPTS is unreachable** [STATIC, plausible]: `points_issuer` is empty in genesis, so the
  chain module rejects awards; the "On-chain" card is legitimately 0 (NOT a wrong-URL bug — I
  disproved the audit's `/tmp/` prefix claim: `/tmp/marketplace/mallpoints/v1/params` → 200, the
  non-`/tmp` path → 501, so the backend URL is correct).
- **Smaller items:** full-balance-only conversion (no amount picker); `Math.floor` strands the
  fractional MLPTS residue permanently; backend rounds MLCNS up while the (unused) chain handler
  truncates; no KYC gate on the route; `MALLPOINTS_CONVERT_ANY_DAY` dev override is re-blocked by the
  once-per-period guard (so a second test looks "broken").

**Done in this pass (safe, no consensus risk):** preview aligned to the oracle rate, payout
pre-flight before any debit, profile-balance restore on rollback, 9 new regression cases. **Still
open:** the prod funding model (§7.2 — without it a production build answers `503 payout_disabled`),
and the full-balance-only cap that strands any holder above ~3,000 points (§7.2 addendum in the fix
doc). A real conversion has **not** been broadcast: the window is closed until Dec 27 (non-badge) /
the 15th (badge), and forcing one with `MALLPOINTS_CONVERT_ANY_DAY` moves real value.

---

## 3. MGP-20 (native contract token standard) — status

[STATIC AUDIT] MGP-20 is Mallchain's ERC-20-analog for WASM contracts, implemented in `x/wasmbridge`
and mapped onto `x/mlcoin` (`MlcoinKeeper`) — contracts move MGP20, not the native staking token.
The `wasm` + `wasmbridge` modules **are wired** (confirmed live in `module_versions`). **[verify
before acting]:** a `DefaultHostABI()` in `x/wasm/keeper/host.go` advertises `mgp20_*` imports that
look unused — the four wired host imports are `db_read, db_write, get_balance, transfer`. Confirm
which ABI a real contract must target.

**Verification run 2026-12-03 (test-only, nothing broadcast): `go test -count=1 ./x/wasm/...
./x/wasmbridge/...` → 28 tests PASS, 0 FAIL**, cold-compiled from a cleared build cache. The passing
set is the MGP-20 surface itself: `TestStoreCode`, `TestInstantiateContract`,
`TestInstantiateRejectsNonConformantCode`, `TestExecuteContractTransfer` / `…Approve` /
`…Unauthorized`, `TestQueryContract`, `TestContractState`, `TestGenerateContractAddress`,
`TestWasmVMGasAbortsRunawayContract`, `TestWasmVMRejectsMissingAllocate`,
`TestWasmVMHostStorageRoundTrip`, and on the bridge side `TestHandleTransfer`, `TestHandleApprove`,
`TestHandleTransferFrom`, `TestQueryBalance`, `TestExecuteAction_RejectsSpoofedSender`,
`TestExecuteAction_AllowsMatchingSender`.

That means **MGP-20 works**: mint/transfer/approve/allowance round-trips through `x/wasmbridge` onto
`x/mlcoin`, the ABI contract (`allocate`) is enforced at instantiation, the sender cannot be spoofed
from contract arguments, and runaway gas is aborted. What the suite does **not** prove: the
`mgp20_*` host imports that `DefaultHostABI()` advertises in `x/wasm/keeper/host.go` — no test
reaches them, consistent with the audit's note that only `db_read, db_write, get_balance, transfer`
are wired. Two options: delete the advertised-but-unimplemented imports from the ABI surface, or
implement them (the latter is what lets a contract mint/burn MGP-20 without going through
`x/mlcoin` msgs). Say which before I touch `host.go`.

---

## 4. Enabling the "Contracts" (WASM engine) — status

- **Is upstream CosmWasm/wasmd installed? No** [STATIC — high confidence; confirm in `go.mod`].
  (`go.work.sum` lists wasmd but that is inert — nothing imports it.)
- **Is there a working contract engine? Yes** — a native `marketplace/x/wasm` (+ `x/wasmbridge`) on
  wazero, with `StoreCode/Instantiate/Execute/Query` wired and on the **live chain** (module version
  present). Limits: 256 KiB code, 500 ms timeout, params currently **hardcoded, not gov-updatable**.
- **So why is Contracts "off"?** Two concrete, local reasons [STATIC AUDIT — verify]:
  1. **Client signs the wrong schema.** The frontend `services/wasmTx.ts` builds
     `/cosmwasm.wasm.v1.*` messages, but the chain expects `/marketplace.wasm.types.v1.*`, so the
     archived tree intentionally fail-closed it and the UI shows "deployment unavailable."
  2. **Backend fabrication** — task #20 ("stop inventing tx hashes/addresses") is fixed **only in the
     archived snapshot**, not in the repo `backend/src/routes/contracts.js`.
- **Enabling = local code, not a chain upgrade:** fix `contracts.js` to verify real chain receipts +
  store `null` when nothing broadcast; reimplement `wasmTx.ts` for the custom type URLs; ship a
  contract built to the actual host ABI; run the wasm tests; deploy to the **existing** chain. This
  is medium effort and does **not** need §6.
- **[verify before acting]:** the audit claims the archived tree has the honest `contracts.js` and the
  repo tree still fabricates. Read both `backend/src/routes/contracts.js` before editing and pick
  the canonical tree deliberately.

---

## 5. IBC / ICS-20 + non-Cosmos bridge — status

- **Wired but 100 % dormant** [VERIFIED LIVE]: `/ibc/core/.../client_states` → 0; connections = 1
  (`connection-localhost` only); channels → 0. No denom traces, no escrow activity,
  `current_plan: null`.
- **[STATIC AUDIT — verify before acting, several findings]:** the ICS-20 hardening from late Nov
  appears to live **only in the archived snapshot and may be uncommitted** (verify with git there
  and in `origin/main`). If so, **recover it before it is lost.** Reported correctness/security
  gaps in the repo tree, all needing verification:
  - `crosschain` module account possibly **not provisioned** in `app_config.go` → any bridge message
    could **halt the node**. Do NOT exercise bridge txs on the live chain until confirmed.
  - Middleware registration order may capture a zero-value keeper (ack/timeout finalization broken).
  - IBC **v2** transfer route may be enabled **unwrapped** (bypasses crosschain auth).
  - Manual `CompleteBridgeTransfer` may still be enabled (the bridge design doc treats disabling it
    as load-bearing).
  - No route-configuration message implemented; no relayer (`hermes`) installed/configured; no
    two-chain test coverage in this tree.
- **Non-Cosmos bridge:** a design doc exists (per audit, in the archived tree, dated 2026-11-30) —
  **design only, nothing implemented/exercised**. Recommended path is "Option B: adapter module with
  verifiable destination receipts + a hard invariant that halts the module on any balance mismatch,"
  phased P0 sign-off → P1 IBC-to-a-connected-EVM-hub pilot (label UI honestly: "received by hub,"
  never "delivered to Ethereum") → later receipt-confirming adapter + audited contract + testnet.

**This whole area is gated behind §6** — enabling ICS-20/bridge for real requires fixing the wiring,
rebuilding the binary, and an on-chain upgrade + relayer + a disposable counterparty. That is a
scheduled, human-approved operation, not something to flip on a live single-node dev chain.

---

## 6. What genuinely requires your approval (chain-consensus / downtime)

Any of these change consensus and require rebuilding `build/marketplaced` + a coordinated restart,
and **must not** be executed inside a watchdog run or without explicit sign-off:
- Move MLPTS→MLCNS to on-chain minting; set `points_issuer`; raise the emission daily limit.
- Provision the `crosschain` module account + fix the middleware ordering/v2 route + the
  `crosschain-ics20-v2` upgrade; open a real channel and run a relayer.
- Make WASM gas/limits/ABI gov-configurable or bump `x/wasm` consensus version.
- The long-pending **burn binary swap** (task #62) is in this same bucket.

---

## 7. Decisions I need from you

1. **Tree of record:** commit to the git repo (`MarketplaceBlockchain-Mallchain/`) as canonical and
   repoint the dev servers at it? (Right now the servers run the untracked archived snapshot, and
   the audit shows the archived tree already contains fixes — Contracts honesty, ICS-20 — that are
   NOT in the repo.) Also: should I first `git`-recover/commit the archived tree's uncommitted IBC work
   so it isn't lost?
2. **Conversion model:** keep the **ledger + faucet payout** (I'll make it robust, honest in prod, and
   remove the surprise caps/cooldown collisions) **or** schedule the **on-chain minting** upgrade (§6)?
   Either way I'll do the safe preview/rate-alignment fix now.
3. **Contracts:** greenlight the **local enablement** work (§4 — client schema + honest backend + a
   sample MGP-20 contract + tests, deploy to the existing chain). Confirm I may broadcast a test
   `MsgStoreCode` on the local chain to prove end-to-end.
4. **Feature build order:** approve starting with the Tier-1 bundle (AFA gateway, contacts,
   utilities, paymaster)? Which do you want first?
5. **Disk (recoverable-value — please confirm before I delete):** I already cleared ~20 GB of pure
   cache. The remaining big items are **backups/old chain states** and I won't remove them without a
   yes:
   - `Documents/MarketplaceBlockchain-Mallchain-backup-20261202.tar.gz` — **6.1 GB** (full repo backup)
   - `blockchain_working/data.pre-pricing-fix-20261108` — **2.2 GB**, `data.pre-pricefloor-fix` — **2.2 GB**,
     `data.pre-merged-swap-20261114` — **478 MB**, `data.bak-20260922` — **43 MB** (old chain DB snapshots)
   - `~/chain-swap-dryrun` — **474 MB**, `~/chain-legacy-baseline` — **473 MB**, `~/tmp-mallchain-mongo` — **207 MB**
   - `~/.local/mallchain-mongo` — **1.4 GB** (a stray Mongo dbpath copy; the live DB is `~/mongodb-data`)
   - `~/.npm` still ~19 GB beyond cacache (needs a targeted look before touching)
   - `~/Downloads` — **31 GB** and `~/MEGA downloads` — **11 GB** (your personal files — I will not touch)
   - Editor caches under `~/.config` (Code 4.9 GB, Kiro 2.6 GB, Devin-Next 2.5 GB, Cursor 1.9 GB,
     Qoder 2.1 GB, Trae, VSCodium…) — I can clear just their `Cache/CachedData/logs` subfolders if you
     say which editors you no longer use.

---

## 8. Suggested sequence

1. Answer §7.1–§7.2. I immediately ship the **safe conversion fixes** (preview rate + honest errors)
   and verify live.
2. I run `go test ./x/wasm/... ./x/wasmbridge/...` to give a hard MGP-20/contract verdict (§3).
3. With §7.3, I enable **Contracts locally** end-to-end (§4) — no chain upgrade needed.
4. Start the **Tier-1 feature bundle**, beginning with the AFA Support & Tipping Gateway (§1.1).
5. Treat all of §5/§6 as a scheduled maintenance window (recover any uncommitted IBC work first).
