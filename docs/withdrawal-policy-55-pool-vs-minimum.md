# Decision brief — fund the liquidity pool vs lower the 350 KES withdrawal minimum (#55)

Prepared 2026-12-12 from the live net-margin ledger (services/poolReserveService.js
`getPoolReserveState`, computed fresh from Mongo). The decision itself stays with the
owner; this is the evidence.

## What the pool actually holds today

| Metric | Value |
|---|---|
| Total fiat ever received (inflow) | **KES 754** |
| — from MLCNS buys | KES 224 (4 purchases) |
| — from MLPTS buys | KES 530 (6 purchases) |
| Badge receipts | excluded from pool by design |
| Paid out | **KES 0** (0 completed payouts) |
| Committed (payout in flight) | KES 0 |
| Available | KES 754 |
| 20% reserve floor | KES 150.80 |
| **Drawable (after floor)** | **KES 603.20** |
| 72h-SLA break-glass drawable (5% floor) | KES 716.30 |

Withdrawal queue: one record, total — a KES 350 withdrawal that **failed**; zero
below-minimum rejections ever recorded. All-time receipts equal the pool inflow:
Mallchain has received KES 754 real fiat, ever.

Other live facts that shape the decision:

- The minimum is `MIN_WITHDRAWAL_KES` (backend/.env, default 350) — lowering it is a
  config change plus a backend restart, no code.
- MLCNS price is the on-chain rate (~KES 0.60), so KES 350 ≈ 583 MLCNS.
- **B2C payout is still blocked** (Daraja returns "Invalid Access Token"; no B2C
  product provisioned — see the 2026-12-07 note). Every cash-out today is paid by
  hand through the admin panel. The 72h payment SLA therefore has no automated leg.

## Option A — fund the pool (owner deposits real KES)

- **What it changes:** raises absolute drawable. KES 5,000 injected → drawable
  ≈ 603 + 5,000×0.80 = KES 4,603. The 350 minimum stays.
- **What it costs:** real KES at risk in the till, against a user base that has made
  10 purchases total. There is no script for this on purpose — "funding" means the
  owner's own M-Pesa float moving into the pool's backing.
- **Risk profile:** the floors (20%/5%) cap the draw regardless of size, so the
  mechanics are safe. The exposure is opportunity cost + fraud surface on a manual
  payout rail.

## Option B — lower `MIN_WITHDRAWAL_KES` (e.g. 350 → 100)

- **What it changes:** same total capacity, sliced thinner. Drawable 603.20 backs
  exactly **one** 350 withdrawal with change — or **six** 100 withdrawals with change.
  After that the pool hits its floor and no further cash-out is possible until new
  buys land.
- **What it costs:** with payouts manual, each withdrawal is an admin hand-payment:
  a lower minimum multiplies the per-shilling workload and the error surface. At
  100 KES, emptying the current pool = six manual Daraja-less payouts.
- **Risk profile:** the per-withdrawal gate exists partly because the pool is thin —
  every payout is a visible fraction of the till. A low minimum with a KES 754 pool
  means the queue drains the till quickly and real users then hit "insufficient
  pool" errors — a worse experience than a higher bar that always pays.

## The interlock the numbers expose

The 350 minimum is not the binding constraint today — **traffic is**. Ten purchases
and one failed withdrawal mean the pool has never been stress-tested. Both options
move the same KES 603; neither creates liquidity. The genuine levers are (1) organic
buy inflow, and (2) B2C provisioning, which converts every future payout from a
manual act into an automated one and makes a lower minimum cheap to operate.

## Recommendation

Hold the minimum at 350 for now. Fund the pool only when a real user's withdrawal
actually needs headroom (the failed KES 350 record is the first signal to watch),
and treat lowering the minimum as the step that follows B2C provisioning, not one
that precedes it — automating payouts first makes small payouts affordable to
operate. Revisit with the same `getPoolReserveState` numbers; the decision can be
re-run against live data in minutes.

If the owner prefers to act anyway: Option B is one env line (`MIN_WITHDRAWAL_KES=100`
in `backend/.env`) plus a between-passes backend restart, reversible by restoring the
line. Option A needs no code at all — just record the injection in the rotation/policy
log so the ledger's inflow stays auditable against the real till.

## Decision — 2026-12-12

Delegated to the operator (with the rotation batch) and decided: **hold the minimum at
350 KES.** No pool injection, no env change, no restart. Task #55/#97 closes on this
basis. Trigger to revisit: a second withdrawal attempt (the first failed at exactly
the minimum), or B2C provisioning completing — whichever comes first. When revisiting,
re-run `getPoolReserveState({force:true})` for live numbers instead of trusting this
brief's snapshot.
