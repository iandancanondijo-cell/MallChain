# Chain fix window — deployed 2026-12-08 10:46Z

Binary: `build/marketplaced` (linux/amd64, `-s -w`, version string
`chainfix-20261208`, sha256 `790d2ffb019929a4240a1099…`). The previous binary is
preserved as `build/marketplaced.pre-chainfix-20261208` (sha256
`00263d8289da4353…`). Owner authorized both the changes and the swap + restart;
the deployment record is in "Post-swap verification" below.

## What the bundle carries

| # | Change | File | Fixes |
|---|--------|------|-------|
| 1 | Register `dex`, `marketplace`, `crosschain` module accounts | `app/app_config.go` (`moduleAccPerms`) | F1 — messages aborted after gas |
| 2 | Fee revenue goes to the fee collector, not the keyless `treasury` address | `x/mlcoin/keeper/end_blocker.go` (`DistributeFees`), `x/mlcoin/keeper/query_treasury.go` (`GetTreasuryBalance`) | F2 — revenue trap |
| 3 | `FeeRateBps` / `FeeSplitPercent` honoured instead of hardcoded `/100` and `/2` | `x/mlcoin/keeper/end_blocker.go` (`AccumulateFees`, `DistributeFees`) | params were advisory only |
| 4 | 64 MB linear-memory cap actually enforced; instantiate gas billed to the tx | `x/wasm/keeper/wasm_vm.go`, `x/wasm/keeper/keeper.go` | OOM vector, unbilled CPU |
| 5 | Conversion-rate bound comments corrected to the real fixed-point scale | `x/mlcoin/types/params.go`, `x/mlcoin/keeper/keeper.go` | docs said 0.1–10.0, values are 0.001–100 |

### 1. Unregistered module accounts (F1)

`auth` builds its module-address map **only** from `moduleAccPerms`. For a name that
isn't in that list, `authtypes.NewModuleAddress("dex")` returns a valid-looking
address that `auth` knows nothing about, so `bank`'s
`SendCoinsFromModuleToModule`/`…ToAccount` **panics**. `baseapp` recovers the panic,
so the transaction fails with an internal error **after the sender has paid gas** —
no halt, but a paid failure on every attempt.

Backend-side neutralisation shipped first and is live now:
`backend/src/services/chainCapability.js` rejects those 10 message type URLs with
HTTP 501 before any broadcast, so users spend no gas while the node can't execute
them (verified live, `docs` in the relay headers). Item 1 removes the root cause so
the gate can be lifted later.

### 2. The treasury trap (F2)

`DistributeFees` paid the protocol's fee share to `NewModuleAddress("treasury")`.
`treasury` is not in `moduleAccPerms`, so `bank` wrote those coins onto a **plain
`BaseAccount` with no key behind it**. Live evidence, read directly from the store:

```
$ curl -s http://localhost:1317/cosmos/auth/v1beta1/accounts/mall1vmafl8f3s6uuzwnxkqz0eza47v6ecn0tznkrak
{"account":{"@type":"/cosmos.auth.v1beta1.BaseAccount","account_number":"18","address":"mall1vmafl…","pub_key":null}}

$ curl -s http://localhost:1317/cosmos/bank/v1beta1/balances/mall1vmafl8f3s6uuzwnxkqz0eza47v6ecn0tznkrak
mlcoin=470835
```

470,835 of the 941,666 total `mlcoin` bank supply — **50.0% of the denom** — is
unreachable at that address. Nothing can sign for it.

`scripts/health-guard.sh` (`check_trapped_treasury`) now reports that balance every
10 minutes and warns past `TRAPPED_TREASURY_WARN` (default 600000), so further
growth is observable instead of silent. That is advisory only; it never sets STATUS.

The fee collector was chosen as the new sink because `distrtypes.ModuleName` is
second in `BeginBlockers` (`app/app_config.go`), so `x/distribution`'s
`AllocateTokens` drains it every block — revenue there is spent, not parked. See
"Owner decision: which treasury sink" for the alternative.

### CRITICAL — do not "fix" the trap by registering `treasury`

