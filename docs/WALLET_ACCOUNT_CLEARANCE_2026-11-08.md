# Wallet & account clearance — completed 2026-11-08

Directive: keep only the four keeper wallets (FOUNDER, TEAM, AFA, Ortopharm) and
the accounts/wallets belonging to real users; refund the test wallets' MLCNS and
clear the test accounts out.

This ran in two halves — the on-chain state (genesis + cold restart) and the
MongoDB userspace (accounts + dependent records). Both are done and verified.

## Final state

**Accounts: 10, from 45.** 35 machine-generated test fixtures deleted.

| role       | account | wallet |
|------------|---------|--------|
| superadmin | enochbosire@mallchainadmin.com | none |
| superadmin | iandancan@mallchainadmin.com | `mall1nma8m9…` (= ORTOPHARM keeper) |
| admin      | derrickokello813@gmail.com | none |
| user       | dancanianondijo@gmail.com | none |
| user       | violetadhiambo505@gmail.com | none |
| user       | duncanianondijo@gmail.com | none |
| user       | kumurifarm@gmail.com | `mall1g3xh5…` (0 MLCNS) |
| user       | eetate049@gmail.com | none |
| user       | marcosbrian072@gmail.com | `mall1ykx8s…` (0 MLCNS) |
| user       | mutumacollins074@g.mail | none |

`mutumacollins074@g.mail` has a malformed email domain but was not created by
any of our test scripts, so the fixture patterns deliberately left it alone — a
typo'd real signup is recoverable, a wrongly-deleted one is not.

**On-chain mlcoin wallets: 6, from 51 at the start of the clearance.**

| wallet | MLCNS | why it stayed |
|--------|-------|---------------|
| `mall1p9f39uylkjv…` FOUNDER | 160,077,137.106734 (160,000,000 locked, `unlock_time = 0`) | keeper |
| `mall1fgfc4hdtsdy…` TEAM | 90,000,000 | keeper |
| `mall1nma8m9jl3e5…` ORTOPHARM | 3,000,032.999977 | keeper + the superadmin's own wallet |
| `mall1x9vewxjw4k7…` AFA | 1,500,000 | keeper |
| `mall1msa4wcpvw20…` faucet | 81,583.130139 | `.env` FAUCET_MNEMONIC — operator infra, kept by your explicit choice |
| `mall1e3v6mxpsdgp…` pool/mallpoints reserve | 101.5 | the `walletAddress` on all 19 `mallcoinpurchases`, the badge purchase and the liquidity reconciliation row — deleting it would break pool reconciliation |

