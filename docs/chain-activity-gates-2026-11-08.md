# Chain activity gate audit — 2026-11-08

Scope: every gate between a user and a chain action (send, receive, buy, sell/withdraw,
proof upload, mallpoints conversion, faucet), read from live backend/REST state on
2026-11-08, plus `scripts/verify-chain-flows.js` (19/19 checks passing against the
cleared chain).

Nothing below was flipped silently. Where a gate is deliberately closed, it is marked
**intentional** with the reason; where closing it would move real money, it is listed
under *Decisions for the owner* instead of being changed.

## Live environment snapshot

| Item | Value |
| --- | --- |
| Block height / time | 291,395 @ 2026-11-08T21:07:15Z (producing ~5.4 s blocks) |
| Validator | AvastaIan, bonded 1,000,000,000, jailed = false |
| On-chain price | buy 0.62 KES, sell 0.58 KES / MLCNS (last update height 291,300) |
| Pool KES reserve (sell side) | 62 KES |
| Global maintenance mode | `maintenancemodes.global = false` → off |
| Direct-buy lock | unlocked (threshold 500,000 KES, reserve 62 KES) |
| M-Pesa | `stkPush: true`, `b2cPayout: true`, providerMode `live` |
| Cash-out receiver | configured — `mall13ajr9…0nlwe2` |
| Auto-payout | `ENABLE_WITHDRAWAL_AUTO_PAYOUT = false` |
| Faucet | enabled, funded — 81,583.13 MLCNS at `mall1msa4w…6nsyp0` |

## Gate inventory

### Wallet → wallet send / receive — OPEN

| Gate | State | Evidence |
| --- | --- | --- |
| Maintenance | off | `/api/maintenance` + Mongo |
| Wallet link (403 `wallet_not_linked`) | relaxed — authorization comes from the tx signature, not the server-side link | `routes/send.js`, verified 19/19 in `verify-chain-flows.js` |
| Locked-funds rule | **chain rule**: any `locked > 0` blocks *every* transfer from that wallet, not just the locked part | `x/mlcoin/keeper/msg_server_transfer_mallcoin.go` |
| Transfer fee | `floor(amount × 97 / 10,000,000)` = **0.00097 %**, charged **on top** of the amount, min 1 base unit | same file, verified to the unit on-chain |
| Gas | faucet `fund-gas` covers new recipients; faucet stake topped up 2026-11-08 | `/api/faucet/status` |
| Rate limit | `financialLimiter` on the send routes; the PIN lockout is now the Cipher Wall challenge, 3 attempts / 15-min lock | `routes/send.js`, `middleware` |

Receive-side discovery (`tx_search` on `mlcoin_transfer.to`) works and is what the
history view and the receive-intent matching rely on.

### Fiat → MLCNS buy — OPEN

M-Pesa STK push is live (first live payment confirmed 2026-10-19; the purchase leg of
Mallpoints was proven with a real 240 KES → 120 MLPTS payment on 2026-11-08 08:03).
The direct-buy path is unlocked because the pool is far *below* the 500,000 KES
threshold that would trigger it.

### Cash-out (sell → M-Pesa) — CODE OPEN, CAPITAL BLOCKED

Every gate now runs *before* the user signs, through
`POST /api/buy/sell/quote` → `POST /api/buy/sell`:

| Gate | Threshold | Live result |
| --- | --- | --- |
| Arithmetic (locked wallet / amount + fee > available) | — | 409 `wallet_locked` / 400 `exceeds_available_balance`, with the true maximum |
| Minimum withdrawal | 350 KES-equivalent | ok for ≥ ~604 MLCNS at 0.58 |
| Weekly limit | 3 per wallet | count 0 |
| AML declaration | 2,500 KES+ requires an approved funds-source review | not required below |
| Pool liquidity | payout must fit the pool's KES side | **62 KES available** |
| Quote binding | 180 s TTL + fingerprint re-check | 400 `quote_expired` / `quote_amount_mismatch` / `quote_wallet_mismatch`, 409 `quote_stale` — all verified live |

**The blocker is capital, not code.** With the pool at 62 KES and a 350 KES minimum,
every cash-out a real user can attempt is larger than the reserve, so it lands in
`queued_liquidity` (MLCNS stays in the user's wallet; the queue releases oldest-first
when liquidity recovers). Live quote for 1,000 MLCNS: `netKes 580`, `wouldQueue true`,
error `requested ~580 KES, 62 KES available`.

