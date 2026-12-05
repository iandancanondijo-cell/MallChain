# Mallcoin `crosschain-ics20-v2` Upgrade Runbook

Date: 2026-11-29  
Status: prepared and rehearsed locally; not scheduled or deployed  
Applies to: maintained Mallchain source at base revision `5b9d2c2b0c1f351c8ba4379fe9789b9db7546996` plus the uncommitted pricing/crosschain changes described in the verification report

## Safety Gate

This document is a procedure, not authorization to execute it. Production governance submission, validator coordination, binary replacement, service downtime, rollback, and any financial broadcast each require explicit operator approval.

The local rehearsal used only disposable chains under `/tmp/mallchain-upgrade-rehearsal-20261129`. No live binary was swapped, no live service was stopped, no real funds were moved, and Vault was not unsealed.

Do not begin a production upgrade until:

- an exact live-state export has passed an isolated rehearsal;
- every validator has staged and hash-verified the new binary;
- rollback and incident owners are available;
- the governance authority, deposit, quorum, voting period, and validator participation are confirmed;
- automatic restart or self-healing jobs cannot launch the legacy binary during the halt;
- the maintenance window and client-facing status communication are approved.

## Upgrade Contents

Plan name:

```text
crosschain-ics20-v2
```

The handler:

1. Ensures the crosschain custody module account exists and fails before pricing writes if its address is already occupied by an incompatible account.
2. Calls `MlcoinKeeper.NormalizePricingState`.
3. Runs registered module migrations, including crosschain consensus version 1 to 2.

Pricing normalization:

- clamps buy/sell into `[62, 93]` and `[58, 87]` cents;
- marks activity accounting as windowed;
- clears stale lifetime activity counters;
- initializes the pricing watermark at zero;
- preserves trade records, volume diagnostics, period label, and quote update height;
- stages all changes in one cached context.

## Mandatory Store-Loader Rule

The supported legacy binary already mounts the `crosschain` KV store.

`storeUpgradesForUpgrade("crosschain-ics20-v2")` must return `nil`. Do not add `crosschain` to `StoreUpgrades.Added` for this plan.

Adding an existing IAVL store changes its expected initial version and can produce:

```text
initial version set to <upgrade height>, but found earlier version 1
```

The corrected regression test is:

```text
TestCrosschainUpgradeDoesNotRemountExistingStore
```

A chain topology that predates the crosschain module needs a distinct plan name and a separately reviewed store-addition migration. Do not overload this plan for that topology.

## Verified Binary

Local rehearsal artifact:

```text
/tmp/marketplaced-pricing-ibc-verify
SHA-256 9bc7585841c3a6473ed8970b5a47bef3c8fe91a2a750400c2346351dab5ea7af
```

Verified build metadata:

```text
Go 1.25.8 linux/amd64
Cosmos SDK v0.53.4
CometBFT v0.38.21
ibc-go v10.4.0
```

Before production, rebuild from the reviewed tree and record a new immutable SHA-256. Do not assume the temporary rehearsal binary is the production artifact.

The maintained `marketplaced` root command exposes `start`, `comet`, `completion`, `export`, `module-hash-by-height`, `rollback`, and `version`; it does not expose a root `tx` or `query` command. Use a reviewed Cosmos SDK signing/query client for governance and post-upgrade queries. The disposable CosmJS rehearsal script demonstrates the required message encoding.

## Preflight Checklist

### Artifact and Source

- Confirm the source revision and reviewed diff.
- Build with `/usr/local/go/bin/go build -o <staged-binary> ./cmd/marketplaced`.
- Record `sha256sum <staged-binary>` and build metadata.
- Confirm the store-loader test and full Go suite pass.
- Stage the identical binary on every validator.
- Verify executable permissions, ownership, disk space, and the service's absolute binary path.

### State and Governance

