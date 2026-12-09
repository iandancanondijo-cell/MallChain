# Live-tree merge: the cash-out / burn lineage (2026-12-09)

## Why this merge exists

Production does not run from this branch. The deployed backend is `node src/index.js`
from **`/home/elle_bryson/Documents/mallchain-main-56caea3e.archived-20261202/backend`**
(pid 451263, `/proc/451263/cwd`; Mongo `marketplace` on port 27020). That tree is itself a
git tree at a November HEAD with its own untracked feature files, and this branch was
created by an unrelated-history merge, so the two have been drifting in both directions
ever since: this branch carries committed work the live tree never got (BOOTSTRAP_TOKEN
guard, screenshotRef proof gates, `/treasury/metrics`, `wallet.pinHash`), and the live
tree carries the cash-out hardening that the branch never received.

That split became dangerous during #66. The burn fix was committed **here**
(`b1b4e5af`, `c787f930`) and the binary cut from here, while the code that actually
broadcast burns in production lives **there**. Verifying the swap meant reading two
versions of the same flow. This merge brings the branch's copy of the cash-out vertical
in line with the one that is serving users.

## What was copied

Byte-identical to the live tree afterwards (verified with `cmp`, not by eye):

| File | What it adds to this branch |
| --- | --- |
| `services/marketPriceContract.js` | **New.** The canonical price band: integer KES cents on the chain, decimals at the API, buy clamped to [0.62, 0.93], sell to [0.58, 0.87], mid always recomputed rather than trusted. Exports `isVerifiedMarketPrice` (requires `fallback === false && source === 'onchain'`), `requireVerifiedMarketPrice` (throws 503 `market_price_unverified`, `retryable: true`), `normalizeMarketPrice`, `marketPriceFromCents`, `hasMarketPriceCents`, `marketPriceRawPayload`, `marketPricePayload`, `initialMarketPrice`. |
| `services/walletAgeService.js` | **New.** The 29-day cash-out rule (`MIN_WALLET_AGE_DAYS`, overridable via `WITHDRAWAL_MIN_WALLET_AGE_DAYS`; a typo'd/negative value falls back to 29 rather than switching the rule off). Clock is `User.walletLinkedAt`, falling back to `User.createdAt` for wallets linked before the field existed. Fail-closed codes: `wallet_not_linked`, `wallet_age_unverifiable`, `wallet_age_not_met`. Balance is deliberately not an input. |
| `services/burnBacklogService.js` | **New.** Replays burns that failed while the binary could not execute them. Candidates are `burnStatus:'failed' && burnAmount>0 && !burnTxHash`, so an already-burned sale can never burn twice. Single-flight, dry-run by default. |
| `services/withdrawalRefundService.js` | **New.** Credits MLCNS back when a payout is refused, so a failed B2C does not silently consume the seller's balance. |
| `services/sellExecutionService.js` | Settlement now runs `requireVerifiedMarketPrice(await getMarketPrice())` before touching money (503 on an unprovable price) and `checkWalletWithdrawalAge` before broadcast (403); `sale.pendingTxBytes` is consumed only **after** both gates; `B2CPayout.findOneAndUpdate(…, {upsert:true})` replaces `create`; `payoutState` ∈ initiated/held/refused answers 200/202/502 with `moneySent:false`, `resolveBy`, `maxDelayHours` and an `eventId`; completion emits `withdrawal_processing` instead of `withdrawal_completed`. |
| `services/sellBurnService.js`, `services/b2cPayoutService.js`, `services/mallcoinService.js`, `services/activityEvents.js`, `models/MallcoinSale.js`, `models/WithdrawalRequest.js` | Same flow hardening: `requireVerifiedMarketPrice` at each payout boundary, `withTimeout` + two 15 s attempts on the Daraja token fetch, `retryable: true` on unconfigured/token failures, an idempotency gate that answers `deduplicated:true`, `requiresApproval` on unanswered requests, `eventId` on callback notifications, and a lazy `withdrawalRefundService.refundFailedWithdrawal` when the callback's `resultCode !== 0`. `mallcoinService.getMarketPrice` now stamps `fallback:false, source:'onchain'` on a real chain read and evicts cache entries it cannot prove. |

## What was hunked instead of copied

Three files had committed work on this branch that the live tree never got, so they were
edited rather than replaced (line counts are the remaining gap against the live copy):

- **`services/withdrawalLiquidityQueueService.js`** (71 lines from live's): the queue
  release path gains the `checkWalletWithdrawalAge` pre-check (returns
  `{ok:false, reason: ageCheck.code}` and leaves the held signature alone), stops clearing
  `pendingTxBytes` on release, treats **200 or 202** as a completed release (a release
  reported as failed after the tx was broadcast would be retried by the next scan and sell
  the same MLCNS twice), and forwards `code` / `retryable` from the settlement body. The
  branch's raw-reserve scan (`liquidityController.fetchPoolsFromBlockchain`) is kept —
  live's net-margin ledger headroom belongs to `poolReserveService`, which is not merged.
- **`models/user.js`** (31 lines): `walletLinkedAt: { type: Date }`, keeping the branch's
  unique `wallet.pinHash` block.
- **`routes/adminPanel.js`** (1,403 lines): live's two burn-backlog endpoints verbatim,
  between `treasury_threshold_delete` and `GET /treasury/ledger` —
  `GET /treasury/burn-backlog` and `POST /treasury/burn-backlog/replay` (`requireSuperAdmin`
  + `requireCategory('treasury')` + `limiters.strict`, dry run unless
  `{"apply": true}`, 409 `burn_replay_in_progress`, 503 `operator_key_unavailable` with the
  Vault hint, `auditLog` + `chainAudit` only when applying). The `require` of
  `burnBacklogService` is lazy inside the handler so `@cosmjs` stays out of Jest suites.
- **`controllers/authController.js`** (736 lines): the wallet-age **writer**, found while
  checking whether the rule had a clock to read —
  `POST /api/auth/link-wallet` stamps `walletLinkedAt` only when the address differs from
  the one on file (re-attaching the wallet the cipher wall disconnected must not restart a
  wait already served; swapping to a new address genuinely is a new wallet), and
  `toPublicUser` exposes the field so the wallet panel shows a server-side age instead of
  the browser's editable `store.wallet.createdAt`.

## Correction owed mid-merge

An earlier reading of the live tree concluded *"nothing writes `walletLinkedAt`, so
production relies on the `createdAt` fallback."* That was wrong, and the correction is the
fourth hunk above: `authController.linkWallet` in the live tree has written it since the
rule was introduced, and production proves it — 2 of 21 users carry the field
(`2026-12-04T04:30:20Z`, `2026-12-01T16:44:50Z`). A search that only covered
`services/` and `models/` missed the controller.

## Tests

Adopted from the live tree: `marketPriceContract`, `walletAgeService`, `burnBacklog`,
`sellExecutionService`, `withdrawalRefundService` (new here), plus live's
`b2cPayoutLimits` / `b2cPayoutMetrics` (the branch copies mocked `getMarketPrice` without
provenance, which the new `requireVerifiedMarketPrice` correctly refuses).
`withdrawalLiquidityQueueService.test.js` and `linkWallet.test.js` were **not** copied —
live's versions exercise `poolReserveService` and `referralRewards`, neither of which is
merged — so they were extended in place: a `walletAgeService` mock, the deferred-signature
assertions, a 202-is-a-completed-release case, a retryable-503 case, an age-blocked case,
and live's three wallet-age-clock cases.

Measured, not assumed:

- Cash-out vertical: **24 suites, 250 tests, all green**
  (`withdrawalLiquidityQueueService` 11/11, the five adopted/new suites 76/76, the rest of
  the withdrawal/sell/burn/liquidity set green).
- Full backend suite: `Test Suites: 9 failed, 108 passed, 117 total /
  Tests: 22 failed, 1031 passed, 1053 total`.
- **The 9 failures are pre-existing.** Baseline taken from a throwaway worktree at HEAD
  (`git worktree add /tmp/baseline-head-20261209 HEAD`, same `node_modules`, same `.env`):
  the identical 9 suites — `adminAuth`, `authRegisterReferral`, `faucetController`,
  `gdprService`, `kycController`, `kyc.model`, `referrals`, `stakingController`,
  `walletConnectionController` — fail with the identical **22** tests. Re-run after the
  `authController` hunk: still 9/22. The merge introduced no new failure.
- One warning chased down rather than ignored: `getWalletBalance is not a function` during
  the batch. Attributed to `sellLiquidityGate.test.js`, whose `mallcoinService` mock omits
  that export; both `withdrawalQuoteService.js` and that test file are untouched by this
  merge, and the branch's *and* live's `mallcoinService` export the function. Pre-existing,
  and it is the fail-soft path doing its job, not a regression.

## Still divergent, on purpose

Merging these would drag a second subsystem through the door and make the commit
unreviewable, so they stay live-only. Re-doing the burn/withdrawal work here, or reading
production behaviour from this branch, has to account for them:

- `services/poolReserveService.js` — pool as a net-margin ledger with percentage reserve
  floors; live's queue scan sizes releases against `drawableKes` above the floor, this
  branch against the raw on-chain reserve. Its tests (`poolReserveService.test.js`) are the
  reason the queue suite was hunked rather than copied.
- `services/flowSyncService.js`, `services/withdrawalSlaService.js` (the 72-hour payment
  ladder and its break-glass `floorPct`), `models/MarketPriceSample.js`
  (+`priceEngine` persistence), `services/unverifiedSpendService.js`,
  `jobs/withdrawalRefundSweeper.js`, `services/referralRewards.js` (KYC-gated referral
  payout) — none present here, and each has live coverage in
  `flowSyncService/withdrawalSlaService/priceEngine/unverifiedSpendService.test.js`.
- ~1,400 lines of live `routes/adminPanel.js` and the live `routes/buy.js` that wire those
  subsystems to endpoints.
- Live's `linkWallet` also busts the 120 s `authCache` entry and emits
  `activityEvents.emitWalletLinked`; this branch's handler does neither, so a wallet linked
  here is not visible to `req.user`-reading routes for up to two minutes. Not carried: the
  age rule reads Mongo, not `req.user`, so it does not depend on it.

Related: `docs/CHAIN_FIX_WINDOW.md` §Second window records the binary swap this makes
runnable on both trees, and
`docs/patches/live-tree-vs-origin-main-2026-12-03.patch` (untracked) is the full live-vs-branch
diff — **it contains a real 24-word seed and a credentialed `mongodb://` URI and must never
be committed or pushed.**
