# Mines earn leg + staked-reviewer visual access — verified 2026-11-09

Scope: the part of the standing mandate that reads
*"let user upload image proof for task completions, so that staked reviewer
can have visual access"* and *"Enable Mallpoints purchasing + all
functionalities"* (task #39 / #53 / #56). Everything below was run against the
live stack after the 2026-11-08 wallet/account clearance
([WALLET_ACCOUNT_CLEARANCE_2026-11-08.md](WALLET_ACCOUNT_CLEARANCE_2026-11-08.md)),
using only the two retained real accounts — no fixture accounts were created.

## 1. Earn leg: proof upload → submission → approval → MLPTS payout

Account `iandancan@mallchainadmin.com` (`…4e6`, wallet `mall1nma8m9…`, ORTOPHARM keeper).

| step | call | result |
| --- | --- | --- |
| campaign live | `GET /api/mines/campaigns/active` | `6af02e3416e8377a877b1579` "Instagram — follow", `rate_per_task: 3`, `budget_remaining: 135` |
| upload image proof | `POST /api/mines/upload` (multipart field `proof`) | `documentRef: 6acee6c8…-1794175159870-…-proof.png` |
| submit | `POST /api/mines/submissions` | HTTP 200, `_id 6af0f0d1d12e36179710a9c8`, `status: manual_review` |
| approve | `POST /api/mines/submissions/:id/approve` + `Idempotency-Key` | `status: auto_approved`, `reward_amount: 3` |

Money side, read back from MongoDB after the approval:

- `users.mlpts_balance` — 0 → **3**
- `wallettransactions` — `credit 3 MLPTS "Task reward approved by admin"` (`6af0f2c0d12e36179710a9cc`)
- `mallpointaccounts` — `mall1nma8m9…` balance **3** (the conversion-eligible ledger, GATE 61 sync)
- `campaigns` — `completions_count` 0 → **1**, `budget_remaining` 135 → **132**
- `notifications` — "Mallpoints earned", "Proof approved"
- API read-back: `GET /api/creator-space/balance` → `{"mlpts_balance":3,"walletAddress":"mall1nma8m9…"}`

Note on `wallettransactions.user_id`: it is stored as an **ObjectId**, so a
string-keyed query silently returns nothing. Any ad-hoc audit script must query
with `ObjectId(...)` (this is the same dual-representation trap the clearance
script had to handle).

## 2. The gap that was found: no reviewer can be assigned

`autoAssignReviewers` deliberately excludes the submitter:

```js
const pool = await MinesReviewer.find({ stakeStatus: 'active', validator_id: { $ne: task.miner_id } });
```

After the clearance there is exactly **one** `minesreviewers` record — the
50-MLPTS stake belonging to `…4e6`, which is the submitting account. So the pool
was always empty and every submission came back as:

```
assigned_validators: []      assignment_status: "none"      votes_required: 6
```

`votes_required: 6` was the schema *default* leaking through: the task was left
completely untouched, so it claimed a six-reviewer quorum was outstanding when
nobody existed to vote. Nothing was broken about the payout (admin approval
worked, see §1) but "staked reviewer can have visual access" could not be
reached through the UI, and the admin queue gave no hint why.

## 3. What was changed

Backend:

- `models/TaskSubmission.js` — `assignment_status` enum gains **`no_reviewers`**.
- `services/minesReviewService.js` — `autoAssignReviewers()` now marks that
  state explicitly (`assignment_status: 'no_reviewers'`, `votes_required: 0`,
  empty assignment, no voting deadline) instead of leaving the defaults behind.
- `routes/taskAssignment.js`
  - `GET /tasks/pending-assignment` includes `no_reviewers`, so these tasks stay
    visible in the admin queue.
  - `POST /tasks/:id/assign` accepts **1–6** reviewers (was: exactly 6, which
    made it impossible to hand a task to the one or two reviewers who actually
    exist), sets `votes_required` to the number assigned, zeroes the weighted
    tally, accepts a task already marked `no_reviewers`, and **refuses to assign
    the submitter** — `assigned_validators` is the exact authorization key
    `GET /api/mines/proof/:ref` checks, so naming the miner would grant them
    reviewer access to their own upload.

Frontend:

