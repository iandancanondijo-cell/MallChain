# Mallcoin Pricing, Upgrade and Cosmos IBC Verification

Date: 2026-11-29  
Repository: `/home/elle_bryson/Documents/mallchain-main-56caea3e`  
Branch: `fix/leaked-test-wallet-fixtures`  
Base revision: `5b9d2c2b0c1f351c8ba4379fe9789b9db7546996`  
Scope: maintained source, disposable local chains, local service/browser verification; no live-chain deployment

## Result

The maintained source now enforces a single Mallcoin price band, prevents an empty pricing tick from increasing the quote, and includes an atomic upgrade-time correction for legacy depressed prices and lifetime activity counters. The prepared `crosschain-ics20-v2` upgrade completed a real governance halt-and-resume rehearsal against genuine legacy application state, migrated crosschain consensus version 1 to 2, and resumed producing blocks with the quote repaired from `11/10` cents to `62/58` cents.

A separate disposable Mallchain/Gaia topology established Tendermint clients, an open connection, and an open ICS-20 v1 channel using Hermes. Synthetic native `stake` moved from Mallchain to Gaia, Gaia vouchers returned to Mallchain, native custody was restored, and the remaining voucher balance reconciled exactly.

The live chain has not been upgraded. It still runs the legacy October binary, so the maintained price safeguards are not yet protecting live quotes. No live financial transaction, Vault unseal, live binary swap, commit, or push was performed.

## Canonical Price Contract

| Quote | On-chain floor | On-chain ceiling | REST/UI floor | REST/UI ceiling |
| --- | ---: | ---: | ---: | ---: |
| Buy | 62 cents | 93 cents | KES 0.62 | KES 0.93 |
| Sell | 58 cents | 87 cents | KES 0.58 | KES 0.87 |

Chain quotes are integer KES cents. Backend REST and frontend quotes are decimal KES. A frontend REST response must not be divided by 100 again; only a raw integer-cent chain payload is converted by `marketPriceFromCents`.

The chain source of truth is `x/mlcoin/types/market_price.go`:

- `InitialBuyPriceCents = 62`
- `InitialSellPriceCents = 58`
- `MaxBuyPriceCents = 93`
- `MaxSellPriceCents = 87`
- `InitialMarketPrice()` returns the canonical initial quote.
- `NormalizeMarketPrice()` clamps legacy or corrupt values into the policy band.
- Genesis validation rejects values outside the band.

`x/mlcoin/keeper/market_price.go` makes `getMarketPrice` and `setMarketPrice` the keeper read/write boundaries. Trades, queries, dynamic pricing, and upgrades therefore cannot settle against a below-floor quote.

Historical observations remain historically truthful. The correction applies to the current quote; it does not rewrite old chart samples.

## No-Activity Pricing Gate

`PricingActivityCursor` stores the transaction, volume, and active-user watermark observed at the previous pricing evaluation. A quote can rise only when at least one current counter exceeds that watermark:

```text
new_transactions > previous_transactions
OR new_volume > previous_volume
OR new_active_users > previous_active_users
```

When no counter has advanced, a positive impact multiplier is replaced with `-50`. A medium-activity multiplier of `0` remains neutral, and an existing negative multiplier remains in effect. None of those paths can move the quote upward; negative multipliers walk it back toward its floor.

`NormalizePricingState` performs the upgrade correction inside one SDK cached context:

1. Normalize and persist the quote.
2. Mark the activity accounting model as windowed.
3. Clear stale lifetime activity counters while preserving the period label.
4. Initialize the pricing cursor at zero.
5. Commit all changes together.

The operation does not invent a trade, alter trade records, or change the quote's update height. Unit tests cover idempotency, rollback of the staged quote when a later state read fails, and preservation of an actual `TradeHistory` record.

## Backend and Frontend Unification

`backend/src/services/marketPriceContract.js` owns the backend decimal-KES contract. Integrations in market, chain, economy, liquidity, network overview, conversion oracle, pricing engine, payout, and buy routes use the same normalization and conversion boundaries.

