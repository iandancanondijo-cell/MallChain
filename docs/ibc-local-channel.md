# Local IBC channel + relayer runbook

Two throwaway local chains (`mallchain-ibca-1` and `mallchain-ibcb-1`) running the
same `build/marketplaced` binary, joined by an ICS-20 transfer channel driven by
Hermes. Built to prove IBC end-to-end without touching the live node
(`blockchain_working`, `mallchain-1`, pid 1628) — the live node was not restarted
and its config was not edited.

## Current proof state (2026-12-14)

| Item | Value |
| --- | --- |
| Chains | `mallchain-ibca-1` (A), `mallchain-ibcb-1` (B) |
| Homes | `/home/elle_bryson/mallchain-ibc-a`, `/home/elle_bryson/mallchain-ibc-b` |
| RPC / gRPC / REST | A: `:26667` / `:9190` / `:1327` — B: `:26677` / `:9290` / `:1337` |
| P2P / proxy | A: `:26666` / `:26668` — B: `:26676` / `:26678` |
| Relayer account | `mall1quwyc24e2jvntvclxw3767qfmy8gs69y9dseak`, 1e12 `stake` on each chain (genesis) |
| Client | `07-tendermint-0` on both chains, `SUCCESS` via `hermes query client state` |
| Connection | `connection-0` on both chains, `STATE_OPEN`, counterparty `connection-0`, version 1 |
| Channel | `channel-0` on both chains, `STATE_OPEN`, `ORDER_UNORDERED`, version `ics20-1`, port `transfer` |
| ICS-20 transfer | 100000 `stake` A → B, chain A height 54, tx `D8EF4D49117697A80E1F99980F71B94ECDC62B91FDEBB160EEF967459EE65E7B` |
| Denom on B | `ibc/C053D637CCA2A2BA030E2C5EE1B28A16F71CCB0E45E8BE52766DC1B241B77878` (`sha256("transfer/channel-0/stake")`) |

Balances after relaying:

- A: `stake` = `999999900000` (1e12 − 100000 escrowed)
- B: `stake` = `1000000000000`, `ibc/C053D637…` = `100000`

## Bootstrap the chains

`scripts/bootstrap-ibc-test-chain.js` clones the live node's genesis and rebinds the
validator to a fresh ed25519 consensus key so the test chains have independent
validator identities. It also patches RPC/P2P/gRPC ports and funds the relayer.

```bash
node scripts/bootstrap-ibc-test-chain.js \
  --chain-id mallchain-ibca-1 --home /home/elle_bryson/mallchain-ibc-a \
  --rpc 26667 --p2p 26666 --proxy 26668 --api 1327 --grpc 9190 --pprof 6160 \
  --mnemonic-file .ibc-relayer.mnemonic

node scripts/bootstrap-ibc-test-chain.js \
  --chain-id mallchain-ibcb-1 --home /home/elle_bryson/mallchain-ibc-b \
  --rpc 26677 --p2p 26676 --proxy 26678 --api 1337 --grpc 9290 --pprof 6170 \
  --mnemonic-file .ibc-relayer.mnemonic
```

If `.ibc-relayer.mnemonic` is absent the script generates a fresh 24-word mnemonic
(prefix `mall`) and writes it with mode 0600. It is gitignored and must never be
committed (test-only key).

Genesis gotchas baked into the script:

1. The SDK `AppGenesis` parser reads validators from `genesis.consensus.validators`
   (not the legacy top-level `validators`). Both are written; otherwise InitChain
   fails handshake with `genesisValidators[0] != req.Validators[0]`.
2. The top-level/model power comes from `app_state.staking.last_validator_powers[0]`.
3. `x/slashing` needs `signing_infos` and `missed_blocks` for the new
   `mallvalcons…` address or block 2 fails with `no validator signing info found`.
4. `data/priv_validator_state.json` is seeded because the start path panics when
   it is missing.

Start each node (both run under `setsid nohup`, fenced off the live node):

```bash
setsid nohup ./build/marketplaced start --home /home/elle_bryson/mallchain-ibc-a \
  --minimum-gas-prices 0stake > /home/elle_bryson/mallchain-ibc-a/node.log 2>&1 < /dev/null &
setsid nohup ./build/marketplaced start --home /home/elle_bryson/mallchain-ibc-b \
  --minimum-gas-prices 0stake > /home/elle_bryson/mallchain-ibc-b/node.log 2>&1 < /dev/null &
```

