# MLCNS emissions and flow synchronization

*Verified against the source tree at `mallchain-main-56caea3e` on 2026-11-28.
This is a source-level and offline-test report, not a production all-clear.*

## Result

The emission and accounting work is complete in source. MLCNS activity is now
recorded by on-chain category and period, supply movement is checked against an
anchored identity, backend components share one flow-sync path, and the economics
screens distinguish chain readings from schedule fallbacks. The chain, backend,
and frontend test suites pass.

No live balance verdict is claimed. The Mallchain application stack was not
started for this verification, no node was queried, and no transaction was
broadcast. The last recorded deployment observation, dated 2026-11-17, found a
running binary older than the position ledger. That observation is historical;
whether those deployment gaps have since been closed remains unverified.

The detailed tokenomics explanation is in
[`docs/emissions-explained-2026-11-17.md`](emissions-explained-2026-11-17.md).

## Findings that drove the changes

| Finding | Consequence | Treatment |
|---|---|---|
| MLCNS is stored in six-decimal base units; KES is stored in cents. | Caps stored in whole MLCNS were one million times too small, making normal mints fail the daily limit. | Corrected source stores monthly and daily caps in base units. Readers reconcile legacy display-unit caps without silently reinterpreting stale values. |
| `EmissionState.EmittedTotal` resets each schedule month. | It cannot answer lifetime issuance, and subtracting it from a lifetime supply budget produced a meaningless “remaining” figure. | UI labels it “Emitted this month.” Issuable headroom is `totalSupply − circulating`; missing chain counters remain `null`. |
| The schedule is anchored to `EmissionMonthAnchor`, halves every 36 months without a five-phase ceiling, and uses the real month length for its daily cap. | A JavaScript launch-date calendar, capped phase table, and fixed 30-day division could disagree with the chain. | The chain response wins when readable. The local schedule is only a labelled fallback, and stored-cap disagreement is surfaced. |
| Production fiat purchases are settled by treasury `MsgTransferMallcoin`, not `MsgBuyMallcoin`. | Chain `buy` volume is legitimately zero while Mongo purchase volume is non-zero. | Purchase comparisons are advisory. Only burn, sell, and conversion rows are direct parity checks. |
| `MsgSellMallcoin` reduces seller balance and circulating supply without adding to `BurnedTotal` or crediting a recipient. | A naive `minted − burned` identity reports sells as unexplained loss. | The balance identity explicitly subtracts sold MLCNS and reports that volume as a named finding. |
| Genesis allocated 160,000,000 MLCNS with no activity-ledger history. | An absolute `circulating == minted − burned` check would fail forever. | The checker measures movement from a captured circulating-supply baseline. |
| Internal MLCNS fee accrual and x/bank `mlcoin` fee distribution are different denominations. | Combining them inflates or obscures both supply and fee accounting. | The position ledger keeps `fees`, `fees_paid`, and `bank_minted` separate. |

## What changed

### On-chain accounting

`x/mlcoin/keeper/activity_position.go` records lifetime, current-month, and
current-day counters for `buy`, `sell`, `transfer`, `mint`, `convert`, `burn`,
`fee`, `stake`, `unstake`, `reward`, and `other`. Each row tracks settlement
count, MLCNS volume, gross minted, burned, KES inflow/outflow, internal fees,
bank fees paid, and bank minted.

Month and day windows use absolute calendar indices. They do not key off
`EmissionState.CurrentMonth`, which can be stale before the schedule tick first
runs. This prevents pre-anchor activity from being attributed to one false
month.

Supply-affecting paths record their activity, including mint, buy, conversion,
sell, burn, transfer, staking reward, fee, stake, and unstake paths. The cap fix
in `end_blocker.go` stores `MonthlyCap` and `DailyLimit` in base units and uses
the actual number of days in the month.

`x/mlcoin/keeper/supply_balance.go` adds the anchored balance check:

```text
actual   = Circulating(now) − Circulating(baseline)
expected = Σ minted − Σ burned − Σ sold
unexplained = actual − expected
allowance   = Σ settlements
```

The allowance permits at most one truncated base unit per recorded settlement.
Movement beyond it is reported as unhealthy; it is not corrected or used to halt
a block. The periodic EndBlocker emits the figures and findings as an event.

A deliberate operational caveat remains: a ledger-write failure does not reject
a money movement that has already occurred. The balance check is detection, not
prevention. An untracked movement must therefore surface as drift and an
incident, not disappear into a successful transaction log.

### Backend synchronization and parity

`backend/src/services/chainPositionService.js` reads the raw MLCNS KV records
through Tendermint `/abci_query`. It does not depend on a privileged REST index
or trust a chain event. Missing keys are reported as facts, empty position data
is `populated: false`, malformed values and unknown categories are surfaced, and
counters above JavaScript’s safe-integer range are refused. Reads are cached,
shared while in flight, and invalidated immediately after a relevant flow.

`backend/src/services/flowSyncService.js` is the common fan-out path for
reserve-moving events. It registers five components:

| Component | Responsibility |
|---|---|
| `pool-ledger` | Recompute or invalidate the net-margin liquidity view. |
| `buy-gate` | Re-evaluate purchase capacity after a settled flow. |
| `market-feed` | Publish only settled, successful trade rows. |
| `wallet-sync` | Refresh wallet state when an address is available. |
| `chain-position` | Invalidate the chain mirror and debounce a refresh when a consumer exists. |

