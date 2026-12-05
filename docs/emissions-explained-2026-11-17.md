# How MLCNS emissions actually work

*Written 2026-11-17 against the merged tree at `mallchain-main-56caea3e`. Every
figure below is read out of the source that is in this repository, with the file
and line named so it can be checked. The companion report —
`docs/emissions-and-flow-sync-2026-11-28.md` — covers what was built on top of
this and what has been verified.*

> **Deployment status matters more than usual for this document.** Everything
> described here is what the *source* does. The last recorded deployment
> observation, on 2026-11-17, found a `marketplaced` binary older than the
> position ledger, so the live chain had no per-activity figures yet. The
> 2026-11-28 checks were offline and did not start or query a node; current
> deployment status is therefore unverified. See §9.

---

## 1. The short version

" emission" in this codebase means one specific thing: **`MintToWallet` raising
`EmissionState.Circulating`**. That is the only way new MLCNS comes into
existence as a spendable wallet balance. Everything else people reasonably
guess is "emission" — selling, buying, converting Mallpoints, burning, fee
distribution — either routes *through* that one function or is a different
denomination entirely.

The total is capped, the rate is pre-programmed, and the last recorded live
observation found the rate **entirely unspent** because the daily limit that
governs it was only correct in the newest source (§6). That observation has not
been refreshed by the offline 2026-11-28 checks. The source-level summary is:

- 670,000,000 MLCNS can ever exist as circulating supply.
- 160,000,000 of that was allocated at genesis, not emitted.
- The schedule allows 3,000,000/month now, halving every 36 months.
- As observed on 2026-11-17, production buys had emitted nothing through the
  schedule: buys were settled by transferring coins out of a treasury wallet
  instead of minting them (§7). This is a historical observation, not a fresh
  live reading.

## 2. The cap, and where the coins came from

`x/mlcoin/types/genesis.go:105`

```go
TotalSupply: 670000000000000, // 670M MLCN total
Circulating: 160000000000000, // 160M MLCN initial circulating
```

All amounts in this module are **base units** — 1 MLCNS = 1,000,000 base units
(`MicroUnitsPerMlcn`, `x/mlcoin/types/genesis.go:31`). KES amounts are in
**cents**. Getting these two mixed up has caused most of the historical
econometrics bugs in this repository, because some display figures arrive from
the chain in whole MLCNS while every stored amount is in base units.

The 160,000,000 MLCNS of opening circulating supply sits in wallets allocated at
genesis — `x/mlcoin/types/genesis.go:81` shows the founder allocation as
`Balance: 160000000000000, Locked: 160000000000000` (fully vesting-locked). That
supply has **no emission event behind it at all**. This is the single most
important fact for anyone auditing the numbers: a naive check of
`circulating == minted − burned` can never pass on this chain, and would report
a 160,000,000 MLCNS imbalance forever. The balance checker is therefore built as
a *delta from an anchored baseline*, not an absolute identity (§8).

Headroom is `670M − 160M = 510M MLCNS` of issuance capacity remaining.

## 3. The schedule: a halving table, not a formula

`x/mlcoin/types/genesis.go:8-26`

```go
// Phase 1 (months 1-36):    3,000,000 MLCNS/month
// Phase 2 (months 37-72):   1,500,000 MLCNS/month (halved)
// Phase 3 (months 73-108):  750,000 MLCNS/month
// ...continues halving each 36 months

const (
	PhaseMonths     = 36
	PhaseOneMonthly = 3_000_000
)

func GetMonthlyEmission(month uint64) uint64 {
	if month == 0 { month = 1 }
	phase := (month - 1) / PhaseMonths
	return PhaseOneMonthly >> phase
}
```

The rate is a right-shift, so the sequence is 3M, 1.5M, 750k, 375k, 187.5k … per
month, halving at each 36-month boundary. The sum of that geometric series
converges to 6M × 36 = well under the 510M headroom, so **the schedule can never
exhaust the cap** — the `ErrSupplyExhausted` guard in `MintToWallet` will not
trigger through normal operation. It is a backstop, not a design feature.

The daily figure is the monthly figure divided by the *actual* number of days in
the current month, not a constant 30
(`x/mlcoin/keeper/end_blocker.go:470`):

