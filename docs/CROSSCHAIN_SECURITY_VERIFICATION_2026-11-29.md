# Crosschain Security Verification

Date: 2026-11-29  
Repository: `/home/elle_bryson/Documents/mallchain-main-56caea3e`  
Branch: `fix/leaked-test-wallet-fixtures`  
Base revision: `5b9d2c2b` (crosschain changes are uncommitted)  
Verification type: local automated tests and source review; no live-chain deployment

## Result

The repaired Cosmos IBC v1 / ICS-20 bridge is verified locally to move native assets between two independent Mallchain application chains, mint and burn IBC vouchers, restore native custody on return, process success/error acknowledgements, and refund on timeout. The tests use the real ibc-go v10.4.0 channel callbacks, packet commitments, Tendermint light clients, and proof verification in `ibctesting.NewCustomAppCoordinator`.

This is not proof of Ethereum, Solana, Bitcoin, or other non-Cosmos transfers. No non-Cosmos adapter has been implemented. It is also not proof of a deployed relayer, public testnet, production upgrade, or live-funds operation.

## Proven Local Behavior

| Capability | Evidence |
| --- | --- |
| Native outbound transfer escrows source tokens and emits an ICS-20 packet | `TestTwoChainICS20BridgeTransfer` |
| Destination mints vouchers and a successful acknowledgement finalizes the bridge | `TestTwoChainICS20BridgeTransfer` |
| Returning a voucher burns it and unescrows the original native token | `TestTwoChainICS20VoucherReturnRestoresNativeToken` |
| Legacy voucher metadata can be migrated and then used for a real authenticated return | `TestTwoChainLegacyVoucherMetadataMigrationRestoresNativeToken` |
| Destination failure returns an error acknowledgement, refunds the original sender, and leaves no destination vouchers | `TestTwoChainICS20ErrorAcknowledgementRefundsSender` |
| Failed voucher return remints/refunds the voucher and restores native custody | `TestTwoChainICS20VoucherReturnErrorAcknowledgementRemintsVoucher` |
| Real timeout proof refunds the original sender and leaves no destination vouchers | `TestTwoChainICS20TimeoutRefundsSender` |
| Voucher-return timeout remints/refunds the voucher and restores native custody | `TestTwoChainICS20VoucherReturnTimeoutRemintsVoucher` |
| Unsupported IBC v2 transfer callbacks fail closed before token movement | `TestIBCV2TransferRouteFailsClosed` |

The integration tests are in `x/crosschain/ibc/integration_test.go`.

## Security Controls Verified

- Bridge callbacks authenticate the transfer ID, packet sequence, ports, channels, sender, receiver, amount, denomination trace, memo, timeout timestamp, and timeout height before calling ICS-20.
- Acknowledgement and timeout handling runs upstream ICS-20 custody movement before bridge finalization. A refund is issued only after ICS-20 returns custody to the `crosschain` module account.
- Authentication failure does not invoke ICS-20. ICS-20 failure does not finalize the bridge.
- Outbound native transfers escrow funds in the module account. Voucher returns burn the source-chain voucher before releasing native funds on the original chain.
- Packet denomination traces are preserved separately from the bank's hashed local denomination. `TransferKeeper.TokenFromCoin` is authoritative for packet denomination construction.
- Route creation requires authority and validates the live channel, connection, client, counterparty endpoints, ordering, and ICS-20 v1 version. Route validation is repeated before transfer.
- Manual proof completion is permanently disabled; local bookkeeping cannot release funds.
- The reserved `crosschain:` inbound memo namespace is parsed strictly. Malformed reserved memos fail, and inbound bridge receipt events that could be spoofed by an ordinary IBC sender are not emitted.
- Informational balance saturation emits an explicit event rather than blocking custody finalization after ICS-20 has already moved funds.
- IBC v2 is routed to a fail-closed module until it has bridge-authenticated identity and accounting equivalent to ICS-20 v1.
- The v1-to-v2 migration validates authoritative records, reconstructs packet identity, compares it with the live packet commitment, preserves ambiguous legacy local custody without speculative refunds, and stages all writes in one cache boundary.
- A forced final `BridgeState` marshal failure proves that earlier staged metadata writes roll back, and a subsequent retry succeeds.

Relevant regression tests are in:

