# Governance proposal draft — set badge_issuer and points_issuer

Status: **SUBMITTED 2026-12-12** — proposal id **0** (first on the custom `x/governance`
module). Submit tx `06B3EE56421369F10014331FFDB59F0ABFD8966146381984CA728D526D32F34A`,
YES vote tx `A32D6BBCA9979333E351085B77D977ED42E56E296765B17B11181A9DF30C895C`.
On-chain record verified via abci_query `/store/governance/key` with
`p_proposals` + 8 zero bytes: the stored proposal holds both `MsgUpdateParams`
messages naming the **new operator** `mall1wgygxu8lgalnvg76q8rjkzpy652s7salsxku7e`
(see docs/key-rotation-runbook.md for why the issuer is a new wallet). Params take
effect when the proposal executes, ~**2026-12-19T15:58Z**. Known gap: backend
`GET /api/governance/proposal/0` answers `proposal_not_found` because it only
queries the cosmos gov module — the custom module's store is invisible to it.

The reference below is kept as-submitted for provenance (issuer address updated to
the rotated wallet).

## Why this proposal exists

Both issuance parameters are **unset** on `mallchain-1`:

- `/store/badge/key["p_badge"]` → empty
- `/store/mallpoints/key["p_mallpoints_params"]` → empty

The keepers treat an empty issuer as "nobody":

- `x/badge/keeper/msg_server_issue_badge.go:31` — `params.BadgeIssuer == "" || msg.Creator != params.BadgeIssuer`
- `x/mallpoints/keeper/msg_server_award_points.go:47` — same shape

So every `MsgIssueBadge` / `MsgAwardPoints` fails on-chain regardless of who signs. Badge and Mallpoints
issuance are dead until these params name the wallet the backend actually signs issuance txs from.

## Who does what (three distinct addresses)

| Role | Address | Key | Does |
|---|---|---|---|
| Validator-owner (100% of voting power) | `mall130ec9f903l5ylmztxzwzawpywy2s43xrfwfplu` | `FAUCET_PRIVATE_KEY_HEX` (commented line in `backend/.env:62`, raw hex secp256k1) | signs the proposal, pays the deposit, votes YES |
| Backend issuance wallet (the issuer being named) | `mall13ajr9kyyyewhtcd797xjte7jsptar49j0nlwe2` | `OPERATOR_MNEMONIC` in `backend/.env` | signs `MsgIssueBadge` / `MsgAwardPoints` after execution |
| Proposal authority | `mall10d07y265gmmuvt4z0w9aw880jnsr700j33x75m` | keyless module account `gov` | executes the nested `MsgUpdateParams` |

The signer and the issuer are independent on purpose: the proposal can only pass if the signer holds voting
power (only the validator-owner does — 1,000,000,000 stake delegated, verified live), while the issuer named
inside the params must be the backend's issuance wallet. Signing key never needs to be the issuer.

## The proposal (text submitted verbatim)

- **Title**: `Set badge_issuer and points_issuer`
- **Summary**: `Both params are unset, so x/badge and x/mallpoints reject every issuance. This proposal names mall13ajr9kyyyewhtcd797xjte7jsptar49j0nlwe2 as issuer for both — the wallet the backend signs issuance txs from (OPERATOR_MNEMONIC).`
- **Metadata**: `Enable badge and Mallpoints issuance by naming the backend issuance wallet as issuer.`
- **Messages**:
  1. `marketplace.badge.v1.MsgUpdateParams` — authority `mall10d07y265gmmuvt4z0w9aw880jnsr700j33x75m`, `badge_issuer = mall13ajr9kyyyewhtcd797xjte7jsptar49j0nlwe2`
  2. `marketplace.mallpoints.v1.MsgUpdateParams` — same authority, `points_issuer = mall13ajr9kyyyewhtcd797xjte7jsptar49j0nlwe2`
- **Deposit**: 1,000 stake (the minimum per `x/governance/types/params_ext.go DefaultParams()`)
- **Expedited**: no

## The command

> **ROTATION WARNING (added 2026-12-11, U10):** the OPERATOR_MNEMONIC (issuer to be named,
> `mall13ajr9kyyyewhtcd797xjte7jsptar49j0nlwe2`) and the FAUCET_MNEMONIC were published in git history
> (commits `a5167f87` and `8ab83c87`, both already pushed to origin/main). The files are now removed and the
> working tree is clean, but the keys themselves must be considered public. **Rotate the operator key BEFORE
> submitting this proposal**, update `OPERATOR_MNEMONIC` (and the Vault copy when the owner next unseals),
> then run this proposal with `ISSUER_ADDRESS=<new operator address>`. Naming the still-exposed wallet as
> issuer would hand on-chain issuance to a key whose seed is public. The validator-owner signer key
> (`mall130ec9…`) is NOT in git history — the grep-based sweep confirms it appears only in `backend/.env`.