```go
dailyEmission := monthlyEmission / types.DaysInMonth(currentTime.Month(), currentTime.Year())
```

At Phase 1 in a 31-day month that is 3,000,000 / 31 ≈ 96,774 MLCNS/day.

## 4. The clock: which month the schedule thinks it is in

This is where emissions get subtle. `updateEmissionSchedule`
(`x/mlcoin/keeper/end_blocker.go:438`) runs from the EndBlocker and does four
things:

1. Computes an **absolute** calendar month from block time:
   `absoluteMonth = year*12 + month`.
2. On its first ever run, writes that value to `EmissionMonthAnchor`. From then
   on the anchor is fixed, and
   `monthsSinceGenesis = absoluteMonth − anchor + 1`.
3. Sets `MonthlyCap` and `DailyLimit` from `GetMonthlyEmission(monthsSinceGenesis)`.
4. When `CurrentMonth != monthsSinceGenesis`, advances `CurrentMonth` **and
   resets `EmittedTotal` to zero**.

Two consequences that confuse readers of the economics screens:

- **`EmittedTotal` is a monthly counter, not a lifetime one.** It resets every
  calendar month. "How much has ever been emitted" is *not* answerable from
  `EmissionState` — which is one of the reasons the position ledger was built.
- **The schedule's month 1 is the first block the EndBlocker ticked**, not the
  chain's birthday. A chain that sits with no activity, or a binary swap that
  replaces the module, anchors to whenever the tick first ran. The number of
  months since genesis is therefore an *emission-schedule* age, not a calendar
  age of the network.

`CurrentDay` was set to 1 in genesis and never maintained until this work — the
same function now updates it to `currentTime.Day()`
(`x/mlcoin/keeper/end_blocker.go:498-503`).

## 5. What a mint actually does

Every unit of new MLCNS passes through one function:
`Keeper.MintToWalletAs` (`x/mlcoin/keeper/mint.go:31`), with `MintToWallet` as a
default-category wrapper. In order, it:

1. **Checks authorisation.** A re-entry guard (`internalMinting`) means callers
   must be inside `WithMintingEnabled(...)`, so no message handler can mint
   directly.
2. **Checks the cap.** `Circulating + amount > TotalSupply` →
   `ErrSupplyExhausted`.
3. **Checks the daily limit.** `amount > DailyLimit` → `ErrDailyLimitExceeded`.
   Note this is a *per-mint* limit, not a per-day aggregate.
4. **Checks the monthly cap.** `EmittedTotal + amount > MonthlyCap` →
   `ErrMonthlyCapExceeded`.
5. **Applies the automatic burn.** `burnAmount = amount × burn_rate_bps / 10000`
   (default 100 bps = 1%). The wallet is credited `amount − burnAmount`.
6. **Updates the supply counters** — and here is the subtlety that makes the
   supply identity hard to read:

```go
newCirc := newCirculating - burnAmount   // Circulating grows by the NET
emissionState.Circulating = newCirc
emissionState.EmittedTotal += amount     // EmittedTotal grows by the GROSS
emissionState.BurnedTotal += burnAmount  // BurnedTotal grows by the burn
```

So for a 100 MLCNS mint at 100 bps: 99 MLCNS reaches the wallet,
`Circulating` +99, `EmittedTotal` +100, `BurnedTotal` +1. **`EmittedTotal` and
`Circulating` are deliberately not kept in step**, and the difference is exactly
the burned portion. A reader who assumes `circulating == Σemitted` will find a
phantom 1% leak everywhere.

There is a second, unrelated denomination in the module: `MsgMintMallcoin`
(`x/mlcoin/keeper/msg_server_mint.go`) creates **x/bank `mlcoin` coins**, which
touch neither `WalletBalance` nor `EmissionState`. Historically this was invisible
to every supply figure. It is now recorded in its own `bank_minted` position
field precisely so it cannot be confused with internal MLCNS emission.

## 6. The bug that made emissions unusable, and its fix

Until this work, `MonthlyCap` and `DailyLimit` were stored in **whole MLCNS**
while every amount they were compared against was in **base units**. The caps
were therefore one million times too small: a daily limit of `100,000` meant
0.1 MLCNS, so any real buy, Mallpoints conversion or staking reward larger than
that failed with `ErrDailyLimitExceeded`.