- New shared `features/mines/ProofView.tsx` (extracted from the reviewer queue)
  builds the href against `config.apiBaseUrl`. **Bug fixed:** the admin Mines
  panel rendered `href="/api/mines/proof/…"` as a page-relative link, which
  404s in production where the static frontend and `api.mallchain.network` are
  different origins.
- `features/admin/categories/CategoryPage.tsx` — the Mines review rows now show
  the proof **inline** (same thumbnail the staked reviewer sees) plus a
  one-line reviewer state ("No staked reviewer available — awaiting your
  decision" / "0/1 reviewer votes in").
- `features/mines/MinesValidatorQueue.tsx` — imports the shared component.

`checkAndResolve()` needed no change: its quorum is `ceil(assigned × 2/3)` and
the weighted-threshold decision is ratio-based, so a one-reviewer panel resolves
correctly.

## 4. Verification

Unit/integration:

- `backend`: `minesReviewService.test.js`, `taskAssignmentRoutes.test.js`,
  `minesProofAccess.test.js`, `downloadsRoute.test.js` — all green. Along the
  way the review-service and task-assignment suites were fixed to match code
  that had already changed: they lacked `User.findById` / `decryptUserPii` /
  `mallpointsService` mocks, so every `settle()` payout path 500'd in test
  (`User.findById is not a function`) and the assign route 500'd on the audit
  actor line.
- `mallchain-os-v14`: `npx tsc --noEmit` clean; vitest **1034 passed / 2 failed**
  before this session's test update — the two failures were stale assertions in
  `services/security.test.ts` expecting digits-only secrets, which the
  2026-11-08 Cipher Wall change intentionally allows; rewritten to the
  glyph-count/length contract (34 tests, all passing).

Live chain / API (the submission was reverted to `manual_review` from a
pre-change snapshot for this exercise and restored exactly afterwards; the
approval credit was never re-run, so `mlpts_balance` stayed at 3 and the
"Task reward approved by admin" transaction count is still exactly 1):

| check | observed |
| --- | --- |
| `autoAssignReviewers()` against the live pool | `manual_review / no_reviewers`, `votes_required 0`, `assigned []`, no deadline |
| admin queue `GET /api/admin/mining/submissions/pending` | lists the task as `manual_review \| no_reviewers \| votes_required 0 \| proof true` |
| `POST /tasks/:id/assign` with the miner | **400** — `The submitter cannot be assigned as a reviewer of their own task` |
| `POST /tasks/:id/assign` with one reviewer | **200** — `assignment_status: assigned`, `votes_required: 1`, `assigned_validators: ["…4e5"]` |
| reviewer `GET /api/mines/proof/:ref` | **200** `image/png`, byte-for-byte identical to the stored file |
| reviewer `GET /api/task-assignment/my-assigned` | the task, with its `proof_url` |
| miner `GET /api/creator-space/balance` | `{"mlpts_balance":3,"walletAddress":"mall1nma8m9…"}` — unchanged by assignment |

The first proof on that submission was a **1×1-pixel placeholder PNG (68 bytes)**
left over from an October test run, so the visual check was repeated with a real
image: `POST /api/mines/upload` with a 512×512 PNG →
`documentRef: 6acee6c8…-1794177399676-pwa-512x512.png`, then fetched as the
*assigned reviewer* (account `…4e5`, who owns nothing in that path and was not
the file owner) → `200 image/png 73415 bytes`, `512x512`, identical to source.

Cleanup of the exercise's residue: the assign route upserts a `minesreviewers`
row to count the assignment, which created a `stakedAmount: 0` row for `…4e5`
at 22:36 during the demo. That row was deleted; the only reviewer record left is
the genuine 50-MLPTS active stake on `…4e6`. Audit-log entries for the demo
assignments/approvals were left in place — they are the tamper-evident trail of
actions that really happened.

Not exercised live: casting a real reviewer **vote** through to `settle()`. It
would pay the submitter a second time on the account whose balance §1 documents,
and the third real human account needed to make that honest no longer exists
after the clearance. That leg is covered by the
`checkAndResolve`/`settle` jest suites instead.

## 5. What still needs a human decision

Reviewer quorums need real staked reviewers. The mechanism is live — a user
stakes ≥ 50 MLPTS via `POST /api/task-assignment/reviewer/stake` and
auto-assignment starts including them. Until a second human account does that,
every Mines submission routes to the admin queue as `no_reviewers`, which is now
visible and labelled instead of looking like a pending six-person vote.

## 6. Production frontend bundle carrying these changes

`mallchain-frontend-production-20261109_013811.zip` (repo root, 980,770 bytes,
sha256 `6d6801c0b01ca5c4f63995bd4e30cdb622c6ab1ced8ee72ca5055a934a0eb949`,
136 files, dist contents at the archive root — the structure Namecheap expects).

Built with `.env.production` (`VITE_API_BASE_URL=https://api.mallchain.network`),
so the proof hrefs resolve against the API origin rather than the static host.
Contains this session's admin Mines review panel + shared `ProofView` chunk, and
supersedes every earlier zip: it is the first production bundle to include the
2026-11-08 send/receive/cash-out work, the Cipher Wall change, and the reviewer
labelling. `grep` over the archive found no credentials, no `.env`, and the only
`localhost:4000` string is inside the dev-only `DevHub` chunk (pre-existing).

## 7. Follow-up pass: stale Mines test mocks, and two notifications that never sent

Done after §4, while driving the remaining Mines-related backend suites green.
All changes are backend-only — §6's frontend zip is unaffected and does not need
a rebuild.

**a) `minesCampaignCreate.test.js` — fixtures behind the route contract.** Its
anti-abuse tests still mocked campaigns without `creator_id` and mocked the
creator without `creator_level`, so every request died at the valid-task
enforcement (`mines.js`: "campaign has no creator — cannot validate task
origin" / "creator is no longer authorized") before the abuse check they were
meant to exercise ran, and a `400` was recorded instead of the expected `429`.
The `POST /api/mines/submissions` contract also changed under the last test in
that block: `campaign_id` is now required, so "non-campaign submissions skip
abuse checks entirely" described behavior that no longer exists.

Repairs, in `backend/src/__tests__/minesCampaignCreate.test.js`:
- campaign fixtures carry `creator_id`, and a `creatorLookup()` helper answers
  `User.findById(id).select('banned creator_level role').lean()` — keyed on the
  id, so a "banned creator" fixture can't accidentally trip requireAuth's ban
  check on the *submitter* (which is what happened first: the test got a 403
  from the auth layer, not the 400 from the enforcement it was testing).
- the obsolete test became `refuses a submission that names no campaign`.
- three new tests cover enforcement that previously had no coverage at all:
  banned creator → 400, creator downgraded below level 1 → 400, and admin-owned
  campaigns exempt from the level check → 200.

**b) `minesLeaderboard.test.js` — its `User` mock only had `find`.** The
leaderboard handler decrypts every row (`User.decryptUserPii`) and its `catch`
fails open to an empty board, so the missing mock made the route answer `[]` for
real data and the suite's own fail-open test hid it. Added the decrypt stub.
That file also never mocked the auth-cache/token-denylist modules, whose real
clients hold an open Redis socket: the suite ran to completion but jest never
exited. Both stubbed, matching the sibling Mines suites.