- Record current chain ID, latest height, app hash, catching-up state, and validator participation.
- Record current crosschain consensus version and confirm the store already exists.
- Record current buy/sell quote, activity counters, pricing cursor state, and activity-window version.
- Record existing IBC clients, connections, channels, packet commitments, and module-account balances.
- Confirm governance authority, minimum deposit, quorum, threshold, veto threshold, and voting period from live params.
- Confirm enough validators can vote within the voting period.
- Choose a height with an operator-approved margin. Do not reuse the rehearsal's short `currentHeight + 10` schedule.

### Backups and Coordination

- Create a consistent application-state export and preserve it off-box.
- Back up every validator's application data, CometBFT data, configuration, and encrypted key material according to the operator's custody procedure.
- Record the exact service commands and previous binary hashes.
- Disable only the approved automatic restart/healing behavior for the maintenance window.
- Confirm that all validators will be available at the halt height.
- Keep Vault sealed unless its owner independently supplies the required unseal shares; the upgrade does not require Vault access.

## Read-Only State Checks

Raw ABCI queries are useful because the current application binary has no root query command. Use the operator's RPC endpoint and URL-encode both the quoted path and hex data:

```bash
curl --get "$RPC/abci_query" \
  --data-urlencode 'path="/store/mlcoin/key"' \
  --data-urlencode 'data=0x<hex-key>'
```

Collection keys:

| Record | Store | Hex key |
| --- | --- | --- |
| Market price | `mlcoin` | `6d61726b657450726963652f76616c75652f` |
| Activity metrics | `mlcoin` | `61637469766974794d6574726963732f76616c75652f` |
| Module intervals | `mlcoin` | `705f6d6c636f696e5f696e74657276616c73` |
| Pricing cursor | `mlcoin` | `705f6d6c636f696e5f70726963696e675f61637469766974795f637572736f72` |
| Crosschain module version | `upgrade` | `02` followed by ASCII `crosschain` |

Market price and activity metrics are protobuf; intervals and cursor are JSON. ABCI returns the value base64-encoded.

The upgrade completion key is:

```text
0x01 || uint64_big_endian(first_upgraded_commit_height) || "crosschain-ics20-v2"
```

A present value of `0x01` means the plan completed at that height.

## Governance Proposal Rules

Use a height-based `cosmos.upgrade.v1beta1.Plan`:

```text
name: crosschain-ics20-v2
height: <approved height>
info: <reviewed description>
```

Omit the protobuf timestamp. Do not materialize it as `1970-01-01T00:00:00Z`; the SDK treats that as a deprecated time-based upgrade.

When constructing `MsgSubmitProposal` with CosmJS:

- set the authority to the governance module account, not a validator or relayer address;
- encode the nested `MsgSoftwareUpgrade` to bytes for the proposal's `Any.value`;
- delete `upgrade.plan.time` before encoding when the plan is height-only;
- use the actual live deposit and fee parameters;
- use sync broadcast only if the operator then confirms inclusion and the proposal in state.

The disposable rehearsal originally failed twice for these exact encoding issues: an object instead of encoded bytes produced an empty upgrade message, and a materialized zero timestamp produced a deprecated time-based plan. Both failures are safe rehearsal failures; neither should be reproduced on production.

Submit the proposal, confirm its ID and exact plan height, complete the deposit, collect votes, and verify `PROPOSAL_STATUS_PASSED` before the halt. A passed proposal is not proof that the new binary is staged or that the migration will succeed.

## Halt and Binary Replacement

1. Monitor all validators through the approved halt height.
2. Confirm the expected log message:

   ```text
   UPGRADE "crosschain-ics20-v2" NEEDED at height: <H>
   ```

3. Confirm every validator is halted at the same height and no client is being told the chain is healthy.
4. Stop the old node processes using the approved service procedure.
5. Record the last committed pre-upgrade height and app hash.
6. Replace the staged binary atomically where the service manager supports it.
7. Re-run `sha256sum` on the deployed path.
8. Start one validator with the new binary and watch the upgrade handler before starting the rest.
9. Confirm the log sequence:

   ```text
   applying upgrade "crosschain-ics20-v2" at height: <H>
   migrating module crosschain from version 1 to version 2
   migrated crosschain custody state to v2
   committed state height=<H+1>
   ```