Price provenance is explicit:

- REST buy configuration accepts on-chain pricing only when `fallback === false` and `source === 'onchain'`.
- Socket quotes require `source === 'chain'`.
- Missing or unknown sources are treated as unverified.
- Cash-out preview, submission, settlement preflight, B2C payout initiation, manual withdrawal payout, and admin retry reject unverified or fallback pricing.
- Temporary verification failure preserves queued signatures and leaves an already-broadcast sale retryable in `pending_review`.
- `market_price.raw` is sanitized integer-cent diagnostic data.

`mallchain-os-v14/src/services/marketPrice.ts` mirrors the chain constants. `marketPriceApi.ts` normalizes decimal REST quotes without applying a second cents conversion.

## Upgrade Rehearsal

The rehearsal used only `/tmp/mallchain-upgrade-rehearsal-20261129`. It began with legacy application state containing:

```text
buy_price: 11
sell_price: 10
total_buy_volume: 123
total_sell_volume: 45
last_update_height: 0
```

A real governance proposal named `crosschain-ics20-v2` passed and scheduled height 67. The legacy binary halted with:

```text
UPGRADE "crosschain-ics20-v2" NEEDED at height: 67
```

The maintained binary was then started against that same disposable data directory. It logged:

```text
applying upgrade "crosschain-ics20-v2" at height: 67
migrating module crosschain from version 1 to version 2
migrated crosschain custody state to v2
committed state height=68
```

The on-disk upgrade metadata records the first upgraded commit at height 68. The completion key at height 68 contains `0x01`, and crosschain's persisted consensus version is `2`.

### Persisted Post-Upgrade Evidence

Read-only ABCI snapshots were taken after the chain resumed. The node continued beyond height 2600.

| State | Verified value |
| --- | --- |
| Buy / sell | 62 / 58 cents |
| Historical volume diagnostics | 123 / 45 preserved |
| Pricing activity cursor | `initialized: true`, all counters 0 |
| Activity-window version | 1 |
| Activity counters | transactions 0, volume 0, active users 0, engagement 0 |
| Price impact multiplier | -50 after empty pricing ticks |
| Activity reset height | 68 |
| Crosschain consensus version | 2 |
| Upgrade completion height | 68 |
| Crosschain module account | `mall1ku7q4tzvresxcmjftkzgr934tektxqupveha94` |
| Module account number / permissions | 8 / none |
| Block production | resumed and continued |

The raw market-price value decoded to buy 62, sell 58, total buy volume 123, total sell volume 45, and update height 1700 at the captured pricing tick. The raw activity value decoded to zero activity counters, impact -50, and reset height 68. Repeated empty pricing ticks did not increase the quote.

The rehearsal fixture contained no trade history, so preservation of existing trades could not be demonstrated by that fixture. App-level tests seed an actual `TradeHistory` record and verify it survives normalization unchanged.

### Critical Store-Loader Correction

The first upgraded binary attempt failed to load the halted chain:

```text
panic: failed to load latest version: failed to load store:
initial version set to 68, but found earlier version 1
```

The cause was marking the already-existing `crosschain` store as `StoreUpgrades.Added`. The supported legacy binary already mounts that store. Adding it again changed IAVL's expected initial version above its first persisted version.

The corrected `storeUpgradesForUpgrade("crosschain-ics20-v2")` returns `nil`. The regression test `TestCrosschainUpgradeDoesNotRemountExistingStore` now asserts that neither this plan nor the earlier v2 plan remounts an existing store. The corrected binary completed the rehearsal.

This distinction is mandatory for deployment: a chain topology that predates the crosschain module needs a different plan name and an explicit store-addition entry. The current plan must not add the existing store.

## Disposable Cosmos IBC Proof

Topology:

```text
mallchain-ibc-local-1  <->  gaia-ibc-local-1
Mallchain 07-tendermint-0 / connection-4 / transfer/channel-0
Gaia      07-tendermint-0 / connection-0 / transfer/channel-0
```