**c) Two Mines notifications were silently dropped.** Found while reading suite
output: `mines.js` emitted `mining.proof_submitted` and `mining.proof_rejected`
with camelCase payloads (`{submissionId, campaignId, taskType}`), while the
catalogue templates require `campaign_name` + `submission_reference` and
`campaign_name` + `user_safe_reason`. `notificationEngine.validateRequired`
rejects the dispatch, the route swallows it in `.catch(() => {})`, and the only
trace is a warn line — so submitters never learned their image proof had been
received, and never learned it was rejected either (the approve path had already
been corrected on 2026-11-01; these two were missed).

Both call sites now pass catalogue-exact fields, the reject reason goes through
`activityEvents.userSafeReason()` (the engine's sanitizer for admin free-text —
angle brackets, control characters, length) the same way KYC decisions do, and
`backend/src/__tests__/minesProofNotificationContract.test.js` guards it by
reading each event's `required` list out of `notificationCatalogue` itself rather
than restating it: change a field name in a route without changing the template
and the suite fails instead of the notification quietly disappearing again.

**d) `sendController.test.js` — 10 failures, 56 s, and a crash after teardown.**
The ReceiveIntent anti-cheat middleware (§task from 2026-11-07) is mounted on
both broadcast relays, but the send suite never mocked its model, so every
`POST /api/send/mallcoins` / `/mlcns/transfer` request buffered on a Mongo
connection that does not exist under jest and died at the 5 s test timeout —
including the "rejects unauthenticated requests" test, because the middleware
runs before auth. `middleware/receiveIntent.js` also required `utils/logger`
lazily *inside* its fail-open catch, which is how a post-teardown
`Cannot read properties of undefined (reading 'warn')` crash got produced, and
would turn a "log it and let the transfer through" path into a throw.

