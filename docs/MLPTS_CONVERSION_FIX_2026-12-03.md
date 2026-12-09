# MLPTS → MLCNS conversion: audit findings and the fixes shipped (2026-12-03)

Companion to [FEATURE_ROADMAP_2026-12-03.md](FEATURE_ROADMAP_2026-12-03.md) §2. That section said
"the conversion path is wired, one preview defect and one payout-model decision remain". This
document is the audit of the whole path, the three defects that were fixed here, and the one thing
that still cannot be made to work without a decision.

Everything marked **verified** below was executed against the running stack on 2026-12-03.

## Which tree this was done in

Both the dev server (`vite`, PID 27271) and the API (`node src/index.js`) run from
`~/Documents/mallchain-main-56caea3e.archived-20261202/`, not from the git working tree
`~/Documents/MarketplaceBlockchain-Mallchain/`. A `diff -rq` between the two (excluding
`node_modules`, `.git`, `dist`, chain data) reports **33 files that differ and ~1,030 present in
only one of them**; the git branch checked out here
(`feature/dark-glassmorphism-dashboard-task-1` @ `839a6e66`) is 7 commits ahead / **24 behind
`origin/main`** and does not even contain `GET /api/mallpoints/price`.

So the fixes below are live where the product actually runs. They are deliberately **not** mirrored
into the stale branch working tree: that would create conflicts against a branch that is mid-flight
on an unrelated dashboard task, and the tree-of-record question is still open (roadmap §7.1).
Port them wherever that turns out to be — the diff is self-contained.

## Defects found

### D1 — the preview quoted a rate the server never pays · FIXED

`mallchain-os-v14/src/features/wallet/WalletPoints.tsx` computed its own estimate from the MALL
*buy* price:

```tsx
fmtNum((data.convertiblePoints * data.pointPrice) / mlcnsPriceKes)   // mlcnsPriceKes = useLivePrice().buyKes
```

`POST /api/mallpoints/convert` settles on the oracle's **mid** price
(`/api/mallpoints/price` → `proposedRate = (2 / 0.60) × 1e6 = 3333333`, i.e. **3.333333 MLCNS per
MLPTS**). At the live buy price of KSh 0.62 the preview showed **3.2258 MLCNS per MLPTS** — about
3.2 % low, on every conversion screen, for every user.

Fix: the component now reads the same endpoint the settle uses
(`mallpointsApi.getPrice()` → `conversion.valueRatio`) and multiplies by it, and prints the server's
own human string (`1 MP ≈ 3.33 MLCNS`). When the rate cannot be read it says so with a retry,
instead of falling back to a guessed number.

### D2 — an unpayable conversion debited the user first and then failed obscurely · FIXED

The route debited `MallPointAccount` and `User.mlpts_balance` inside a Mongo transaction and only
*then* called `creditMlcns()`. Every reason the credit has to refuse — payouts switched off, no
payout wallet configured, payout wallet with no on-chain account, amount over the per-request cap —
therefore surfaced as `502 {"error":"Points conversion credited on ledger failed",
"detail":"Faucet is disabled in production"}`. The message described our infrastructure, and the
user could not tell whether their points survived.

Fix: `faucetService.preflightMlcnsPayout(address, amountMlcns)` — a read-only rehearsal of
`creditMlcns`' own refusal conditions (no cooldown consumed, no tx broadcast) — runs **before** any
balance is touched. It answers `{status, code, error}` with `pointsDeducted: false`, and the route
now returns that instead of debit-then-rollback-then-502. Checks that need Redis, Vault or the chain
come last, so a malformed request never triggers a chain read.

### D3 — the rollback restored the points account but not the profile balance · FIXED

`catch (creditErr)` did `MallPointAccount.findOneAndUpdate({ $inc: { balance: +points } })` and
nothing else. The same transaction had also debited `User.mlpts_balance`, which is what Mines,
Creator Space and referrals read. A failed payout therefore **destroyed that part of the balance
permanently** — exactly the account/profile divergence GATE 61 (`mallpointsService.syncMallPointAccount`)
exists to prevent.

Fix: the rollback now mirrors the profile debit with `$inc: { mlpts_balance: points }`, and if that
write itself fails it is logged as an error naming the user, wallet and amount.

### D4 — payouts are structurally impossible in a production build · OPEN, NEEDS A DECISION