From the repo root (`/home/elle_bryson/Documents/MarketplaceBlockchain-Mallchain`):

```bash
SIGNER_PRIVATE_KEY_HEX="$(grep -oP '^#\s*FAUCET_PRIVATE_KEY_HEX=\K.*' backend/.env)" \
ISSUER_ADDRESS=mall13ajr9kyyyewhtcd797xjte7jsptar49j0nlwe2 \
node scripts/gov-set-issuers.js --execute
```

The key is passed via env only and is never printed, logged, or written anywhere by the script.
`ISSUER_ADDRESS` is required here — without it the script refuses (`BLOCKED`) because the signer is not the
backend issuance wallet, and naming the signer as issuer would hand issuance to the wrong key.

**Dry-run first** (same command without `--execute`): prints the full plan, live balances, and current
params. **Simulate** (append `--simulate` instead of `--execute`): signs + simulates the exact submit tx
against the live node, broadcasts nothing, locks no deposit. Verified 2026-12-11:

```
signer            mall130ec9f903l5ylmztxzwzawpywy2s43xrfwfplu  (1000000000 stake available, 1000000000 delegated)
SIMULATE OK — Nothing broadcast, no deposit locked.
Signer holds 100% of voting power, so --execute submits AND votes YES in one run.
```

## What `--execute` does

1. Broadcasts `MsgSubmitProposal` (deposit 1,000 stake attached) → prints the `proposal_id`.
2. Immediately broadcasts `MsgVote` (VOTE_OPTION_YES) from the same key.
3. Prints when params take effect (~7 days later, at the end of the voting period).

## Mechanics and risk

- **Voting period**: 7 days. **Quorum**: 0.334. **Threshold**: 0.5. Tally is stake-weighted; the
  validator-owner holds 100% of bonded voting power, so the YES vote alone passes the threshold.
- **Deposit burn risk**: the 1,000-stake deposit is **burned if the proposal fails to reach quorum**. The
  only realistic failure mode is submitting without the YES vote and never voting — the one command above
  avoids this by voting in the same run. If the script prints `proposal_id unknown`, vote manually once the
  id is known before the 7-day window closes.
- The chain runs one bonded validator, so there is no third party who could vote against.

## After execution — verify

1. **Params on-chain** (authoritative, no gateway needed):

```bash
curl -s -X POST http://localhost:26657 -H 'Content-Type: application/json' -d '{
  "jsonrpc":"2.0","id":"1","method":"abci_query",
  "params":{"path":"/store/badge/key","data":"705f6261646765","prove":false}}' | jq -r '.result.response.value' | base64 -d; echo
# expect: mall13ajr9kyyyewhtcd797xjte7jsptar49j0nlwe2

curl -s -X POST http://localhost:26657 -H 'Content-Type: application/json' -d '{
  "jsonrpc":"2.0","id":"1","method":"abci_query",
  "params":{"path":"/store/mallpoints/key","data":"705f6d616c6c706f696e74735f706172616d73","prove":false}}' | jq -r '.result.response.value' | base64 -d; echo
# expect: mall13ajr9kyyyewhtcd797xjte7jsptar49j0nlwe2
```

2. **Or just re-run the script dry** — it reads both params live and will print
   `Already set to this issuer — nothing to submit.` when the change is in effect.

3. **Proposal status** (backend): `GET /api/governance/proposal/:id` — PASSED/VOTING_PERIOD_ENDED state,
   tally, and execution result.

4. **End-to-end issuance proof**: trigger a real `MsgIssueBadge` and `MsgAwardPoints` from the backend
   (previously both failed with the empty-issuer rejection). That completes task #62 / F3.

## Preconditions already satisfied

- Tx-decode fix deployed: binary `govfix-20261211` (sha `5cf7ff9aaaef2a0a`) has been running since
  2026-12-11; the earlier `errUnknownField` rejection of this exact tx is fixed by regenerated descriptor
  blobs and locked in by `app/gov_tx_decode_regression_test.go` (3 tests, passing).
- Signer custody: the validator-owner key is present in `backend/.env` (commented `FAUCET_PRIVATE_KEY_HEX`,
  line 62) and derives to `mall130ec9f903l5ylmztxzwzawpywy2s43xrfwfplu` — verified offline, value never printed.
- Signer funds: 1,000,000,000 stake liquid + 1,000,000,000 delegated (live REST, 2026-12-11). The 1,000-stake
  deposit plus gas is trivially covered.
- Script simulated OK against the live node with this exact payload.