The 45 removed wallets account for 11,143.32 MLCNS (0.0044 % of supply): 22
wallets holding 7,613.326140 MLCNS went in the first pass (task #48), after the
recoverable ones had already been swept to FOUNDER, and 25 more holding
3,529.994474 MLCNS went in this second pass. The second batch were already
orphans — browser-generated wallets from earlier test runs whose mnemonics were
never stored anywhere.
This is where the "refund" part of the directive hits a hard limit: funds in a
wallet with no key cannot be transferred out, only removed from the state.
That includes the 10 MLCNS previously reported as permanently stranded at
`mall1pkzx7nleumq…`; it is no longer stranded, it simply no longer exists.

## What was deleted in MongoDB

176 documents across 9 collections, exported first to
`backups/pre-clearance-20261108_105725/purged-2026-11-08T21-12-57-476Z.json`:

```
kycs 4 · notifications 113 · notificationpreferences 12 · usersettings 2
wallettransactions 3 · reports 2 · receiveintents 2 · mallpointaccounts 3
users 35
```

Deliberately **not** purged: `mallcoinpurchases`, `badgepurchases`,
`liquiditypoolactivities`, `liquidityreconciliations`, `auditlogs`,
`auditchains`, `anchorregistries`, `burnpolicies`, `dynamicburnthresholds`,
`maintenancemodes`, `economystates`. Those rows are what reconciliation
compares against on-chain reserves and what the tamper-evident hash chain
covers; a record of a payment that really happened stays true even when the
account that made it was a fixture. No superadmin is deletable by the script at
all — it refuses on role before it looks at anything else.

### Follow-up sweep: 15 orphan documents

The classification above finds dependents *through* the accounts being deleted,
which only works for fields that store the reference as an ObjectId. Half the
schema stores it as a plain 24-char hex string instead
(`tasksubmissions.miner_id`, `campaigns.creator_id`, `eduresources.authorId`,
`conversations.participants`), and `$in` never crosses that type boundary — so
the first pass reported "tasksubmissions 0 / campaigns 0" while orphan rows
from already-deleted accounts were sitting in those collections. `--orphans`
asks the other question (does any living account still resolve from this
record?) and removed:

```
notifications 12 (owners deleted in the pre-October wipes)
tasksubmissions 2 · campaigns 1 (an "active" campaign with no creator)
```

exported first to `purged-orphans-2026-11-08T21-50-57-863Z.json`. A broad scan
across every collection for dead 24-hex user references now comes back clean
except `liquiditypoolactivities.userId` (13 rows), which is preserved on
purpose: those rows record real liquidity events and the ledger stays true even
though the account pointer is dead.

## How to re-run or undo

```
node backend/scripts/clearance-inventory.js        # read-only join of accounts ⇄ chain wallets
node backend/scripts/clearance-apply.js            # dry run: prints the account plan
node backend/scripts/clearance-apply.js --apply    # executes, after writing the purge export
node backend/scripts/clearance-genesis-prune.js    # export + print the wallet plan, writes nothing
node backend/scripts/clearance-genesis-prune.js --from <export> --write
```

`clearance-genesis-prune.js` only ever deletes a wallet it can prove is
disconnected: not a keeper, not derivable from FAUCET/TREASURY/OPERATOR_MNEMONIC,
not referenced by a surviving account or mallpoint account, not named in a
preserved financial ledger, and not mentioned anywhere else in the genesis. The
derivation prints addresses only — the mnemonic phrases never leave the env.

Restore points, all under `backups/pre-clearance-20261108_105725/`:
`mongodump/` (full pre-clearance database), `chain-data/` and
`chain-data-cold-290645/` (pre-restart node state), `marketplaced.pre-clearance`
(the binary), `live-genesis-export-final.json` (state at height 291,543 with all
31 wallets), `genesis.json.applied-before-pass2`, and the running config was
backed up to `clearance_genesis.json`.

## Consequences to be aware of

The chain was cold-restarted twice (height 290,646 → 291,544). Indexed
transaction history before each restart is gone: the block explorer starts from
the new height, and the on-chain half of the audit-anchor record restarts there
too. The MongoDB hash chain (`auditchains`, 13 entries) and
`anchorregistries` were kept intact, so the off-chain ledger still covers
everything that ever happened; only the on-chain receipts of those older
anchors are no longer queryable. This was the accepted trade-off when "sweep
what we can, then restart the chain" was chosen.

## Verification after the restart

- Node producing blocks: height 291,593 and advancing, `catching_up: false`.
- `wallet_balance` returns exactly the 6 wallets above, balances to the base unit.
- Price is at the chain floor: `buy 0.62 / sell 0.58 KES`.
- Pool unchanged by the prune: `reserve0 100 MLCN / reserve1 62 KES`,
  `reserveSource: purchase-ledger`, `source: blockchain`.
- Superadmin login returns HTTP 200; all 10 retained accounts still carry a
  bcrypt hash (`$2b$10$`, one admin `$2b$12$`) — nothing in the clearance
  touched password fields.
- `GET /api/onchain/wallet/<addr>/balance` (fixed during this work — it used to
  read `cosmos/bank` and answer `balance: 0, success: true` for a wallet holding
  3 M MLCNS) now returns `3000032999977` base units / `3000032.999977` MLCNS.
- Cash-out pre-acceptance math live: `POST /api/buy/sell/quote` for 500 MLCNS →
  quoteId `4f7d808e…`, fee `− 0.004850 MLCNS` (0.00097 %), total debit
  500.004850, `maxSellableMlcns 3,000,038.9…` from the chain, and the honest
  settlement mode `queued_liquidity` because the pool's KES side is 62 KES.
- Backend restarted clean: `Background workers started`, zero warn/error lines.

Cash-out still cannot pay anyone today, and that is unchanged by the clearance:
it is a capital problem (KES 62 in the pool against a 350 KES minimum), tracked
as the open owner decision on funding the pool versus lowering the minimum.