Fixes: `logger` required at module scope; the send suite mocks
`models/receiveIntent` (`findActive → null` = the classic any-amount path); and
the middleware, which previously had zero coverage, gets its own 12-test suite —
no live intent, `validatedBody` precedence, non-judgeable bodies skip the lookup
entirely, exact match attaches the intent, float noise (`0.1 + 0.2`) still
matches in integer micro-MLCNS, a different amount returns 409 and flips the
intent to `failed` for both parties (with the attempt pushed to the audit
array), the 409 still lands when writing the failed state itself fails, a broken
lookup fails open and logs, and `settleReceiveIntent` marks the intent
`satisfied` only on a 2xx relay.

**e) Suite state.** Each suite touched above, run on its own:

| suite | result |
|---|---|
| `minesCampaignCreate` | 11/11 (was 4 failing) |
| `minesLeaderboard` | 2/2 (was 1 failing) |
| `minesReviewService`, `minesProofAccess`, `taskAssignmentRoutes` | green |
| `minesProofNotificationContract` | 3/3 (new) |
| `receiveIntentMiddleware` | 12/12 (new) |
| `sendController` | 25/25, 1.5 s (was 15/25, 56 s) |
| all six Mines + task-assignment suites together | 54/54 |

Backend at full default concurrency: 97 passed / 12 failed suites, 916 passed /
20 failed tests — versus 93 passed / 14 failed suites and 56 failed tests before
this pass (the recorded 2026-11-01 baseline). Suite-to-suite the change is: the
four Mines/task-assignment suites and `sendController` went green, and
`minesProofNotificationContract` + `receiveIntentMiddleware` joined the run.
Three of the 12 (`minesCampaignCreate`, `badgeRoutes`,
`downloadsRoute`) are worker-starvation timeouts, not failures — the same three
pass 42/42 when run together as an isolated group, and each takes ~2 s instead
of the 24–44 s the contended run gave them. The frontend suites show the same
behavior under Go cross-compiles, so a full-suite FAIL line is never evidence
on its own.

The nine suites that really are still red, each re-run standalone (failing /
total tests):

| suite | standalone |
|---|---|
| `gdprService` | 1 / 8 |
| `referrals` | 1 / 3 |
| `burnTxBuilder` | 1 / 6 |
| `faucetController` | 3 / 9 |
| `adminAuth` | 1 / 3 |
| `authRegisterReferral` | 3 / 6 |
| `stakingController` | 2 / 9 |
| `kycController` | 3 / 20 |
| `kyc.model` | 1 / 5 |

16 failing tests. None of them touch Mines, send, or notification code, and none
of the nine appeared or disappeared during this pass. One suite from the
2026-11-01 list, `withdrawalLiquidityQueueService`, did not fail in either full
run this session (it was not re-isolated, so treat that as "not currently
reproducing" rather than "fixed").

The dev backend was restarted after these edits, so the running process matches
source (`GET /api/health` 200, "Background workers started" logged). Live chain
checked at the same time: height 292,780 and advancing, MLCNS priced 0.62 buy /
0.58 sell KES with `last_update_height` 292,700 — i.e. still inside the
[base, 1.5×base] band after the 2026-11-08 pricing fix, no ratchet drift.

Frontend, unchanged this pass but re-verified because §6's zip ships it:
`npx tsc --noEmit` clean, and `vitest run` = 45 passed / 1 failed file
(1036 tests passed, 8 todo). The one failure is `src/load-test/concurrent-load`
timing out inside the full run; all 9 of its tests pass in 36 ms when the file
is run alone, so it is the same worker-contention class as the backend flakes
above, not a regression.
