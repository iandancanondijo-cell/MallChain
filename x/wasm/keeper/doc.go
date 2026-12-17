// Package keeper runs Mallchain smart contracts.
//
// Contracts are plain WebAssembly modules executed by wazero in the chain's own
// process. This is NOT CosmWasm: the entry points, the host interface and the
// memory convention are Mallchain's own, defined by the code in this package and
// nowhere else.
//
// Calling convention (see wasm_vm.go for the implementation)
//
//	A contract must export:
//	  (memory "memory")
//	  (func (export "allocate") (param i32) (result i32))          // size -> ptr
//	  (func (export "_instantiate") (param i32 i32) (result i32))  // msg_ptr,msg_len -> region_ptr
//	  (func (export "_execute")     (param i32 i32) (result i32))
//	  (func (export "_query")       (param i32 i32) (result i32))
//
//	a region is 4 little-endian length bytes followed by that many bytes of
//	UTF-8 JSON. Returning 0 means "no result". Input msg is passed as a raw
//	(ptr,len) pair, NOT length-prefixed — the two conventions are different and
//	confusing them reads four bytes of a length prefix as data.
//
// Host functions (module "env")
//
// The single source of truth is the hostABI() table in host.go: a name is
// importable exactly when it is in that table, with the signature it declares.
// Today that is thirteen functions in two families.
//
//	Legacy short names, still registered because existing contracts and the
//	echo/minimal fixtures import them:
//	  db_read(key_ptr, key_len) -> region_ptr
//	  db_write(key_ptr, key_len, val_ptr, val_len) -> void
//	  get_balance(addr_ptr, addr_len) -> i64
//	  transfer(to_ptr, to_len, amount) -> status
//
//	Names new contracts should target:
//	  storage_get(key_ptr, key_len) -> region_ptr
//	  storage_set(key_ptr, key_len, val_ptr, val_len) -> status
//	  mgp20_balance(address_ptr, address_len) -> i64
//	  mgp20_transfer(to_ptr, to_len, amount) -> status
//	  mgp20_approve(spender_ptr, spender_len, amount) -> status
//	  mgp20_transfer_from(owner_ptr, owner_len, to_ptr, to_len, amount) -> status
//	  mgp20_allowance(owner_ptr, owner_len) -> i64
//	  get_sender() -> region_ptr
//	  get_contract_address() -> region_ptr
//
// where status is 0 = done, 1 = refused. db_write and storage_set write the same
// state; only storage_set can report a refusal, which is why a contract that
// needs to know whether its write landed should use storage_set.
//
// MGP-20 (the chain's MLCNS token standard) is reached through x/wasmbridge, and
// the contract — never the transaction sender — is the party moving value:
// mgp20_transfer pays out of the contract's own balance, mgp20_approve can only
// authorise spending of the contract's own balance, and mgp20_transfer_from
// always runs with the contract as the spender, so it only works against an
// allowance the owner granted to that contract. Balances and allowances are
// resolved by x/mlcoin; this package never touches them directly.
//
// # Read-only semantics
//
// A query execution builds its host environment with ReadOnly set, and
// buildHostModule then refuses every table entry marked Mutates before it can
// reach a keeper. The WASM ABI cannot tell _query from _execute, so this is the
// only thing that makes query execution side-effect-free. host_abi_test.go pins
// which names are mutating; a new state-changing import that is not marked is a
// bug the test catches.
//
// # Costs and limits
//
// Gas is charged per function call (both calls inside the contract and calls
// into "env") plus flat checkpoints for instantiate/execute/query, against
// GasConfig, and WasmExecutionTimeout is a wall-clock backstop for code that
// burns time without making calls. Contract bytecode is capped at
// MaxWasmCodeSize.
//
// See host.go for the table, wasm_vm.go for the engine, keeper.go for
// StoreCode / InstantiateContract / ExecuteContract / QueryContract, and
// x/wasmbridge/keeper for the token side of the bridge.
package keeper