10. Start the remaining validators only after the first upgraded commit succeeds.
11. Confirm block height advances, validators sign, and clients catch up.

In the rehearsal, the plan halted at height 67 and the first maintained commit was height 68. The applied-plan completion record is keyed by that first upgraded commit height.

Do not let an automatic job restart the legacy binary after the halt. The legacy binary will encounter the same scheduled upgrade and halt again.

## Post-Upgrade Verification

### Chain State

- Height advances beyond the first upgraded commit.
- The upgrade completion key exists at the expected height with value `0x01`.
- Crosschain consensus version is `2`.
- The crosschain module account exists with the expected address and no unintended permissions.
- Buy price is within `[62, 93]` cents.
- Sell price is within `[58, 87]` cents.
- Existing trade records and historical volume diagnostics are preserved.
- Pricing cursor is initialized.
- Activity-window version is `1`.
- Activity counters are zero at the upgrade reset height.
- The activity reset height equals the first upgraded commit height.
- The quote does not increase over subsequent empty pricing evaluations under normal block cadence.

Do not fabricate activity to test the upward path. If an upward-path test is required, use an isolated chain and synthetic transactions.

### IBC State

- Existing clients remain usable and are not expired.
- Existing connections remain `STATE_OPEN`.
- Existing channels remain `STATE_OPEN` with their negotiated version and ordering.
- Packet commitments, acknowledgements, escrowed balances, and voucher metadata reconcile.
- Relayers resume without replaying completed packets or double-releasing custody.

The upgrade is not permission to create a public route or move real funds.

### Backend and Frontend

- REST buy/sell values are decimal KES and remain within `0.62–0.93` and `0.58–0.87`.
- `market_price.raw` contains integer-cent diagnostics.
- On-chain buy configuration reports `fallback: false` and `source: onchain`.
- Socket quotes report `source: chain`.
- Unknown provenance is not displayed as verified.
- Cash-out preview, submission, settlement preflight, B2C payout initiation, manual withdrawal payout, and admin retry reject unverified or fallback pricing.
- A temporary price-verification failure preserves queued signatures and leaves an already-broadcast sale retryable in `pending_review`.
- Wallet charts continue to show honest loading and failure states.
- No API response is divided by 100 twice.

### Operations

- Confirm monitoring, alerts, logs, RPC, REST, gRPC, and relayer health.
- Re-enable only the approved automation after the verification window.
- Publish the operator's post-upgrade status and any remaining limitations.
- Keep Vault sealed unless the owner separately authorizes and performs unseal.

## Failure and Rollback Rules

If the new binary fails before any upgraded block commits, stop the rollout and convene the validator/incident owners. Restarting the legacy binary is not a complete recovery because the scheduled plan can trigger another halt. Do not delete plans, reset a single validator, or improvise state edits.

If an upgraded block commits, a binary-only downgrade is unsafe. The old binary may not understand crosschain v2 or the changed module hashes. Rollback requires an explicitly authorized, coordinated restore of the pre-upgrade snapshot on every validator, with a documented app-hash and custody reconciliation plan.

Never force-push, force-reset, or roll back one validator independently. Any rollback is a separate destructive action requiring explicit approval.

## Rehearsal Evidence

The disposable rehearsal proved:

- real governance passage;
- a genuine legacy halt;
- successful start of the corrected maintained binary against retained state;
- crosschain migration 1 to 2;
- pricing correction from `11/10` to `62/58` cents;
- initialized zero cursor and windowed activity accounting;
- module-account creation;
- resumed block production beyond 2600;
- no empty-tick price increase.

It did not prove an exact live-state export, multi-validator public operation, non-Cosmos transfers, or production rollback.

See `MALLCOIN_PRICING_IBC_VERIFICATION_2026-11-29.md` for hashes, raw-state evidence, IBC transfer reconciliation, suite results, and deliberate limits.