This is not a footnote — it is the reason the on-chain marketplace path is
unused today, and the reason production purchases are settled the way they are
(§7). The fix stores both caps in base units, in the same denomination as the
amounts they bound (`x/mlcoin/keeper/end_blocker.go:472-487`), with a
guarded conversion (`mlcnToMicro`, line 510) that returns `MaxUint64` rather than
silently wrapping into a tiny cap.

## 7. Where emission is *called* from — and what is not emission

Four call sites mint internal MLCNS:

| Call site | Category | Notes |
|---|---|---|
| `MsgBuyMallcoin` — `msg_server_marketplace.go:174` | `buy` | Mint to buyer, then a second delta records the KES leg |
| Mallpoints→Mallcoin conversion — `x/mallpoints/keeper/cross_module.go:23` | `convert` | Cross-module mint through `MintToWalletAs` |
| Staking reward on unstake — `staking.go:191` | `reward` | Routed through governed mint; see below |
| `MintToWallet` default — `mint.go:20` | `mint` | Generic entry point |

And these paths **move or destroy value without minting**, which is where most
"where did it go / where did it come from" confusion lives:

- **A sell destroys supply silently.** `MsgSellMallcoin`
  (`msg_server_marketplace.go:301-311`) reduces `Circulating` by the sold amount
  and adds **nothing to `BurnedTotal`**, crediting no wallet either. The coins
  simply stop existing with no burn record. This is the one tracked activity
  that removes supply without an accounting entry, and the balance checker
  subtracts it explicitly rather than pretending it is fine (§8). Whether a sell
  *should* burn or escrow is a live design question this work turns into a
  number.
- **A production purchase is not a buy at all.** Because of the cap bug (§6),
  real M-Pesa purchases are settled by `faucetService.creditMlcns` →
  `MsgTransferMallcoin` out of a treasury wallet. On-chain that lands in the
  `transfer` bucket and contributes **zero** to `buy`. It is not a defect — a
  purchase genuinely mints nothing on this path — but it means "chain buy volume
  == backend buy volume" is a false test that would fire on every purchase. The
  parity layer classifies it as *advisory*, not *direct*.
- **Staking rewards were, until this work, an ungoverned second mint.** They
  used a raw `wallet.Balance += rewards` with no cap, no `Circulating` update and
  no overflow guard. They now go through `MintToWalletAs`; if the daily limit is
  exhausted the reward is **forfeited rather than blocking the principal
  withdrawal** (`staking.go:188-201`). The reward formula itself is
  `staked / 18250 × engagement multiplier × duration bonus`
  (`staking.go:239-279`), where engagement scales 0.5×–1.5× off
  `ActivityMetrics.EngagementScore`.
- **Fee accrual and fee payout are different denominations.** `AccumulateFees`
  accrues internal MLCNS (1% of volume); `DistributeFees` pays out x/bank coins
  to stakers and treasury. The ledger keeps these in separate `fees` and
  `fees_paid` fields so one cannot inflate the other.

## 8. The position ledger: emissions as a per-activity position

This is the part that answers the question "shouldn't emissions be tracked by
the current position of each activity?" — it now is.

`x/mlcoin/keeper/activity_position.go` records one row per activity category
(`buy / sell / transfer / mint / convert / burn / fee / stake / unstake /
reward / other`), each holding three windows of the same nine additive counters:
**lifetime, current emission month, current day**.

```go
type PositionCounters struct {
	Count      uint64 // settlements in the window
	Mlcn       uint64 // volume moved, base units
	Minted     uint64 // base units created (gross, before auto-burn)
	Burned     uint64 // base units destroyed
	KesIn      uint64 // fiat cents taken in
	KesOut     uint64 // fiat cents paid out
	Fees       uint64 // internal MLCNS accrued
	FeesPaid   uint64 // x/bank coins distributed
	BankMinted uint64 // x/bank mlcoin minted by authority
}
```

