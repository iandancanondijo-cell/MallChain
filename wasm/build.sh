#!/usr/bin/env bash
# Build the Rust contracts and stage them where the Go suite can embed them.
#
# x/wasm/keeper carries the compiled modules as testdata, so `go test` needs no
# Rust toolchain. This script is what keeps those binaries from rotting: it
# rebuilds them from wasm/, checks them against the limits the chain enforces,
# and copies them into place — so a problem surfaces here rather than as a
# confusing embed failure inside an unrelated test run.
#
#   ./wasm/build.sh
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/.." && pwd)"
testdata="$repo/x/wasm/keeper/testdata"

# StoreCode refuses anything larger (MaxWasmCodeSize in x/wasm/keeper), so a
# module over this cannot be uploaded at all, let alone tested.
MAX_CODE_BYTES=$((256 * 1024))

export PATH="$HOME/.cargo/bin:$PATH"
if ! command -v cargo >/dev/null 2>&1; then
  echo "cargo not found on PATH (looked in \$HOME/.cargo/bin). Install Rust, or set CARGO_HOME." >&2
  exit 1
fi

# --print target-list reports built-in targets whether or not their core library
# is installed, so check the sysroot for the actual standard library.
if [[ ! -d "$(rustc --print sysroot)/lib/rustlib/wasm32-unknown-unknown" ]]; then
  echo "no core library for wasm32-unknown-unknown; run: rustup target add wasm32-unknown-unknown" >&2
  exit 1
fi

if [[ $# -gt 0 ]]; then
  echo "unexpected argument: $* (this workspace builds one package: mgp20-jar)" >&2
  exit 1
fi

cd "$here"
cargo build --release --target wasm32-unknown-unknown -p mgp20-jar

# cargo names a cdylib after the package with dashes turned into underscores.
artifact="$here/target/wasm32-unknown-unknown/release/mgp20_jar.wasm"
if [[ ! -f "$artifact" ]]; then
  echo "expected artifact missing: $artifact" >&2
  exit 1
fi

size="$(wc -c <"$artifact" | tr -d ' ')"
if ((size > MAX_CODE_BYTES)); then
  echo "mgp20-jar is $size bytes; the chain refuses code over $MAX_CODE_BYTES (MaxWasmCodeSize)" >&2
  exit 1
fi

mkdir -p "$testdata"
cp "$artifact" "$testdata/rust_mgp20_jar.wasm"
echo "staged $testdata/rust_mgp20_jar.wasm ($size bytes)"