Adding `{Account: "treasury", …}` to `moduleAccPerms` **will panic the chain**, not
free the funds: `AccountKeeper.GetModuleAccount("treasury")` resolves the existing
`BaseAccount` at account number 18 and panics with *"account … is not a module
account but must be"*. Because `DistributeFees` runs in `EndBlock`, that is a
consensus halt on the next fee distribution, not a failed transaction.

Recovering the 470,835 needs a **state edit** (`marketplaced` export → convert that
account's type in `auth.genesis_accounts` → import → restart from height 0, or an
`mm`/`rocksdb` in-place rewrite). That is a separate, riskier operation with its own
backup and rollback plan; it is deliberately **not** part of this bundle.

## Live behaviour-delta check (2026-12-08, height 219,599)

Read from the store, not from the code defaults — so items 3 and 5 are confirmed
against what the chain actually runs:

```
p_mlcoin_intervals = {"dynamic_pricing_blocks":100,"emission_tick_blocks":12000,
  "conversion_tick_blocks":12000,"staking_lock_blocks":1555200,"blocks_per_day":17280,
  "blocks_per_month":129600,"reward_divisor":18250,"fee_rate_bps":100,
  "fee_split_percent":50,"activity_window_version":1}

p_mlcoin_params (protobuf) = min_stake_amount 18250, mlpts_per_mlcns 3200000,
  min_conversion_rate 1000, max_conversion_rate 100000000
```

- `fee_rate_bps = 100` → 1%; `fee_split_percent = 50` → 50/50. **Item 3 is a no-op at
  today's values** — it only stops the params being ignored, it does not change fees.
- Item 2 changes where the *next* distribution lands. Both accounts are currently
  empty (`fee_collector` 0 mlcoin, `mlcoin` module account 0 mlcoin), so there is
  nothing to migrate.
- `dex` / `marketplace` / `crosschain` module addresses return
  `rpc error: code = NotFound … key not found` → registering them creates proper
  `ModuleAccount`s on first use. No existing-account collision, unlike `treasury`.
- Live conversion bounds are 0.001–100.0 MLCNS per MLPTS against a 3.2 default ratio:
  the oracle may propose up to ~31× the intended rate. Not changed by this bundle
  (params, not code) — recorded as a governance follow-up.

### Probe commands that work on this node

`POST /abci_query` on CometBFT 0.38.19 silently drops `path` here (the app answers
`code 6 "no query path provided"`), and the `params` object must be nested. Use the
GET form with the key as a quoted raw string:

```bash
q() { enc=$(python3 -c "import urllib.parse,sys;print('%22'+urllib.parse.quote(sys.argv[1],safe='')+'%22')" "$2")
  curl -s "http://localhost:26657/abci_query?path=%22%2Fstore%2F$1%2Fkey%22&data=$enc&prove=false" \
  | python3 -c "import sys,json,base64;r=json.load(sys.stdin)['result']['response'];print(base64.b64decode(r['value'] or b'') or '<ABSENT>')"; }
q mlcoin p_mlcoin_intervals   # also: mlcoin p_mlcoin_params, badge p_badge, mallpoints p_mallpoints_params
```