Both chains are single-validator with `minimum-gas-prices = 0stake` and
`staking.unbonding_time = 1814400s` (21 days).

## Hermes setup

Hermes v1.13.2+bab3b80 is installed at `/home/elle_bryson/.local/bin/hermes`
config at `/home/elle_bryson/.hermes/config.toml`.

```bash
hermes keys add --chain mallchain-ibca-1 --mnemonic-file .ibc-relayer.mnemonic --overwrite
hermes keys add --chain mallchain-ibcb-1 --mnemonic-file .ibc-relayer.mnemonic --overwrite
hermes health-check
```

Config notes: each chain uses `grpc_addr` plus a CometBFT push event source
(`ws://127.0.0.1:<rpc>/websocket`), `gas_price = { price = 0, denom = 'stake' }`,
and `clock_drift = '5s'`. `clock_skew` and `epoch_duration` are not valid keys in
this Hermes version.

## Open a channel (already done; reference for re-creation)

```bash
hermes create client --host-chain mallchain-ibca-1 --reference-chain mallchain-ibcb-1
hermes create connection --a-chain mallchain-ibca-1 --b-chain mallchain-ibcb-1
hermes create channel --a-chain mallchain-ibca-1 --a-connection connection-0 \
  --a-port transfer --b-port transfer --channel-version ics20-1
```

In practice the client, connection and channel were created in sequence and each
verified with REST:

```bash
curl -s http://127.0.0.1:1327/ibc/core/channel/v1/channels/channel-0/ports/transfer
curl -s http://127.0.0.1:1337/ibc/core/channel/v1/channels/channel-0/ports/transfer
curl -s http://127.0.0.1:1327/ibc/core/connection/v1/connections/connection-0
```

## Prove an ICS-20 transfer

```bash
hermes tx ft-transfer \
  --src-chain mallchain-ibca-1 --dst-chain mallchain-ibcb-1 \
  --src-port transfer --src-channel channel-0 \
  --denom stake --amount 100000 --timeout-seconds 120 \
  --memo "local ibc channel smoke test"

hermes clear packets --chain mallchain-ibca-1 --port transfer --channel channel-0
curl -s http://127.0.0.1:1327/cosmos/bank/v1beta1/balances/mall1quwyc24e2jvntvclxw3767qfmy8gs69y9dseak
curl -s http://127.0.0.1:1337/cosmos/bank/v1beta1/balances/mall1quwyc24e2jvntvclxw3767qfmy8gs69y9dseak
```

The receiving chain mints an IBC voucher denom derived as
`sha256("transfer/channel-0/<denom>")`, and the sending chain holds the same amount
escrowed in the `transfer` module account. The 100000 voucher minted on B proves
the packet was received, acknowledged, and relayed back to A.

Known local quirk: the chains' REST gateway cannot resolve some IBC type URLs
(`/ibc/core/client/v1/client_states/...` returns
`no registered implementations of type exported.ClientState`, and tx search on
`MsgTransfer` returns `unable to resolve type URL`). Hermes itself is unaffected
because it talks gRPC. Use `hermes query client state --chain ... --client ...`
instead of the REST client-state endpoint.

## Live-node gRPC enablement (later, only with an approved maintenance window)

IBC operations on the live node are not enabled today. The live node keeps
`[grpc] enable = false` in `blockchain_working/config/app.toml`. When a window is
approved:

1. Stop/restart only the live node with explicit confirmation (no restart was done
   in this work).
2. Set `[grpc] enable = true` and `address = "127.0.0.1:9090"` in
   `blockchain_working/config/app.toml` (a distinct port from the test chains).
3. Restart and verify `http://127.0.0.1:9090` answers (gRPC), then add the live
   chain as a Hermes chain entry with its own `rpc_addr`/`grpc_addr`.
4. Only then open a client/connection/channel to a real counterparty chain, as a
   separate approved change.

Do not modify the live node config or restart it as part of local IBC testing.

## Stop the test chains

```bash
ps -eo pid,args | grep '[m]arketplaced start'
# identify the /home/elle_bryson/mallchain-ibc-a and -b pids, then kill them by pid
```