Every outcome is recorded as successful, skipped, or failed. Failures update
process metrics, recent-failure history, logs, and a durable `FlowSyncIncident`
when Mongo is connected. The money path does not await synchronization for its
financial result, and synchronization never turns a completed settlement into a
rejected one. Pool-cache invalidation begins synchronously.

`backend/src/services/balanceParityService.js` performs two independent checks:
it recomputes the chain identity from raw positions and baseline data, then
compares chain activity with Mongo ledger aggregates. Direct comparisons cover
cash-out burns, completed sells, and Mallpoints conversions. Fiat purchases,
rewards, transfers, settlement counts, and the other structurally asymmetric
rows are advisory.

Verdict precedence is explicit:

| Verdict | Meaning |
|---|---|
| `unverified` | Chain state is unreadable, the baseline is absent, or the deployed ledger is empty. |
| `imbalanced` | The independent chain identity exceeds its rounding allowance or another chain invariant fails. |
| `needs_attention` | The chain identity holds, but a direct chain↔Mongo comparison has a gap. |
| `balanced` | The readable chain identity and all direct comparisons hold. |

The default direct-comparison tolerance is 25 bps. `unverified` is never rendered
as `balanced`.

`backend/src/jobs/chainParityMonitor.js` forces a fresh chain read, persists the
report, adds durable flow-sync incident counts, publishes metrics, and sends
alerts for imbalance, direct gaps, sync failures, open incidents, or evidence
that backend activity predates the deployed position ledger. `unverified` alone
does not alert. Its source schedule is hourly at minute 30; the cron entry is not
installed by this work.

### Economics API and UI

`backend/src/routes/economy.js` now centralizes interpretation in
`emissionFacts`. A response is a chain reading only when it contains at least one
readable numeric `EmissionState` field. An empty object or unrelated error
envelope produces a labelled schedule fallback with the actual reason.

The reader:

- accepts snake-case and camelCase gateway fields;
- reconciles base-unit caps with legacy display-unit caps using the chain’s
  current schedule month;
- keeps a stale pre-fix display cap readable as a stale display cap;
- recognizes late-phase base-unit caps whose magnitude alone is ambiguous;
- returns `null` for absent or invalid circulation, monthly emission, and
  lifetime burn counters;
- reports when the stored monthly cap differs from the schedule implied by the
  chain month;
- uses `totalSupply − circulating` for issuable headroom; and
- labels `EmittedTotal` as a monthly counter, not lifetime issuance.

The frontend API types carry those nullable values and provenance fields.
`Economy.tsx` uses MLCNS terminology, displays a visible schedule-fallback
warning, explains cap disagreement, and draws the supply bar from circulating
supply rather than the monthly emission counter. When circulation is unavailable,
the bar is removed and the reason is shown.

The admin Platform balance panel reads the stored report on mount; it does not
trigger seven node reads merely by rendering. It separates direct gaps from
advisory rows, renders unknown incident counts as “unknown,” and exposes only
parity refresh, monitor execution, and cache/socket resync actions. Resync cannot
settle money twice.

## Verification performed

| Check | Command | Result |
|---|---|---|
| MLCNS Go packages | `/usr/local/go/bin/go test ./x/mlcoin/...` | Passed. Keeper and types packages passed using Go’s valid test cache; module and simulation packages have no test files. |
| Focused emission API | `npx jest src/__tests__/economyEmissionFacts.test.js src/__tests__/economyTrack.test.js --runInBand --forceExit` | 2 suites, 38 tests passed. |
| Complete backend | `npx jest --runInBand --forceExit` | 150 suites and 1,728 tests passed in 94.942 seconds. |
| Frontend | `npm run typecheck && npm run test:run && npm run build` | Typecheck passed; 114 test files passed and 1 skipped; 1,977 tests passed, 8 skipped, 8 todo; production build completed in 6.60 seconds. |
| Reviewed-file whitespace | `git diff --check` plus no-index checks for new task files | Passed. |

The backend command used `--forceExit` because Jest reports known open handles
after the tests finish. The passing result is real, but the open-handle warning
is not hidden or treated as proof that cleanup is complete. Existing frontend
chunk-size warnings also remain; they did not fail typecheck, tests, or build.

The focused regressions cover continued halving beyond phase five, real month
lengths, leap February, chain-anchor provenance, base-unit and legacy cap scales,
late-phase ambiguity, stale-cap disagreement, camelCase responses, empty and
unrelated responses, partial responses, headroom, nullable counters, and the
circulation-based supply bar.

## Limits and explicitly gated work

The following were not performed and are not implied by the passing tests:

- no `marketplaced` build swap, chain restart, or backend restart;
- no live parity run, live flow replay, transaction broadcast, or Vault unseal;
- no deployment, publication, cron installation, commit, or push; and
- no shutdown of root-owned MongoDB or Cloudflared.

A production all-clear still requires an authorized binary swap/restart, a fresh
chain read showing a populated position ledger and captured baseline, a persisted
parity result, and an observed end-to-end inflow/outflow synchronization pass.
Those are operational gates, not missing source implementation. They correspond
to the separately tracked binary-swap, cron, and commit tasks; stopping the
root-owned services is also a separate authorized operation.