`GetSupplyPosition` (line 435) folds the ledger into one view: lifetime `Minted`
and `Burned` summed across categories, sitting next to `EmissionState`'s own
`EmittedTotal` / `BurnedTotal` / `Circulating` / `TotalSupply` so the two can be
compared rather than assumed equal, plus per-category month and day breakdowns.

The month/day windows roll on `periodIndices` (line 341) — deliberately the
**absolute** calendar month (`year*12+month`) and days-since-epoch, *not*
`EmissionState.CurrentMonth`. The reason: `CurrentMonth` counts from the
schedule's own anchor, so before the first tick it is whatever genesis wrote, and
keying the ledger to it would attribute every settlement to one month. The
absolute month advances at exactly the same instants the schedule does once the
anchor exists, so the windows still roll in lockstep with `EmittedTotal`'s reset
while remaining correct for the blocks before the first tick.

Two properties worth knowing when reading a position figure:

- **It is additive-only.** No category debits another. The ledger records what
  each activity *did*; whether the sum is coherent is a separate check.
- **A failed ledger write never fails the money movement.** Every
  `RecordActivityPosition` call site logs and continues, because rejecting would
  strand value that already moved. A write failure therefore surfaces as *drift*
  in the audit rather than as a failed transaction — which is only safe because
  the drift is actually computed, below.

### The balance check

`x/mlcoin/keeper/supply_balance.go` implements the identity:

```
actual   = Circulating(now) − Circulating(baseline)
expected = Σ minted − Σ burned − Σ sold
unexplained = actual − expected
allowance   = Σ settlements        // each can truncate at most 1 base unit
```

`baseline` is `SupplyBaseline`, captured on the first recorded activity
(`GetOrCreateSupplyBaseline`, line 106) with an explicit `Captured` flag so a
legitimate height-0 anchor is not misread as "no baseline yet". Measuring a
**delta** is what makes the check pass at all: the genesis 160M allocation has no
activity behind it, so any absolute identity fails forever.

Anything beyond the truncation allowance is reported, not corrected. The `sold`
term is subtracted because of §7's silent sell destruction — and the report says
so in words, so the design question gets decided from a measured figure instead
of a suspicion.

## 9. Last recorded deployment status, and what is only in source

Read this before quoting any figure as "production".

- **Last observed on 2026-11-17:** the position ledger and supply-balance
  checker were not deployed. The running `marketplaced` binary predated them,
  the live position prefix was empty, and the backend correctly reported
  verdict `unverified` rather than `balanced`.
- **Last observed on 2026-11-17:** the cap fix (§6) was not deployed, and
  `MsgBurnMallcoin` was absent from the deployed binary. Production buys still
  routed through treasury transfers, and each sell's burn step failed on-chain
  while the backend recorded the failure.
- Deploying any of the above needs a binary swap and a restart on a live chain —
  an operator decision, explicitly gated, not something performed as part of this
  work.
- **2026-11-28 verification was offline.** No Mallchain application service was
  started, no node was queried, and no transaction was broadcast, so this review
  does not assert that those deployment gaps have since been closed.
- **What is verified in source:** the Go unit suites for these keepers, the
  backend's independent re-implementation of the same identity (which reads the
  raw store over `/abci_query` rather than trusting a chain event), and the
  economics API/UI regressions. See the companion report for exact commands and
  results.

## 10. Reviewing an emission claim yourself

The position records are stored as plain JSON in the module KV store, so any
figure in this document can be checked against state without tooling:

```bash
# One category's position. The key is the literal string, hex-encoded;
# the returned value is base64 of the JSON struct shown in §8.
curl -sG http://127.0.0.1:26657/abci_query \
  --data-urlencode "path=/store/mlcoin/key" \
  --data-urlencode "data=0x$(printf 'activityPosition/value/buy\x00' | xxd -p -c 256)" \
  --data-urlencode "height=0" --data-urlencode "prove=false"

# EmissionState does have a gateway route, since it is a proto message.
curl -s http://127.0.0.1:1317/tmp/marketplace/mlcoin/v1/emission_state
```

A prefix sweep (`with_prefix=true` on `activityPosition/value/`) returns every
recorded category at once. The backend's `chainPositionService` does exactly
these queries — no privileged access, no protobuf dependency, nothing a reader
cannot reproduce by hand.
