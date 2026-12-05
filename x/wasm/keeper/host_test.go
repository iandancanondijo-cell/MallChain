package keeper_test

import (
	_ "embed"
	"encoding/binary"
	"errors"
	"testing"

	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/require"

	wasmkeeper "marketplace/x/wasm/keeper"
	wasmbridgetypes "marketplace/x/wasmbridge/types"
)

// mgp20Wasm imports only the documented host names — mgp20_balance,
// mgp20_transfer, mgp20_approve, mgp20_transfer_from, mgp20_allowance,
// storage_get, storage_set, get_sender, get_contract_address. Before those were
// registered a module like this could not instantiate at all, which is the
// difference between an advertised MGP-20 and a working one.
// See testdata/mgp20.wat.
//
//go:embed testdata/mgp20.wasm
var mgp20Wasm []byte

// legacyWasm imports the short names the first contracts used (db_read,
// db_write, get_balance, transfer) so the documented renames are proven not to
// have broken anything already built. See testdata/legacy.wat.
//
//go:embed testdata/legacy.wasm
var legacyWasm []byte

const (
	hostTestSender = "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685"
	// The two addresses baked into the fixtures' data segments.
	hostTestPeer   = "mall1kygh2sp4yp0chd42sg3rpm5qwer02cu0ulgxaw"
	hostTestPayout = "mall13gfn23xkd9jslxdzssz8z8sdeatcg0gzrks8sh"
)

// deploy stores code and instantiates it as hostTestSender, returning the
// contract address alongside the bridge mock it will call through.
func deploy(t *testing.T, k wasmkeeper.Keeper, ctx sdk.Context, code []byte, label string) string {
	t.Helper()

	codeID, err := k.StoreCode(ctx, code)
	require.NoError(t, err)

	addr, err := k.InstantiateContract(ctx, hostTestSender, codeID, label, []byte("{}"))
	require.NoError(t, err)
	return addr
}

// readState reads contract state back through the keeper rather than taking the
// contract's word for what it wrote. A missing key reads as nil, which makes
// every equality assertion below fail with a readable diff instead of passing on
// an empty value.
func readState(t *testing.T, k wasmkeeper.Keeper, ctx sdk.Context, addr, key string) []byte {
	t.Helper()
	val, err := k.GetContractState(ctx, addr, key)
	require.NoError(t, err)
	require.NotNil(t, val, "contract state key %q was never written", key)
	return val
}

// readUint64 reads a state value the host wrote as 8 little-endian bytes — the
// same encoding the calling convention uses for regions.
func readUint64(t *testing.T, k wasmkeeper.Keeper, ctx sdk.Context, addr, key string) uint64 {
	t.Helper()
	val := readState(t, k, ctx, addr, key)
	require.Len(t, val, 8, "state key %q does not hold a u64", key)
	return binary.LittleEndian.Uint64(val)
}

// TestDocumentedMGP20ImportsReachTheTokenKeeper is the end-to-end proof the
// advertised MGP-20 interface was missing: a contract that imports the
// documented names instantiates, and each import arrives at x/wasmbridge with
// the contract — not the transaction sender — as the party moving value.
func TestDocumentedMGP20ImportsReachTheTokenKeeper(t *testing.T) {
	bridge := &mockWasmBridgeKeeper{balance: 5_000_000, allowance: 4_000}
	k, ctx := newWasmTestKeeperWithBridge(t, bridge)
	addr := deploy(t, k, ctx, mgp20Wasm, "mgp20-surface")

	result, err := k.ExecuteContract(ctx, hostTestSender, addr, []byte(`{"action":"wasm_execute"}`))
	require.NoError(t, err)

	// get_sender's region is what the contract returns, so this also proves the
	// host->contract memory bridge works for identity imports.
	require.Equal(t, hostTestSender, result)

	// transfer: paid out of the contract's own balance, never the sender's.
	require.Equal(t,
		[]wasmbridgetypes.MGP20TransferMsg{{From: addr, To: hostTestPeer, Amount: 12345}},
		bridge.transfers)

	// approve: the contract can only authorise spending of its own funds.
	require.Equal(t,
		[]wasmbridgetypes.MGP20ApproveMsg{{Owner: addr, Spender: hostTestPeer, Amount: 777}},
		bridge.approvals)

	// transfer_from: the contract is forced to be the spender, so an unapproved
	// owner can never be drained by name.
	require.Equal(t,
		[]wasmbridgetypes.MGP20TransferFromMsg{{Owner: hostTestPeer, Spender: addr, Recipient: hostTestPayout, Amount: 55}},
		bridge.pulls)

	// allowance queries report the contract's own spending limit, and the
	// balance query names the address the contract asked about.
	require.Equal(t,
		[]wasmbridgetypes.MGP20TransferFromMsg{{Owner: hostTestPeer, Spender: addr}},
		bridge.allowances)
	require.Equal(t, []string{hostTestPeer}, bridge.balances)

	// Results the contract persisted through storage_set, read back from the
	// keeper rather than trusted from the contract's return value.
	require.Equal(t, uint64(5_000_000), readUint64(t, k, ctx, addr, "balance"))
	require.Equal(t, uint64(4_000), readUint64(t, k, ctx, addr, "allowance"))
	for _, key := range []string{"transfer", "approve", "pull"} {
		require.Equal(t, []byte{0}, readState(t, k, ctx, addr, key), "%s should report success", key)
	}
	// storage_set's own status codes, so a refused write cannot masquerade as
	// the results above.
	require.Equal(t, []byte{0, 0, 0, 0, 0, 0}, readState(t, k, ctx, addr, "setter"))
}

