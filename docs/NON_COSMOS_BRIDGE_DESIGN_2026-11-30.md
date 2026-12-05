# Non-Cosmos bridge path — design

Date: 2026-11-30
Status: design only. No adapter, contract, relayer, or chain change is implemented by this document, and nothing in it was exercised against a live chain.
Scope: how Mallchain can communicate with non-Cosmos chains (Ethereum and EVM L2s, Solana, Bitcoin) without weakening the custody invariants the Cosmos IBC path already proves locally.

This document is grounded in the code as it stands today. Where it proposes new surface, it says so explicitly and names the file that would change. It does not restate the existing Cosmos verification as new evidence; that evidence remains in `docs/CROSSCHAIN_SECURITY_VERIFICATION_2026-11-29.md`.

---

## 1. What exists today

| Component | Evidence | What it actually guarantees |
| --- | --- | --- |
| `x/crosschain` outbound custody | `x/crosschain/keeper/transfer.go:19` `InitiateBridgeTransfer` | Moves the user's coin into the module account, records a `BridgeTransfer` as `PENDING`, then sends one ICS-20 transfer from the module account with memo `crosschain:<id>`. |
| Route binding | `x/crosschain/types/tx.pb.go` `ChainRoute` | A destination chain name maps to one IBC port/channel/connection/client pair. `SetChainRoute` is governance-only (`keeper/msg_server.go` checks `authority`). |
| Completion authority | `x/crosschain/ibc/module.go:101` `OnAcknowledgementPacket` → `keeper/ibc.go:264` `HandleOutboundIBCAck` | A transfer becomes `COMPLETED` only on a successful ICS-20 acknowledgement that binds to the exact committed packet (source/dest port and channel, sequence, sender, receiver, amount, denom, memo, timeout). |
| Refund authority | `keeper/ibc.go:281` `HandleOutboundIBCTimeout`, `finalizeRefundedTransfer` | On an error acknowledgement or a timeout, ICS-20 first returns the exact funds to the module account, then the module returns them to the original sender. Status becomes `FAILED` or `TIMEOUT`. |
| Manual completion | `keeper/transfer.go:108` | `CompleteBridgeTransfer` is permanently disabled with `ErrManualCompletionDisabled`. A local packet commitment is never treated as delivery. |
| ICS-20 v2 | `x/crosschain/ibc/module.go:41` `NewDisabledIBCV2Module` | IBC v2 is disabled and fails closed. |
| Bounds | `types` Params, `types/genesis.go` | `SupportedChains` (≤256), `MinTransferAmount`, `MaxTransferAmount` (0 = no upper bound), `TransferTimeoutBlocks` (≤1,000,000), and `MaxPendingTransfers = 10_000`. |
| Inbound memo | `keeper/ibc.go:113` `HandleInboundIBCTransfer` | The bridge memo prefix is reserved, but an inbound memo is **not** treated as proof of origin — a remote sender chooses it. ICS-20 alone mints/burns received tokens. |
| Token interface | `x/wasmbridge` | MGP20 (ERC-20-shaped) semantics over the mlcoin ledger. Useful for a destination-side token contract to mirror, but it is not an external-chain bridge. |

The important consequence: Mallchain's bridge is today a **custody escrow with exactly two exits** — a cryptographically bound ICS-20 acknowledgement (complete) or an ICS-20 timeout/error acknowledgement (refund). Every non-Cosmos design below must keep that property or add an equally strong third exit; it must never add a weaker one.

---

## 2. The constraint that shapes every option

ICS-20 acknowledgements are produced by the *receiving IBC chain*, synchronously with receipt. They say "this chain's ICS-20 module accepted and minted the voucher". They do **not** say "the final non-Cosmos chain delivered the asset".

Therefore a non-Cosmos transfer has a boundary that must be named honestly:

1. If Mallchain completes on an ICS-20 ack, it is asserting delivery to *the IBC chain that acknowledged*. Any onward leg to Ethereum is that chain's promise, not Mallchain's.
2. If Mallchain wants to assert delivery to a non-IBC chain, completion must come from a **destination receipt** that Mallchain can verify or that a defined quorum attests to. That is a new, separately audited mechanism — not a re-enable of `CompleteBridgeTransfer`.

Naming the boundary is part of the design, not documentation polish. A UI that says "delivered to Ethereum" on the strength of a hub receipt is wrong even when the hub is honest.

---

## 3. Options

### Option A — ICS-20 to an IBC-connected EVM chain, then that chain's bridge

Mallchain sends one ordinary ICS-20 transfer to an IBC-connected chain that already has a reviewed bridge to the target (for example an EVM appchain that supports ICS-20 ingress plus EVM egress). The recipient and memo instruct that chain to forward.