`faucetService.isFaucetEnabled()` returns `false` whenever `NODE_ENV=production`, by design ("a free
MALL/gas faucet requires a real funded hot wallet key sitting in server env vars with no HSM/KMS
custody"). `creditMlcns` is the **only** payout path for a conversion. So in a production build:

```
preflightMlcnsPayout → { status: 503, code: 'payout_disabled' }
```

…which is now at least an honest answer instead of a lost balance. This is the payout-model decision
in roadmap §7.2 — mint on-chain (`x/mlcoin` has `MsgConvertToMallcoin`, and `x/mallpoints` has a
points store whose `points_issuer` is currently empty) or fund and protect an operator wallet that
carries the MLCNS outflow. Nothing here chooses for you; D2/D3 make the wait safe.

### D5 — a holder above ~3,000 points can never convert, and was never told · PART FIXED

`/convert` converts the **full** balance (`pointsToConvert = Math.floor(acc.balance)`), and
`creditMlcns` rejects anything over `FAUCET_MAX_MLCNS` (10,000). At 3.333333 MLCNS per MLPTS the
ceiling is **3,000 points**; a wallet holding 3,001 points could not convert any of them, forever,
and the only clue was the 502 from D2.

The refusal now carries `payoutMaxMlcns` and `maxPointsPerConversion` so the limit is visible and
actionable. The real fix is a partial-amount conversion (or a raised cap) — that changes what the
product promises about a once-per-window entitlement, so it is a decision, not a patch.

## Files changed (live tree)

| File | Change |
| --- | --- |
| `backend/src/services/faucetService.js` | new `preflightMlcnsPayout()`, exported |
| `backend/src/routes/mallpoints.js` | pre-flight before the debit; rollback restores `User.mlpts_balance`; `pointsDeducted: false` on failure; clearer 502 copy |
| `backend/src/__tests__/mallpointsConvert.test.js` | mock the new service call; 4 new route cases |
| `backend/src/__tests__/faucetService.test.js` | 5 new `preflightMlcnsPayout` cases incl. the `NODE_ENV=production` one |
| `mallchain-os-v14/src/features/wallet/WalletPoints.tsx` | server-authoritative preview, `useLivePrice` removed, persistent failure card |

## Verification actually run

```
npx jest src/__tests__/mallpointsConvert.test.js                    13 passed, 0 failed
npx jest src/__tests__/faucetService.test.js                        12 passed, 0 failed
npx jest (convert + faucetService + mallpointsPrice + faucetController)  41 passed, 1 failed*
npx tsc --noEmit   (mallchain-os-v14)                                0 errors
curl :4000/api/mallpoints/price                                      200 valueRatio 3.333333
curl :4000/api/mallpoints/<addr>                                     200 canConvert false, "only available on December 27th"
curl :4000/api/mallpoints/convert (unsigned)                         401 signature required
curl :5173/src/features/wallet/WalletPoints.tsx                      200, compiled module contains getPrice/valueRatio, no buyKes math left
```

\* the one failure was my own first draft of a new test asserting a fixed 320 MLCNS; the oracle
caches its rate across a Jest process, so the assertion was rewritten against the rate the response
itself reports. After the rewrite the file is green (13/13). The backend was then restarted from the
live tree — `GET /api/health` 200 and `Background workers started` present in `/tmp/backend.log`.

## What is NOT verified, and why

No conversion was executed end-to-end. Today is **2026-12-03**: the scheduled window is closed for
non-badge wallets until **December 27** and badge holders convert on the **15th**, and
`MALLPOINTS_CONVERT_ANY_DAY=false` in `backend/.env`. The live path therefore ran through
signature verification → balance lookup → window rejection, and the post-fix payout pre-flight is
covered by tests rather than by a broadcast. Two ways to close that gap, both yours to call:

1. Set `MALLPOINTS_CONVERT_ANY_DAY=true` for one conversion against a fixture wallet, then flip it
   back. It moves real value (an operator-signed MLCNS credit), so it is not something I do unprompted.
2. Wait for the window and watch one real conversion through the admin conversion ledger.

The chain side (`x/mlcoin` `MsgConvertToMallcoin`, `x/mallpoints` store) was not exercised at all:
with `points_issuer` empty, on-chain Mallpoints are zero for every address, and the value in this
flow lives entirely in Mongo.