- `x/crosschain/keeper/ibc_middleware_test.go`
- `x/crosschain/keeper/migration_test.go`
- `x/crosschain/keeper/keeper_test.go`
- `app/upgrades_test.go`

## Migration and Upgrade Status

The upgrade name `crosschain-ics20-v2` is registered with a crosschain migration and was exercised in a disposable governance halt-and-resume rehearsal. Tests verify handler registration, module-account creation, address-collision rejection, migration registration, and preservation of the existing crosschain store.

The supported legacy binary already mounts the crosschain KV store. The corrected loader therefore returns no `StoreUpgrades.Added` entry for this plan. Marking that existing store as Added changes its expected initial version and prevents IAVL from loading the retained history. A chain topology that predates the module would need a different plan name and an explicit store-addition migration.

The upgrade is not scheduled or deployed on the live chain. The rehearsal began from a constructed legacy pricing fixture, not an exported production-state snapshot. Legacy pending records without packet evidence remain in local custody; the migration deliberately does not guess which sender owns pooled module funds. See `MALLCOIN_PRICING_IBC_VERIFICATION_2026-11-29.md` for the successful halt, migration, pricing normalization, resumed-block evidence, and external Hermes/Gaia transfer proof.

## Verification Evidence

All commands below passed on 2026-11-29:

```text
/usr/local/go/bin/go test ./x/crosschain/keeper ./x/crosschain/ibc ./app -count=1
/usr/local/go/bin/go test ./... -count=1
/usr/local/go/bin/go test -race ./x/crosschain/keeper ./x/crosschain/ibc ./app -count=1
/usr/local/go/bin/go test ./x/crosschain/keeper ./x/crosschain/ibc ./app -count=3 -shuffle=on
/usr/local/go/bin/go vet ./x/crosschain/... ./app
/usr/local/go/bin/go build -o /tmp/marketplaced-crosschain-verify ./cmd/marketplaced
git diff --check -- app x/crosschain
```

Binary build metadata confirms Go 1.25.8, Cosmos SDK v0.53.4, CometBFT v0.38.21, and ibc-go v10.4.0.

Binary SHA-256:

```text
878ff0970b07ff976e98aaf9c59711e46c2a5cd39f58c134884dd5c470c25221  /tmp/marketplaced-crosschain-verify
```

No transaction was broadcast as part of the source-review and in-process test scope described above, no real funds were moved, no live binary was swapped, no live service was restarted, and Vault was not unsealed. A separate disposable two-chain proof did broadcast synthetic `stake` transfers through Hermes and Gaia; those transactions and their limits are documented in `MALLCOIN_PRICING_IBC_VERIFICATION_2026-11-29.md`.

## Deliberate Limits

- Only IBC v1 ICS-20 between Cosmos-compatible chains is implemented and locally proven.
- IBC v2 is disabled on the transfer route and fails closed.
- No external relayer was operated against public infrastructure.
- No non-Cosmos external-chain adapter exists.
- The production upgrade has not been rehearsed against an exact live-state export.
- Authoritative `BridgeTransfer` records are retained for auditability; completed-history pruning does not remove them. Long-term storage growth remains an operational concern, not a demonstrated custody exploit.
- Ambiguous legacy local custody remains pending until independently attributable packet or ownership evidence is available.

## Prerequisites for External-Chain Adapters

Each non-Cosmos chain needs a separately reviewed adapter before it can be described as supported. At minimum it must define:

1. Destination address codecs, checksum rules, memo formats, and rejection behavior.
2. Asset identity, decimal conversion, minimum transferable amounts, and fee handling.
3. External finality and proof verification, including reorg and stale-proof policy.
4. Mint/burn or escrow authority with narrowly scoped custody permissions.
5. Replay protection binding source transfer ID, destination transaction, amount, asset, and recipient.
6. Refund semantics for permanent failure, temporary failure, timeout, and destination success without a usable acknowledgement.
7. Rate limits, per-chain caps, monitoring, alerting, and incident pause controls.
8. Independent adapter security review and adversarial integration tests.

A safe rollout should proceed from local two-chain tests to a disposable public testnet with an operated relayer, then a monitored limited-value canary, and only afterward production enablement. The prepared Mallchain upgrade should be rehearsed against an exact state snapshot before scheduling.