- What changes on Mallchain: a new `ChainRoute` row. Zero keeper code, zero new custody exit.
- Trust model: Mallchain escrow → ICS-20 acknowledgement (proven locally) → hub custody → hub's bridge. Two custodial hops; the second is entirely outside Mallchain's code.
- Honest claim: "received by <hub>"; end-to-end delivery is the hub's responsibility and must be reported as such.
- Effort: low for Mallchain, but requires a partner chain, a relayed channel, and an operated relayer; still not "Mallchain supports Ethereum".
- Reuses: `sendOutboundIBCTransfer`, `authenticateBridgePacket`, refund path — unchanged.

**Verdict: the cheapest first step, useful for a pilot, but it does not satisfy "enable communication with non-Cosmos blockchains" on its own.** It is a prerequisite for Option B, not a substitute.

### Option B — adapter module with verifiable destination receipts (recommended)

Add a second custody mechanism inside `x/crosschain`, selected per route by an `Adapter` field. For non-Cosmos routes the flow is:

1. `MsgInitiateBridgeTransfer` escrows the coin in the module account exactly as today, but records the transfer as `PENDING_NONCOSMOS` with an expiry block/time instead of emitting an ICS-20 packet.
2. An off-chain relayer observes the event, submits the destination transaction, and waits for the chain's finality rule.
3. The relayer (or a light-client module) submits `MsgConfirmBridgeTransfer` carrying the destination chain id, transaction hash, log index, amount, recipient, and either a light-client proof or signatures from a configured attestor set.
4. The keeper verifies that message against the original transfer (chain id, asset, amount, recipient, expiry, single-use destination locator) and only then marks `COMPLETED` and releases/burns the escrowed balance.
5. If no valid confirmation arrives before expiry, a separate `MsgExpireBridgeTransfer` (governance or automatic end-blocker) returns the escrow to the sender. A confirmation that arrives after expiry is rejected.

- Trust model: whatever verifies the receipt. Two sub-variants:
  - **B1, light client**: Mallchain verifies the destination chain's consensus directly (e.g. a Tendermint-style light client for a Cosmos-EVM hub, or an Ethereum beacon+execution light client). Highest assurance, highest engineering cost, and each chain needs its own client lifecycle and fork handling.
  - **B2, threshold attestation**: a configured set of attesting parties signs `(transferId, destChainId, destTxHash, amount, recipient)`. Simpler, but the attestor set is a new trust root and must be governed, rotated, monitored, and slashed or paused on equivocation.
- Honest claim: "delivered to <chain>", because completion now carries a destination receipt.
- Effort: high. New proto messages, new state, new params, new tests, an audited destination contract, an operated relayer.

### Option C — delegate to a general message network (Axelar GMP, Wormhole, LayerZero)

Conceptually the same as B2 with the trust root supplied by a third party. Mallchain either joins their Cosmos-side module (where one exists) or implements a thin client to their gateway.

- Trust model: that network's validator/oracle set, plus Mallchain's integration code.
- Effort: medium on our side, but the security review now covers a third-party protocol and its failure history, and asset representation is the network's wrapped token, not MLCNS.
- Honest claim: "delivered by <network>".

**Verdict: viable after B exists**, because the receipt/confirmation pipeline and expiry/refund machinery are the same. It is not a shortcut around defining what completion means.

### Recommendation

Ship A as a pilot that the UI labels as "received by <hub>". Build B as the real adapter, starting with B2 behind a narrowly scoped attestor set and per-chain caps, while a B1 light client is developed for the first EVM target. Treat C as a later integration on top of B's confirmation pipeline. Do not claim support for any non-Cosmos chain until its adapter passes the prerequisites listed in `CROSSCHAIN_SECURITY_VERIFICATION_2026-11-29.md` §"Prerequisites for External-Chain Adapters".

---

## 4. Proposed state and messages (Option B)

### 4.1 Route extension

```proto
enum BridgeAdapter {
  BRIDGE_ADAPTER_UNSPECIFIED = 0;
  BRIDGE_ADAPTER_IBC = 1;          // today's path, succeeds/fails on ICS-20 ack
  BRIDGE_ADAPTER_RECEIPT = 2;      // non-Cosmos, completes on a verified/attested receipt
}

message ChainRoute {
  // existing IBC fields stay; empty for receipt routes
  BridgeAdapter adapter = N;
  string destination_chain_id = N + 1;   // CAIP-2 or EIP-155 id, must match the receipt
  uint64 confirmations_required = N + 2;
  uint64 expiry_block = N + 3;           // relative horizon stored per transfer
  string destination_contract = N + 4;   // the audited contract that mints wrapped MLCNS
}
```