Both channel ends were independently queried through Hermes and reported:

```text
state: OPEN
ordering: UNORDERED
version: ics20-1
counterparty: transfer/channel-0
```

### Outbound Transfer

```text
amount: 100000stake
source chain height: 1884
destination voucher denomination:
ibc/C053D637CCA2A2BA030E2C5EE1B28A16F71CCB0E45E8BE52766DC1B241B77878
destination received: true
acknowledgement present: true
source packet commitment removed: true
```

### Voucher Return

```text
amount returned: 40000 voucher
source chain height: 1901
native 40000stake unescrowed on Mallchain: true
acknowledgement present: true
remaining Gaia voucher balance: 60000
```

The return burned the voucher before releasing native custody. `100000 - 40000 = 60000` reconciles the remaining voucher balance.

### IBC Toolchain Provenance

Official release archives were downloaded and their SHA-256 values checked:

```text
3582136824ac1984c8884b310c63940a1489f091fa45faca38ed80e5dfe7d51b  hermes-v1.13.3-x86_64-unknown-linux-gnu.tar.gz
41cf7dc80142d25cea29599f60bfdffabb13f6800fc45f9d0e3d39761a8ea125  gaiad-linux-amd64-v28.3.1.tar.gz
```

Detached release signatures were not verified.

The Hermes `v1.13.3` archive reports:

```text
hermes 1.13.2+bab3b80
```

That discrepancy remains unresolved and must be disclosed. Gaia is `v28.3.1`, built with Go 1.25.7, Cosmos SDK v0.53.4, ibc-go v10.7.0, and CometBFT v0.38.23.

The local proof used only synthetic `stake` on disposable chains. It is not proof of public-testnet operation, production relayer resilience, non-Cosmos transfers, or real-funds custody.

## Regression Verification

The final full Go suite passed after the store-loader correction:

```text
/usr/local/go/bin/go test ./... -count=1
22 tested packages passed
71 packages reported no test files
0 failures
```

Focused upgrade tests also passed:

```text
/usr/local/go/bin/go test ./app -run 'Upgrade|Crosschain' -count=1
ok marketplace/app
```

The final focused race suite passed across the upgrade, pricing, and IBC packages:

```text
/usr/local/go/bin/go test -race ./app ./x/mlcoin/keeper ./x/crosschain/keeper ./x/crosschain/ibc -count=1
ok marketplace/app                       12.274s
ok marketplace/x/mlcoin/keeper            3.093s
ok marketplace/x/crosschain/keeper        1.832s
ok marketplace/x/crosschain/ibc          24.872s
```

The final focused backend regression set, covering 12 pricing and withdrawal suites, passed:

```text
12 suites passed
119 tests passed
```

The final full backend suite passed after the route-level retry regressions were added:

```text
npm test -- --runInBand --forceExit
155 suites passed
1775 tests passed
0 failures
```

Jest required `--forceExit` because asynchronous handles remained open after all assertions completed. No test was skipped or marked todo.

Other previously completed maintained-tree regression results:

```text
Frontend: 120 files passed, 1 skipped; 2038 tests passed,
          8 skipped, 8 todo
Frontend typecheck and production build: passed
Relevant git diff --check: passed
```

The maintained local backend was restarted after these changes. `http://localhost:4000/api/health` returned HTTP 200 with `{"status":"ok"}`, and the startup log confirmed `Server listening` on port 4000 and `Background workers started`. Read-only checks against the running legacy chain returned buy/sell `0.62/0.58` KES with `fallback: false` and `source: onchain`; `/api/market/price` preserved integer-cent raw diagnostics `62/58`, and `/api/blockchain/overview` reported the price source as `onchain`. No financial transaction was submitted. The local frontend returned HTTP 200, and the existing legacy chain was still producing blocks and not catching up; no chain process was restarted or upgraded.

## KYC and Admin Work Completed in the Same Workstream