### Task proof upload / staked reviewer access — OPEN

`POST /api/mines/upload` accepts PNG/JPEG ≤ 8 MB (mirrored client-side in
`MinesDiscover.tsx`), and `GET /api/mines/proof/:ref` authorizes the submitter, admins,
and **reviewers listed in `assigned_validators` on that submission** — a DB-keyed,
fail-closed lookup (a lookup error answers 403, never open). `path.basename()` blocks
traversal; the route is deliberately not a static `/uploads/proofs` mount, so nothing
on disk is readable without going through this authorization. 11/11 tests in
`backend/src/__tests__/minesProofAccess.test.js`; unauthenticated live probe → 401.

### Mallpoints — purchase OPEN, conversion windows INTENTIONALLY SCHEDULED

Conversion is windowed by design: badge holders on the 15th monthly, non-badge holders
Dec 27, once per period (the any-day override was removed on 2026-11-01 on purpose).
The earn leg (`submission → approved payout`) is the remaining unverified piece.

### Other deliberate closures

- **Auto-payout off** (`ENABLE_WITHDRAWAL_AUTO_PAYOUT=false`): `POST /api/withdraw/mpesa`
  is admin-only and returns 202 "queued for review". Turning this on pays real money
  without a human in the loop — owner decision, not a bug.
- **Founder wallet cannot send**: 160,000,000 MLCNS vesting-locked with `unlock_time = 0`
  (no release block ever fires), so the keeper's `Locked > 0` rule refuses all transfers
  from `mall1p9f39…h2m6qg`. This is the vesting schedule doing its job.
- **Faucet enabled locally** because `NODE_ENV=development`; `isFaucetEnabled()` returns
  false in production. The deployed backend keeps the faucet off unless that changes.
- **AML screening vendor**: the Chainalysis-shaped endpoint is not backed by a real
  vendor (Cloudflare 530), so KYC/AML fails *closed* to high-risk manual review. The
  risk signal itself must never be trusted as a pass.

## Fixed while auditing

1. **The mlcoin transfer fee is 0.00097 %, not 0.0097 %.** The comment in
   `msg_server_transfer_mallcoin.go` labelled `97 / 10,000,000` as "0.0097 %", ten times
   the rate the arithmetic produces, and that label had started to propagate into
   user-facing text. The Go comments are corrected, and the withdrawal quote now
   *derives* the percentage from the constants (`TRANSFER_FEE_PERCENT`) instead of
   restating it, so the label cannot drift from the code again.
2. **The old `GET /sell/preview` never showed the transfer fee** — a user who cashed out
   their whole balance signed a transaction the chain then rejected for insufficient
   funds. `withdrawalQuoteService` now computes the fee, the total debit and a
   chain-accurate "max sellable", and `POST /sell` refuses anything the chain would
   refuse (`quoteId` optional so the deployed frontend keeps working).
3. **The preview hardcoded a 30 % burn** while settlement read the real `BurnPolicy`.
   Both now call `getEffectiveBurnRate('cash_out', circulatingSupply)` + `calculateBurnSplit`.
4. **`withdrawalLiquidityQueueService.test.js`** mocked `WithdrawalRequest` without the
   `decryptPhone` static the release path uses — 4 tests failed for a mock defect (the
   model has had the method all along). Fixed; the queue suite is green.

## Verification

- `scripts/verify-chain-flows.js` — 19/19 (send, receive, first-receive-then-send,
  faucet, fee exact to the unit, tx discoverability).
- `backend/src/__tests__/withdrawalQuoteService.test.js` — 9/9 (fee formula vs the keeper
  formula, max-sellable invariant, floor-to-match-the-signed-tx, locked wallet,
  over-balance, fingerprint stability + drift, quote expiry/tamper/wallet-swap).
- `backend` full suite — 14 failing suites, all pre-existing baseline failures
  (`User.decryptUserPii is not a function`, stale 400-vs-429 assertions, sendController
  hitting a real :1317 broadcast). Every buy/sell/withdrawal/liquidity/mines-proof suite
  passes.
- `mallchain-os-v14` — `tsc --noEmit` clean; 1,033 passed; the only failures are the two
  `security.test.ts` PIN-format tests that predate the Cipher Wall replacement.
  New `WalletWithdraw.test.tsx` — 6/6.