`SetChainRoute` remains governance-only. Adding a receipt route is a governance action with the destination contract address signed into state, so a compromised relayer cannot redirect the asset.

### 4.2 New messages

```proto
message MsgConfirmBridgeTransfer {
  string authority = 1;          // relayer account or attestor signer
  uint64 transfer_id = 2;
  string destination_chain_id = 3;
  string destination_tx_hash = 4;   // 0x-prefixed, lowercase
  uint64 destination_log_index = 5; // disambiguates multiple mints in one tx
  string recipient = 6;             // must equal the initiate-time recipient, checksummed
  string amount = 7;                // atomic units, must equal the escrowed amount
  bytes proof = 8;                  // B1: light-client proof; B2: signature bundle
}

message MsgExpireBridgeTransfer {
  string authority = 1;
  uint64 transfer_id = 2;
}
```

Rules enforced in the keeper, mirroring `authenticateBridgePacket`'s strictness:

- transfer exists, is `PENDING_NONCOSMOS`, and the route's adapter is `RECEIPT`;
- `destination_chain_id` equals the route's chain id;
- `(destination_tx_hash, destination_log_index)` has never been consumed by another transfer (a store keyed by the locator, unique);
- amount and recipient equal the initiate-time record byte-for-byte (atomic units, no float);
- proof verifies against the route's verifier (B1) or the current attestor set with the configured threshold (B2);
- the transfer has not expired, and expiry is checked against the confirmation's block time, not the relayer's claim.

### 4.3 State machine

| From | Event | To | Custody effect |
| --- | --- | --- | --- |
| — | `InitiateBridgeTransfer` (receipt route) | `PENDING_NONCOSMOS` | user → module, against a recorded expiry |
| `PENDING_NONCOSMOS` | valid `MsgConfirmBridgeTransfer` | `COMPLETED` | module escrow becomes bridge-owned: burn (or move to the liquidity pool that backs the wrapped supply) |
| `PENDING_NONCOSMOS` | `MsgExpireBridgeTransfer` after expiry | `EXPIRED` | module → original sender, full amount |
| `PENDING_NONCOSMOS` | confirmation after expiry | rejected | unchanged |
| `PENDING_NONCOSMOS` | confirmation for a consumed locator | rejected | unchanged |
| `COMPLETED` / `EXPIRED` / `FAILED` / `TIMEOUT` | any further message | rejected | unchanged |

Invariant to enforce and to assert in tests and in the end-blocker: **module balance of each escrowed denom ≥ sum of `PENDING` + `PENDING_NONCOSMOS` amounts.** A mismatch halts the module (a `Halted` param) rather than continuing to issue claims.

### 4.4 Return leg (non-Cosmos → Mallchain)

The destination contract burns wrapped MLCNS and emits an event binding `(destTxHash, logIndex, mallchain recipient, amount)`. A relayer submits `MsgReceiveBridgeTransfer` on Mallchain with a proof of that event. This message mints or releases native MLCNS **only** after the same verification path; it must not go through ICS-20 (the packet never existed), and it must not reuse `HandleInboundIBCTransfer`'s memo check as authority. Replay protection is the same locator store as forward confirmations, keyed in the other direction.

---

## 5. Destination-side contract responsibilities

The audited contract on the non-Cosmos chain owns the wrapped asset, and therefore owns most of the risk:

1. Mint exactly `amount` to exactly `recipient` when the bridge operator submits a Mallchain-initiated transfer; reject unknown or already-consumed transfer ids.
2. Emit canonical events with the transfer id, amount, recipient, and Mallchain chain identity for the return leg.
3. Burn on return, and never mint against an id that was burned.
4. Expose an admin pause that the bridge owner can trigger without a contract upgrade, and that Mallchain monitoring can observe.
5. Hold no owner key that can mint arbitrary supply; a threshold or timelocked authority is required.

If the contract mints against a push from a single relayer EOA, the design collapses to "trust that EOA" and must be reported as such.

---

## 6. Amount, address, and memo rules

- Amounts travel as atomic integer units in both directions. MLCNS is described to users in whole tokens; the adapter must document its decimals (the MGP20 messages already use `uint64` raw amounts — `x/wasmbridge/types/msgs.go`) and never convert through a float.
- Destination addresses are chain-native: EIP-55 checksummed for EVM, base58 for Solana, bech32/script for Bitcoin. The initiate message validates the recipient against the route's address codec and stores the exact string it validated.
- Memos are not authority on any leg. The existing `crosschain:` memo stays a transfer-id hint; a receipt is the only statement that the asset arrived.
- Minimum and maximum amounts continue to bind at initiate (`validateTransferAmount`), and the adapter adds a per-chain daily cap.