KYC upload now accepts PNG, JPEG, and PDF up to 10 MB, checks the declared MIME against the byte signature, writes owner-prefixed files with mode `0600`, supports authenticated drafts, and returns actionable upload errors. Camera capture attaches the media stream only after the video element mounts, enforces a secure context, cleans up tracks and object URLs, rejects stale async results, and supports retry.

A real Chromium flow using only synthetic camera and upload fixtures passed: camera frames were ready, both uploads returned HTTP 200, review contained both files, the draft cleared, no KYC submission occurred, and persisted files were mode `0600`. Fixtures were deleted afterward.

All ten admin categories were checked at 1440 px and 390 px. Verification covered one main landmark, a working skip link, mobile drawer focus trap and Escape behavior, inert background content, reduced motion, responsive table containment, long-value wrapping, live-data states, and absence of console errors, HTTP errors, and page-level horizontal overflow.

## Deliverables and Artifacts

Maintained verification binary:

```text
/tmp/marketplaced-pricing-ibc-verify
SHA-256 9bc7585841c3a6473ed8970b5a47bef3c8fe91a2a750400c2346351dab5ea7af
```

The binary was not deployed to the live node.

Legacy rehearsal binary:

```text
/tmp/mallchain-upgrade-rehearsal-20261129/marketplaced-legacy
SHA-256 2a9528703c8db5e1589069a4e82566bf261314c8b522a33a15f7b32ba32c4f82
```

Local IBC binaries:

```text
Hermes SHA-256 ed8d57781f57a93e74259c12c8feee661b9633c882307f3a6236e41dbf5ffe35
Gaia   SHA-256 b6ccd64aaf940e2d1c23e6247975fd00f10d51f1cd003261873fcff3d12a15b1
```

Production frontend archive:

```text
mallchain-frontend-production-20261129_184547.zip
SHA-256 acf4870215875af3e962450d2ed2b3a0b83ee7bad1e145cb4c0529422f275b1a
```

`unzip -t` passed. The archive contains `index.html`, `.htaccess`, `.well-known/security.txt`, and `assets/` at its root.

Disposable evidence remains under:

```text
/tmp/mallchain-upgrade-rehearsal-20261129
/tmp/mallchain-ibc-verify-20261129
```

These are temporary local directories, not durable production backups.

## Deliberate Limits

- The live chain remains on the legacy binary and has not received the pricing correction or crosschain v2 migration.
- No exact live-state export has been used for an upgrade rehearsal.
- Only Cosmos-compatible IBC v1 / ICS-20 was proven. IBC v2 transfer remains disabled and fails closed.
- No Ethereum, Solana, Bitcoin, or other non-Cosmos adapter exists.
- No public testnet, public relayer, limited-value canary, or production monitoring period has been completed.
- Hermes release naming and runtime version disagree; detached release signatures were not checked.
- Authoritative bridge records are retained for auditability. Long-term storage growth remains an operational concern.
- Ambiguous legacy local custody is not speculatively refunded without packet or ownership evidence.
- Vault remained sealed. No real funds were moved.

## Required Next Steps Before Production

1. Review the separate upgrade runbook, especially the prohibition on adding the existing crosschain store.
2. Export and rehearse against an exact live-state snapshot in an isolated environment.
3. Obtain explicit authorization for governance submission, validator coordination, binary replacement, and the maintenance window.
4. Stage the verified binary on every validator before scheduling the halt; disable automatic restart/healing that could launch the legacy binary.
5. Coordinate the governance proposal, votes, halt, binary swap, and resumed-block verification.
6. Verify price, cursor, activity counters, crosschain version, module account, IBC state, backend provenance, and cash-out behavior after the upgrade.
7. Deploy the matching backend and frontend, then run a monitored public-testnet and limited-value canary before production IBC enablement.

The deployment procedure and rollback warning are in `MALLCOIN_CROSSCHAIN_ICS20_UPGRADE_RUNBOOK_2026-11-29.md`.
