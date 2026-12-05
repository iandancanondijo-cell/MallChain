# Writing Mallchain contracts

Contracts on this chain are plain WebAssembly modules run by wazero inside the
validator. They are **not CosmWasm**: the entry points, the host interface and
the memory convention are Mallchain's own, and the only thing that defines them
is the code in `x/wasm/keeper`. This directory is the Rust side of that
contract — the SDK a contract links against, and one real contract built with
it.

```
wasm/
  sdk/                 mallchain-sdk: heap, region codec, host imports, JSON
  contracts/mgp20/     mgp20-jar: a tip jar / split payer on the MLCNS bridge
  build.sh             compile and stage the contract for the Go suite
  .cargo/config.toml   keeps per-call memory small (see "Limits" below)
```

## Toolchain

Rust with the `wasm32-unknown-unknown` target. Nothing else — the SDK has zero
dependencies, and the contract depends only on the SDK.

```sh
PATH=$HOME/.cargo/bin:$PATH cargo test                                    # host-side unit tests
PATH=$HOME/.cargo/bin:$PATH ./build.sh                                    # build + stage for go test
PATH=$HOME/.cargo/bin:$PATH cargo build --release --target wasm32-unknown-unknown -p mgp20-jar
```

`build.sh` copies the module to
`x/wasm/keeper/testdata/rust_mgp20_jar.wasm`, which is what `go test` embeds, so
the Go suite needs no Rust toolchain. Re-run it after any change in `sdk/` or
`contracts/`; a stale testdata binary means the chain is testing code nobody can
build.

## The interface

The chain calls three exports, each `(msg_ptr: i32, msg_len: i32) -> i32`:
`_instantiate`, `_execute`, `_query`. The message arrives as raw bytes at that
pointer — *not* length-prefixed. The return value is a pointer to a **region**:
4 little-endian length bytes, then that many bytes of UTF-8 JSON. `0` means "no
result". The host writes into the module through its `allocate(size) -> ptr`
export, so a contract must export `memory` and `allocate` too.

Host functions live in the module `env`. The table in `x/wasm/keeper/host.go`
(`hostABI()`) is the definition; `x/wasm/keeper/doc.go` lists the same thirteen
names for readers. A status return is `0` = done, `1` = refused.

`mallchain-sdk` wraps all of this, so a contract never touches a pointer:

```rust
#![cfg_attr(target_arch = "wasm32", no_std)]

use mallchain_sdk::{contract, host, json::Json, Failure, Outcome};

fn execute(msg: &Json) -> Outcome {
    let (op, body) = match msg.operation() {
        Some(pair) => pair,
        None => return Err(Failure::new("no operation in message")),
    };
    match op {
        _ => Err(Failure::new("unknown operation")),
    }
}

contract! { instantiate: instantiate, execute: execute, query: query, }
```

`contract!` emits `allocate`, `_instantiate`, `_execute` and `_query`, and turns
a returned `Err(Failure)` into `{"ok":false,"error":"…"}` for you.

Two rules worth internalising before writing anything else.

**There are two kinds of no.** `Err(Failure)` means the *message* was wrong — the
SDK renders the refusal and no host call was made. `{"ok": false}` means the
message was fine and the *chain* said no (an allowance was too small, a write was
refused). A front-end has to show both, and only the second one is worth
retrying with more approval.

**There is no revert.** A contract that pays three recipients and fails on the
third has paid two. Validate first, authorise second, move value third, write
state last — that order, in every handler. `mgp20-jar`'s `split` plans the whole
schedule in `plan()` before the first leg can fail for that reason.

## Limits

Enforced by the runtime, not by convention. `x/wasm/keeper/rust_jar_test.go` and
`wasm_vm_test.go` each fail if one of these stops being true.

| Limit | Value | Enforced by |
| --- | --- | --- |
| Code size | 256 KiB | `StoreCode` (`MaxWasmCodeSize`) |
| Linear memory | 512 pages (32 MiB) | wazero `WithMemoryLimitPages` |
| Wall clock | 500 ms | `WasmExecutionTimeout` |
| Gas | per function call, plus flat checkpoints | `gasMeter` in `wasm_vm.go` |

Memory deserves a note, because it shapes the SDK's design. **A fresh module
instance is created for every entry-point call.** Nothing survives in the heap
between calls — only what `storage_set` wrote — and each call starts with an
empty 64 KiB heap. So the initial memory footprint is a per-call cost, which is
why `.cargo/config.toml` shrinks the stack to 32 KiB: without it a module starts
at 18 pages instead of 2 for the same contract.

Memory growth is also invisible to gas (`memory.grow` is an instruction, not a
call), so the page cap is the only thing bounding it.

## What is proven where

Three copies of the host ABI exist: the table `x/wasm/keeper` registers, the
`extern` block in `sdk/src/lib.rs`, and the in-app inspector's list in
`mallchain-os-v14/src/services/wasmInspect.ts`. `TestEveryABIDeclarationAgrees`
parses all three against what wazero actually registered, so a signature that
drifts anywhere in the stack fails the Go suite instead of failing someone's
upload.

- `cargo test` in this directory: message parsing, the JSON reader and reply
  builder, the heap and region arithmetic, validation order, split arithmetic.
  These run natively against a host shim that reports "nothing there, everything
  refused".
- `go test ./x/wasm/keeper/`: everything that only the chain can answer — that an
  import reaches `x/wasmbridge` with the right parties, that state really lands
  in the keeper's store, that a query cannot write, that a runaway contract is
  aborted, that the memory cap holds. `rust_jar_test.go` runs the compiled
  module from this directory against the real host.

## Status

The VM, the host ABI and the token bridge work and are covered by the suites
above. What is **not** available yet is the user-facing half: the browser client
in `mallchain-os-v14/src/services/wasmTx.ts` is deliberately fail-closed
(`WASM_CLIENT_INCOMPATIBLE`) because it encoded standard `cosmwasm.wasm.v1`
messages while this chain defines `marketplace.wasm.types.v1`. Until that client
is implemented and verified against a running node, no one can store,
instantiate or execute a contract from the app — the contract layer is real and
exercised in tests, and it is not yet reachable by a user.