---

## 7. Failure and refund matrix

| Failure | Detection | Outcome |
| --- | --- | --- |
| Destination tx reverts | relayer sees receipt status 0 | relayer does not submit confirmation; transfer expires and refunds |
| Destination chain reorg | B1 light client refuses proof below finality; B2 attestors must wait the route's `confirmations_required` | no completion until finality; a confirmation that was accepted and later reorged is an attestor-equivocation incident, which pauses the route |
| Relayer down | no confirmation before expiry | automatic expiry refund |
| Attestor equivocation | two valid-looking confirmations for different locators, or a confirmation that contradicts the destination chain | route halts via governance; incident review; escrow still refundable for unconfirmed transfers |
| Duplicate confirmation | locator store hit | rejected |
| Confirmation after expiry | block-time check | rejected; refund stands |
| Module balance below pending sum | invariant check in end-blocker | module halts; no new initiates |
| Governance revocation mid-flight | route removed/disabled | pending transfers still expire-and-refund; no new ones |

Every terminal transition must be idempotent and must never fail after the token movement has happened — the same rule `finalizeTransfer` already follows for the ack path.

---

## 8. Security controls to add with the adapter

- Per-route enable flag, per-chain daily cap, and the existing `MaxPendingTransfers` (10,000) as a global brake; all governance-set.
- A module `Halted` param and an end-blocker invariant check, so a custody mismatch stops issuance before it compounds.
- Destination contract pause visibility in Mallchain monitoring; a paused contract fails confirmation, and transfers then expire rather than hang.
- Attestor set definition, threshold, rotation, and slashing are governance parameters with an audited change path — not a config file on the relayer.
- Tamper-evident audit events for initiate, confirm, expire, receive, halt, and parameter changes, consistent with `services/auditChainService.js` usage elsewhere.
- No auto-completion on local evidence of any kind; `CompleteBridgeTransfer` stays disabled.

---

## 9. Observability and user-facing honesty

The withdrawal/bridge UI must distinguish four states it currently cannot: `received by <hub>` (Option A), `delivered to <chain> and awaiting finality`, `delivered` (confirmation accepted), and `expired — refunded`. The backend needs a status route that reads the chain's transfer record plus the destination locator, and the frontend must render the distinction rather than collapsing it into "sent". This mirrors the existing rule that a local packet commitment is not a delivery.

Metrics to expose: pending count and age per route, expiry rate, confirmation latency, invariant status, attestor/proof failure count, destination contract pause state, and per-route cap utilization.

---

## 10. Phased delivery

| Phase | Work | Gate to exit |
| --- | --- | --- |
| 0 | This design reviewed; adapter prerequisites accepted | written sign-off |
| 1 | Option A pilot on a devnet hub chain, UI labels "received by hub" | relayer operated; labels verified |
| 2 | Proto additions, `RECEIPT` route, `MsgConfirmBridgeTransfer`, `MsgExpireBridgeTransfer`, locator store, invariant end-blocker, unit and fake-verifier tests | module tests at zero failures; invariant test proves halt on mismatch |
| 3 | Destination contract (audited) + return leg message; adversarial tests including replay, wrong chain id, wrong amount/recipient, post-expiry confirmation | independent contract review; adversarial suite green |
| 4 | Disposable public testnet with an operated relayer and capped values | monitored canary within caps; incident drill executed |
| 5 | Production enablement via governance params after an exact-state upgrade rehearsal | runbook step 7 evidence, per `MALLCOIN_CROSSCHAIN_ICS20_UPGRADE_RUNBOOK_2026-11-29.md` |

Phases 2–5 each require explicit authorization before any binary swap, governance proposal, or live-value movement. Nothing in this document authorizes a broadcast, a Vault unseal, or a production change.

---

## 11. Explicit limits of this design

- No non-Cosmos adapter exists in the repository today; `CROSSCHAIN_SECURITY_VERIFICATION_2026-11-29.md` already records this, and this design does not change that.
- No destination contract, attestor set, relayer, or light client has been implemented or reviewed.
- Option A does not, by itself, deliver assets to Ethereum; it delivers them to an IBC chain, and the UI must say so.
- The trust root of B2 is a human-configured attestor set; that is a real, named trust assumption, not a property derived from cryptography.
- The first EVM target still needs its own address, decimal, finality, and gas rules written down before it can be called supported.
- Unit-tested does not mean audited, and audited does not mean production-proven. Support for a non-Cosmos chain should only be claimed after Phase 4.