// TestHostFunctionsReportTokenErrorsToTheContract: a contract has to be able to
// tell "sent" from "refused". Every failing bridge call must come back as
// status 1, and a failed read must read as zero rather than a stale value.
func TestHostFunctionsReportTokenErrorsToTheContract(t *testing.T) {
	bridge := &mockWasmBridgeKeeper{
		balance:      5_000_000,
		transferErr:  errors.New("insufficient balance"),
		approveErr:   errors.New("not permitted"),
		allowanceErr: errors.New("allowance query failed"),
	}
	k, ctx := newWasmTestKeeperWithBridge(t, bridge)
	addr := deploy(t, k, ctx, mgp20Wasm, "mgp20-failures")

	_, err := k.ExecuteContract(ctx, hostTestSender, addr, []byte(`{"action":"wasm_execute"}`))
	require.NoError(t, err, "a refused token call is a result, not a failed execution")

	require.Equal(t, []byte{1}, readState(t, k, ctx, addr, "transfer"))
	require.Equal(t, []byte{1}, readState(t, k, ctx, addr, "approve"))
	require.Equal(t, []byte{0}, readState(t, k, ctx, addr, "pull"), "pull itself was not failing")
	require.Equal(t, uint64(0), readUint64(t, k, ctx, addr, "allowance"), "a failed allowance read is 0")
	require.Equal(t, uint64(5_000_000), readUint64(t, k, ctx, addr, "balance"))
	// Every write still landed, so the statuses above are trustworthy.
	require.Equal(t, []byte{0, 0, 0, 0, 0, 0}, readState(t, k, ctx, addr, "setter"))

	// The failing calls did reach the bridge; the contract did not invent them.
	require.Len(t, bridge.transfers, 1)
	require.Len(t, bridge.approvals, 1)
	require.Len(t, bridge.pulls, 1)
}

// TestQueryExecutionCannotMoveTokensOrWriteState is the read-half of the story:
// a query may read balances, allowances and state, and every mutating import is
// refused at the host boundary before x/wasmbridge ever sees it.
func TestQueryExecutionCannotMoveTokensOrWriteState(t *testing.T) {
	bridge := &mockWasmBridgeKeeper{balance: 5_000_000, allowance: 4_000}
	k, ctx := newWasmTestKeeperWithBridge(t, bridge)
	addr := deploy(t, k, ctx, mgp20Wasm, "mgp20-readonly")

	// Populate state through a real execution first, so "state did not change"
	// is a meaningful assertion rather than a consequence of nothing ever
	// having been written.
	_, err := k.ExecuteContract(ctx, hostTestSender, addr, []byte(`{"action":"wasm_execute"}`))
	require.NoError(t, err)

	callsBefore := len(bridge.transfers) + len(bridge.approvals) + len(bridge.pulls)
	balancesBefore := len(bridge.balances)

	result, err := k.QueryContract(ctx, addr, []byte(`{"query":"wasm_query"}`))
	require.NoError(t, err)

	// get_contract_address still answers, which is what proves the query ran to
	// completion instead of erroring out early.
	require.Equal(t, addr, string(result))

	// The query attempted transfer, approve, transfer_from and storage_set — the
	// host refused each one before the bridge was reached.
	require.Equal(t, callsBefore, len(bridge.transfers)+len(bridge.approvals)+len(bridge.pulls),
		"a query must not move tokens or change allowances")
	require.Greater(t, len(bridge.balances), balancesBefore, "reads are still allowed during a query")

	// The query's own storage_set was refused too: the stored balance is still
	// the one the execution wrote.
	require.Equal(t, uint64(5_000_000), readUint64(t, k, ctx, addr, "balance"))
}

// TestLegacyShortNamesStillLink keeps the pre-rename ABI working: contracts and
// fixtures already import db_read/db_write/get_balance/transfer, and those must
// behave the same as their documented aliases.
func TestLegacyShortNamesStillLink(t *testing.T) {
	bridge := &mockWasmBridgeKeeper{balance: 3_500_000}
	k, ctx := newWasmTestKeeperWithBridge(t, bridge)
	addr := deploy(t, k, ctx, legacyWasm, "legacy-names")

	result, err := k.ExecuteContract(ctx, hostTestSender, addr, []byte(`{"action":"wasm_execute"}`))
	require.NoError(t, err)

	// _execute returns db_read("bal"), i.e. the balance the host wrote through
	// the legacy get_balance -> keeper -> db_write round trip.
	require.Len(t, result, 8)
	require.Equal(t, uint64(3_500_000), binary.LittleEndian.Uint64([]byte(result)))

	// db_write went to the same state namespace as storage_set, so the legacy
	// writer and the documented one are one implementation, not two stores.
	require.Equal(t, uint64(3_500_000), readUint64(t, k, ctx, addr, "bal"))
	require.Equal(t, []byte{0}, readState(t, k, ctx, addr, "xfr"))

	require.Equal(t,
		[]wasmbridgetypes.MGP20TransferMsg{{From: addr, To: hostTestPeer, Amount: 99}},
		bridge.transfers)
}