Note `badge/p_badge` and `mallpoints/p_mallpoints_params` return **`<ABSENT>`** —
those params were never written, which is why issuance is disabled (F3, task #62).

## Test status at preparation time

```
go build ./...                      clean
go test ./x/...  -count=1           ok (all 19 packages, including x/mlcoin/keeper, x/wasm/keeper)
go test ./app/... -count=1 -run …   ok  (excludes app/sim_test.go — long-running simulation)
```

`TestGenesis` in `x/mlcoin/keeper` **was failing at HEAD before this bundle** (the
test seeded blank wallet addresses and asserted `ExportGenesis` preserves them, while
`ExportGenesis` deliberately backfills `Address` from the store key). Verified by
reverting the bundle's three files to `HEAD` and re-running. Fixed here as a
test-only change; the implementation is left as documented.

Not yet run for this binary: `app/sim_test.go`, and no replay of live blocks (the
chain has no `cmd query`, and a state-sync replay needs a copy of `blockchain_working`).

## Why the swap is the risky part

1. `scripts/health-guard.sh:217-220` restarts `$REPO/build/marketplaced` whenever the
   node is down. **Overwriting `build/marketplaced` is therefore equivalent to
   authorizing a restart** — the guard will take it within one 10-minute pass. That
   is why the new binary was built to a separate filename.
2. A cold restart loses indexed tx history (this has already happened twice:
   pre-height-58,457 is unrecoverable). Expect the explorer's tx list to restart from
   the new height unless `tx_index` is rebuilt from blocks.
3. `pgrep`/`pkill` on `marketplaced` from a shell tool matches the shell's own command
   line — kill by PID, or use `pgrep -x marketplaced`.
4. The node takes ~10-20 s to bind `:1317`/`:26657` after start; an immediate health
   check returning `000` is normal, not a failure.
5. `--minimum-gas-prices 0.01stake` and `--home blockchain_working` must be preserved
   exactly (see `docs/user-guides/10`). gRPC on 9090 must stay off — it kills :1317.

## Window procedure (executed 2026-12-08; kept as the recipe for the next one)

1. **Back up first.** Stop nothing yet. Take the crash-consistent chain backup used
   before (`scripts/…` + `blockchain_working` → the SanDisk nightly target), plus
   `mongodump` of `marketplace` on **27020**. Verify the backups are non-empty before
   continuing.
2. `cp build/marketplaced build/marketplaced.pre-chainfix-20261208`
3. `cp build/marketplaced.chainfix-20261208 build/marketplaced`
4. Restart the node in the window (kill by PID, then the guard's own start line, or
   `scripts/start_blockchain.sh`).
5. Watch `/tmp/chain.log` for the first 30 blocks. Any `panic:` line → roll back
   immediately.
6. Run the post-swap verification below before declaring the window closed.

## Rollback

`cp build/marketplaced.pre-chainfix-20261208 build/marketplaced` and restart. The
bundle only **adds** module accounts and moves a coin destination, so state written by
the new binary (the three new `ModuleAccount`s, fee-collector balance) is inert for
the old binary — it never reads them. The one-way door is a `treasury` registration,
which this bundle does not do.

## Post-swap verification

Executed 2026-12-08. Baseline captured before the stop: height **219,807**, node
stopped cleanly with SIGTERM at **219,872**, trapped treasury 470,835 mlcoin, supply
941,666 mlcoin, fee collector empty. Three backups taken first (`~/chain-backups/
20261208-chainfix/`: mongodump, live `data` tar, clean `blockchain_working` copy after
the stop). Guard silence held for the whole window via `flock /tmp/health-guard.lock`.

Verified after the swap:

- Node PID 45889 running `build/marketplaced`, producing blocks from 219,886 onward;
  at 220,009 `catching_up=false`, one block / ~6 s, **no `panic` in `/tmp/chain.log`**
  (the only match is the `--log_level … panic` help string).
- Swap carries the fix: `grep -ac "Failed to route treasury share to the fee collector"
  build/marketplaced` = 1; the preserved pre-chainfix binary = 0.
- Live tx on the new binary: `MsgSend` (faucet → faucet, 1 stake, fee 2000 stake,
  gas_used 67,733) landed at height **220,001** with `code:0`,
  hash `15D2C4A5C83477110DEA8B3FD73D8618194466FFD4726880C6C6A74384EE7E81`, and the
  `coin_spent`/`coin_received`/`tx_audit` events are present. `fee_collector` balance is
  empty **again** afterwards, which is the expected steady state: `x/distribution`
  drains it at the next BeginBlock (community pool 1,225,596.88 stake).
- `GET /cosmos/auth/v1beta1/module_accounts` now lists `crosschain` (#52), `dex` (#53),
  `governance` (#54), `interchainaccounts` (#55) and `marketplace` (#56) alongside the
  pre-existing `mlcoin`/`fee_collector`/`gov` — i.e. the running binary's
  `moduleAccPerms` really does contain the three F1 names.
- **Do not read `/accounts/{dex|marketplace|crosschain}` as the test.** They still
  return `NotFound` ("key not found"), and that is correct: `module_accounts` is a
  **query**, and the account rows it shows are synthesized on a branched store that is
  never committed. The durable row is written the first time a transaction moves coins
  *into* the module (`SendCoinsFromAccountToModule` → `authKeeper.GetModuleAccount` →
  `SetAccount`). What the fix actually buys is at `x/bank/keeper/keeper.go:262-283`:
  `SendCoinsFromModuleToAccount` needs only `GetModuleAddress(name)` to be non-nil, so
  the F1 panic becomes a normal `insufficient funds` error once the module has funds.
- `./scripts/health-guard.sh` after releasing the lock → 10/10 green, indexer head
  equal to chain height, `OK trapped-treasury (470835 …) (+0 since last pass)`.
- Zero contracts are stored on chain (`GET /marketplace/wasm/v1/contracts` → `[]`), so
  item 4's 64 MB cap has no deployed code to break.
- The mlcoin EndBlocker still ticks on the new binary:
  `GET /tmp/marketplace/mlcoin/v1/market/price` → buy 62 / sell 58,
  `last_update_height 220000` (the `dynamic_pricing_blocks = 100` branch), and
  `/tmp/marketplace/mlcoin/v1/params` still reads min_stake 18250, mlpts_per_mlcns
  3,200,000, bounds 1,000–100,000,000. Raw `p_mlcoin_intervals` is unchanged
  (`fee_rate_bps 100`, `fee_split_percent 50`, `activity_window_version 1`). Note the
  REST prefix really is `/tmp/marketplace/…` — the gateway pattern is generated from
  `{"tmp","marketplace","mlcoin","v1","market","price"}`, so `/marketplace/mlcoin/v1/…`
  answering code 12 is a wrong path, not a broken node.

## Follow-up: the 228,000 distribution tick

- **Fee sink fired, 2026-12-09 01:40:32Z, height 228,000.** Three independent readings,
  taken 2026-12-09 at height 231,035:
  1. `feesAccumulated/value/` now decodes to **only** field 4,
     `last_distribution_time = 1796780432` = **2026-12-09T01:40:32Z**, which is the timestamp
     of block 228,000 itself (`/tmp/chain.log`: proposal for 228,000 at 01:40:37Z). All three
     fee counters are absent, i.e. zero. `LastDistributionTime` is written at
     `end_blocker.go:625`, *past* the `totalFees == 0` early return at `:505`, so the tick
     had a non-zero pool (it read 10,206 at height 219,914) and reset it.
  2. The dead treasury account holds **470,835 mlcoin exactly** — unchanged. Had the old
     `NewModuleAddress("treasury")` sink still be in force it would have grown by the
     treasury half (~5,103). The half went somewhere reachable instead.
  3. That somewhere is visible: `GET /cosmos/distribution/v1beta1/validators/mallvaloper130ec9…/outstanding_rewards`
     = `mlcoin 5016.62`, `commission` = `mlcoin 501.662` — 10% of it, i.e. mlcoin really is
     transiting fee collector → `AllocateTokens` → validator rewards. (The delegator-side
     routes are unusable here: `/delegators/{addr}/rewards` → 400, `/withdrawal_address` →
     501, and note a `valoper`→`mall` swap must be re-encoded, not string-replaced — the
     checksum differs. `bank/balances/{fee_collector}` reads `[]` because BeginBlock drains it
     every block, so an empty collector is the healthy state, not a missing payment.)
- `/tmp/chain.log` (which spans from 19:14 on 2026-12-08, so it covers 228,000) has **0**
  occurrences of each of: `Failed to distribute accumulated fees`, `Failed to route treasury
  share to the fee collector`, `Failed to mint accumulated fees for distribution`,
  `Failed to send staker rewards`.
- One thing that verification exposed, unrelated to this bundle: the pricing circuit breaker
  fires on **every** 100-block pricing tick — 94 of 94 occurrences in this log, latest at
  height 231,000, always `requested_pct=50 capped_pct=10` — while `total_buy_volume` and
  `total_sell_volume` are both `0`. Reading `end_blocker.go:233-288` shows this is **the
  designed idle path, not a fault**: an empty window scores `EngagementScore = 0`, so
  line 246 gives `-(300 - 0)/6 = -50` — the maximum *downward* impact — the breaker caps it
  at 10%, and `clampPrice(..., base, …)` pins the result back at base, which is why price
  reads 62/58 instead of decaying away. Two real wrinkles follow from that, neither urgent:
  the WARN is spurious log noise on a healthy idle chain, and the log prints the absolute
  value (`impactPct` at line 262), so it cannot distinguish the idle -50% from a hypothetical
  +50% spike. The honest gap this leaves is that the upward branch has never been observed
  responding to real volume — the "dynamic" in dynamic pricing is still unproven in
  production, not because it is broken but because nothing has traded.
  Corroborated straight from state, the only way to see it since there is no REST route for
  these metrics: `abci_query /store/mlcoin/key "activityMetrics/value/"` decodes to
  `total_transactions`/`total_volume`/`active_users`/`engagement_score` all **absent (0)**,
  `price_impact_multiplier = **-50**`, `last_reset_height = 221600`, `current_period = "daily"`.
  So the signed intent is -50, the applied move is the -10% cap, and the floor alone keeps
  62/58 upright. Also note the "daily" window has not rolled since height 221,600 while the
  chain is past 231,000 — the reset is driven by `BlocksPerDay`, not wall clock.

Still pending, by design:

- **The 501 gate stays up.** `GET /marketplace/dex/v1/pools` returns
  `{"pools":[], "total":"0"}` — with no pool there is no way to prove `MsgSwap` or the
  escrow/crosschain paths end-to-end, so lifting the gate would be a claim the chain
  can't back. Remove `backend/src/services/chainCapability.js` entries only after a
  pool exists and one real `MsgSwap` lands with `code:0`.

## Not fixed by this bundle

- **F3 / #62** — badge and mallpoints issuance stay disabled; the params keys are
  absent and only a governance `MsgUpdateParams` (authority =
  `mall10d07y265gmmuvt4z0w9aw880jnsr700j33x75m`) can write them. Prepared in
  `scripts/gov-set-issuers.js`. Re-checked against live state on 2026-12-08, and the
  blocker is key custody, not code: **100% of bonded power (1,000,000,000 stake, all
  shares) is delegated by `mall130ec9f903l5ylmztxzwzawpywy2s43xrfwfplu`**
  (`mallvaloper130ec9…`, `BOND_STATUS_BONDED`, not jailed). The treasury ops account
  `mall1u9mqk…` holds 1,151,997,846 stake but **0 delegated**; `mall13ajr9…` holds
  4,996,213 but **0 delegated**. The tally is stake-weighted, so both would abstain.
  None of the four mnemonics in `backend/.env` (FAUCET / TREASURY / OPERATOR /
  ALLOW_OPERATOR) derives that address, the binary exposes **no `keys` subcommand**, and
  `blockchain_working/` has no `keyring*` directory — so the deciding YES needs the
  validator-owner seed phrase, which is not on this machine.
- The trapped 470,835 mlcoin (state edit, above).
- The 0.001–100 conversion-rate bounds (params change).
- **`MsgBurnMallcoin` was dropped by the swap (discovered during verification, not a
  break).** Enumerating the wire names in both binaries:
  `grep -aoE "marketplace\.mlcoin\.v1\.Msg[A-Za-z]*"` shows the preserved pre-chainfix
  binary registers `MsgBurnMallcoin`/`MsgBurnMallcoinResponse` and the new one does not —
  because the burn keeper (`x/mlcoin/keeper/msg_server_burn.go`) exists only in the
  archived live tree, not in this branch. Nothing broadcasts it, so no live path changed.
- **The real burn defect predates the window.** The branch's
  `backend/src/services/burnTxBuilder.js` broadcast `/marketplace.mlcoin.v1.MsgBurn` — a
  type URL **neither** binary ever registered — with a whole-coin display figure where the
  chain expects base units, and a fee built from `Number('0.01stake')` (NaN).
  `sellBurnService.js` wrapped that call in a `catch` that only logged, and
  `sellExecutionService.js` then wrote `notes: 'burn workflow completed'` plus a
  `burn_recorded/success` activity row regardless. So the 30% cash-out burn no-oped
  silently **in this branch** while its treasury ledger described the coins as
  destroyed. ~~and prod has no cash-outs yet, so no user is affected~~ — **that
  clause was wrong, corrected 2026-12-09 from live state**: the deployed backend
  (the archived live tree) had already cash out and burned for real, so the branch
  defect was never the production picture. See §Production's one real burn below.
  The *deployed* backend runs from the archived live tree, which already signs the
  correct `MsgBurnMallcoin` — the failure there is only that the running binary does
  not register it.
- **Fixed in this branch (2026-12-09), verified not asserted.** Ported from the live tree:
  the proto RPC + messages, `x/mlcoin/types/tx.pb.go`, the codec registration,
  `EventTypeBurn`/`AttributeKeyBurnedTotal`, `msg_server_burn.go` and its tests (minus the
  activity-position write, which has no ledger in this tree); plus `mlcoinProto.js`,
  `burnTxBuilder.js`, `supplyService.js`, `utils/signingKeys.js`, `sellBurnService.js`,
  the `MallcoinSale` burn-status fields and the three burn suites.
  `go build ./...` is clean, `go test ./x/mlcoin/...` passes (7 burn tests, incl. a wire-name
  pin), and the 3 ported JS suites are 27/27 green with 38 green in the adjacent
  quote/sell/buy/calculator suites. A scratch binary from this tree
  (`go build -o /tmp/marketplaced-burn-66 ./cmd/marketplaced`) carries 83
  `MsgBurnMallcoin` name hits where the running one carries 0.
- **What that did NOT buy at the time.** Production still ran `build/marketplaced`
  (sha `790d2ffb`, version `chainfix-20261208`) after this window, so a cash-out burn
  failed **loudly**: `sale.burnStatus='failed'`, `burnError` from the chain, a
  `reconciliation` treasury row saying `BURN DID NOT EXECUTE`, and a `burn_failed`
  liquidity activity row instead of the old false `burn_recorded`. Making the burn
  actually land needed a binary cut from this tree swapped in during an approved
  window — **that window was authorised and executed on 2026-12-09 at 14:12Z, see
  §Second window.**
- Deploy-time validation of stored WASM: `StoreCode` checks size only, so an invalid
  binary is still accepted and fails at first call.
- `x/wasm` still has no signing path for `MsgStoreCode` from the backend.

## Owner decision: which treasury sink

Item 2 sends protocol revenue to the **fee collector**, which `x/distribution` then
pays out to the bonded validator (plus community tax) at the next BeginBlock. That
makes revenue *reachable* but not *reserved* — with one validator it lands in the
operator's own staking rewards.

Alternative, also codeable in this window: keep the treasury share inside the
`mlcoin` module account (already registered with `Minter`/`Burner`), so it accrues as
a protocol reserve that only an mlcoin keeper path can move. This preserves reserve
semantics at the cost of needing an explicit spend path for treasury-funded jobs.

The current bundle takes the fee-collector route because it reuses an existing,
already-spent pipeline and adds no new authority. Say the word and item 2 is a
five-line change before the binary is cut again.

## Second window (2026-12-09 14:12Z): the burn binary swap

Authorized explicitly by the owner ("go ahead with the binary swap for #66"), which is
the form this decision has always required — the Dec-8 section's "none was scheduled
here" was correct at the time it was written.

### What moved

`build/marketplaced`: `chainfix-20261208` (sha `790d2ffb…`, 126,542,008 B, **0**
`MsgBurnMallcoin`) → a build of this branch's HEAD `c787f930`, version label
**`burn-20261209`**, sha256 `75d327921e07cb42…`, 126,574,776 B. The replaced binary is
preserved as `build/marketplaced.pre-burn-swap-20261209` and the candidate kept as
`build/marketplaced.burn-20261209`; nothing was deleted.

Downtime: **2 s** to exit plus relaunch, **16 s** with no block produced, height
220,703 → 220,704, no rollback. Re-measured later the same day (this is the current
production state, not a remembered one): `pgrep -x marketplaced` → pid 505319,
`readlink /proc/505319/exe` → `MarketplaceBlockchain-Mallchain/build/marketplaced`,
`sha256sum` of that exe `75d32792…`, `strings -a … | grep -c MsgBurnMallcoin` → **44**,
`/status` → height 221,397, `catching_up=false`.

### Why adding the registration cannot fork the chain

The Dec-8 recipe's strongest pre-check was `module-hash-by-height` run with both
binaries against a copy of the live `data/`. **It was not re-run in this window**, and
the substitute evidence is weaker in one specific way, so record it as such:

- `git diff 98ace11b..HEAD -- x/ app/ cmd/ proto/` is **purely additive** — proto
  messages appended, `x/mlcoin/types/codec.go` +1 implementation registration, a new
  handler file, new event constants. `app/` is untouched, and the only removed lines in
  the whole diff are the recompressed `fileDescriptor` bytes inside `tx.pb.go`.
- Binary-level name enumeration: `strings -a | grep -oE 'marketplace\.mlcoin\.v[0-9]+\.Msg[A-Za-z]+'`
  → **334 → 336**, the delta being exactly `MsgBurnMallcoin` + `MsgBurnMallcoinResponse`.
  Nothing renamed, nothing dropped.
- The candidate therefore adds a *new* route to an existing router. A message no client
  broadcasts cannot alter blocks that were produced before it is broadcast.

The residual gap: with one bonded validator (100% of power, see §Not fixed → F3) there
is no second node whose app hash could disagree, so a state-machine divergence would not
be self-detected here. App-hash continuity across the boundary is the real check — and
because the same single node keeps producing, that continuity proves the new binary
resumed the old one's committed root, nothing more. Use `module-hash-by-height` next
window; it is the step that closes this gap in one command.

### App-hash continuity

Cosmos convention on this chain: block `N`'s `header.app_hash` is the state after block
**N−1**, so never compare the naive way. Pre-stop `/status` at 220,703 read `2422FBCB…`;
after the restart the handshake reported `hash=5A317B5F height=220703`, and
`/header?height=220704` indeed carries `5A317B5F`. Same root across the swap — the new
binary resumed the old one's state instead of rebuilding it. (`/header?height=` returns
`result.header.app_hash`, not `result.SignedHeader…`.)

### Live execution proof

1. Gas **simulation** of the burn returned 53,806 — the route resolves and the handler
   runs in a branched store, so zero state change.
2. A real 1-base-unit burn then went through the production module
   (`backend/src/services/burnTxBuilder.js` → `sellBurnService` path, not a hand-built
   tx): tx `376C368A…` at **h=220,740**, `code 0`, gas_used 70,488.
3. State moved exactly as designed, read raw from the mlcoin store:
   `burned_total` **181,000,000 → 181,000,001**, `circulating`
   **4,499,819,000,000 → 4,499,818,999,999**, `total_supply`
   **670,000,000,000,000 unchanged** — a burn debits the module ledger and the
   circulation counter, never x/bank. Re-read at h=221,397 the same figures still hold,
   i.e. nothing has burned since and no drift appeared.
4. `/tmp/chain.log` shows `INF mallcoin burned … module=baseapp`;
   `tx_search` with `query="mlcoin_burn.amount=1"` returns exactly that tx; REST
   `GET /cosmos/tx/v1beta1/txs/<hash>` **and** RPC `/tx?hash=0x…` both decode it. So the
   `burnTxBuilder.js:31` comment claiming GetTx nil-pointer panics for custom mlcoin
   messages is false on this binary.
5. Post-swap `./scripts/health-guard.sh` (14:17:09Z): 10/10, exit 0, indexer head equal
   to chain height.

### Production's one real burn (and the correction it forced)

The paragraph above §Not fixed used to say production had no cash-outs, so the silent
burn no-op had cost nobody. Measured on-chain, that was wrong: the **deployed** backend
had already executed a burn for real.

- Mongo (`marketplace`, port 27020, re-counted 2026-12-09): `mallcoinsales` **1**,
  `withdrawalrequests` **1**, `b2cpayouts` 0, `treasuryledgers` 2.
- That sale: `d2dec203e4aeca2592ba2eaa`, createdAt 2026-12-06T17:40:59Z, `status
  broadcasted`, `burnAmount 181`, `burnStatus 'executed'`,
  `burnTxHash 2FEC84361D2EF1F813C45D837F7D583A386D343C31DACDA6863FD4C552AAFD0A`.
- The hash resolves in the tx index to **h=196,112 (2026-12-06T17:41:00Z)** carrying
  `mlcoin_burn{amount: 181000000, burned_total: 181000000, tx_id: TX-89}` — ledger and
  consensus agree to the base unit. That block was produced by the Dec-5 burn build,
  which is why it worked, and by the `chainfix-20261208` build it would not have.

So the honest statement is: the backend's sign → broadcast → poll path was already
proven against real money; what this window fixed is that **the binary the network
runs** can execute the message it is being sent.

### Bundle consequence: v6 replaces v5, and v4/v5 are archived

Every published bundle up to and including **v5** ships a binary with **0** burn
registration — not merely "an older build". A peer running one *accepts* a block whose
burn the proposer executed, but its own app rejects the message, so `burned_total` and
`circulating` diverge from the proposer's. That makes the swap a distribution event, not
just a local one:

- Built from commit `c787f930`, live genesis sha `ef6d3ba9…`, at height 220,761:
  **`mallchain-node-v6-burn-20261209`** (amd64 49,465,605 B / `ed661f1c41a5512c…`,
  arm64 43,748,766 B / `59133ee0d6ea4876…`, full 93,215,391 B / `6b2d4d46d64ad795…`).
- Installed **in the tree the download route actually reads** —
  `mallchain-main-56caea3e.archived-20261202/build/validator-bundle`. `backend/src/routes/downloads.js:109`
  resolves `ROOT` three directories up from `src/routes`, so a bundle built only inside
  this repo is invisible to `/downloads/node/`: the deployed backend runs from the
  archived live tree and that tree is the one whose `build/validator-bundle` is served
  (see §Production runs from the live tree in `docs/LIVE_TREE_MERGE_2026-12-09.md`).
  v4/v5 zips, their per-arch files and their stale `SHA256SUMS*.txt` were `mv`'d —
  nothing deleted — into `build/archive/pre-burn-20261209{,/zips}`.
- Verified over HTTP after the copy: `/downloads/node/` reports the v6 names for
  `amd64`/`arm64`/`full.zip`, all three route **206** with matching
  `Content-Disposition`, `/node/sha256sums.txt` lists only v6 paths, and `sha256sum -c`
  passes on every sidecar.
- One nuance worth keeping: the binary **inside** the amd64 zip is `f50a2543…` while the
  running one is `75d32792…`. Same size, same source commit, both stripped, both 44
  `MsgBurnMallcoin` hits — they differ only because the bundle step compiles separately
  (BuildIDs differ). So the bundle carries the same capability; do not chase the sha
  mismatch as if a wrong file had been zipped.

### Rollback

`cp build/marketplaced.pre-burn-swap-20261209 build/marketplaced` and restart under the
guard lock. State-wise this is safe rather than a one-way door, and the evidence is
historical rather than theoretical: the Dec-6 burn put `burned_total` at 181,000,000 at
h=196,112, and the burn-less `chainfix-20261208` build then read and produced from that
same state for the 831 blocks between its own start (219,872) and this window's stop
(220,703). Rolling back would make cash-out burns fail loudly again
(`burnStatus:'failed'` + the `BURN DID NOT EXECUTE` reconciliation row), which is exactly
the state §Not fixed describes.

### Two query-syntax traps this window hit, so the next operator does not

- `tx_search?query="event.type='mlcoin_burn'"` returns **total 0** on this node even
  though the events are indexed (`indexer = "kv"`, `tx_index.db` actively written).
  `event.type` is not a matchable key here. Use `mlcoin_burn.amount>=0`,
  `message.action='/marketplace.mlcoin.v1.MsgBurnMallcoin'`, or a
  `tx.height>=A AND tx.height<=B` range; the whole `query` must be a JSON string with
  single-quoted values, and per-tx events are at `result.txs[].tx_result.events`.
- `abci_query` on the mlcoin store needs `data` **quoted** (`data=%22emissionState%2Fvalue%2F%22`);
  an unquoted raw key now errors `invalid hex string`. Field map by decode: 1
  `total_supply`, 2 `circulating`, 8 `burned_total`.

### Guard lock, and the leak this method avoids

The swap body ran **outside** `flock -c`: a bounded holder
(`nohup flock /tmp/health-guard.lock -c 'sleep 240' &`) muted the healer while the node
was stopped, and the node was relaunched from the shell, so
`ls -l /proc/<newpid>/fd | grep -c health-guard.lock` = **0**. Measured here:
`flock FILE -c cmd` leaks the lock on **fd 21** and a `setsid` grandchild inherits it —
launching the node *inside* `flock -c` would have muted the watchdog indefinitely.
