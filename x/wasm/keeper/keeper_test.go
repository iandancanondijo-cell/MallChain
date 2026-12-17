package keeper_test

import (
	"context"
	_ "embed"
	"testing"

	storetypes "cosmossdk.io/store/types"
	"github.com/cosmos/cosmos-sdk/codec"
	"github.com/cosmos/cosmos-sdk/runtime"
	"github.com/cosmos/cosmos-sdk/testutil"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	wasmkeeper "marketplace/x/wasm/keeper"
	wasmbridgetypes "marketplace/x/wasmbridge/types"
)

const wasmTestAuthority = "mallgov1testauthority"

// testWasm builds a structurally valid wasm module (header + one custom
// section carrying tag) so tests that only care about keeper bookkeeping still
// satisfy StoreCode's wasm validation while keeping distinct code hashes.
func testWasm(tag string) []byte {
	body := append([]byte{byte(len(tag))}, []byte(tag)...)
	out := append([]byte{0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x00}, byte(len(body)))
	return append(out, body...)
}

// mockWasmBridgeKeeper stands in for x/wasmbridge. It defaults to "every call
// succeeds, balance is 1000" so the keeper tests behave exactly as they did
// when this was an empty stub, and it records what it was asked to do so the
// host-ABI tests can assert that a contract call really reached the token
// layer with the right arguments rather than silently going nowhere.
type mockWasmBridgeKeeper struct {
	transfers  []wasmbridgetypes.MGP20TransferMsg
	approvals  []wasmbridgetypes.MGP20ApproveMsg
	pulls      []wasmbridgetypes.MGP20TransferFromMsg
	balances   []string
	allowances []wasmbridgetypes.MGP20TransferFromMsg // owner/spender pairs, reuse of the shape

	balance      uint64
	allowance    uint64
	transferErr  error
	approveErr   error
	pullErr      error
	balanceErr   error
	allowanceErr error
}

func (m *mockWasmBridgeKeeper) HandleTransfer(ctx context.Context, msg wasmbridgetypes.MGP20TransferMsg) error {
	m.transfers = append(m.transfers, msg)
	return m.transferErr
}
func (m *mockWasmBridgeKeeper) HandleApprove(ctx context.Context, msg wasmbridgetypes.MGP20ApproveMsg) error {
	m.approvals = append(m.approvals, msg)
	return m.approveErr
}
func (m *mockWasmBridgeKeeper) HandleTransferFrom(ctx context.Context, msg wasmbridgetypes.MGP20TransferFromMsg) error {
	m.pulls = append(m.pulls, msg)
	return m.pullErr
}
func (m *mockWasmBridgeKeeper) QueryBalance(ctx context.Context, address string) (uint64, error) {
	m.balances = append(m.balances, address)
	if m.balanceErr != nil {
		return 0, m.balanceErr
	}
	balance := m.balance
	if balance == 0 {
		balance = 1000
	}
	return balance, nil
}
func (m *mockWasmBridgeKeeper) QueryAllowance(ctx context.Context, owner, spender string) (uint64, error) {
	m.allowances = append(m.allowances, wasmbridgetypes.MGP20TransferFromMsg{Owner: owner, Spender: spender})
	if m.allowanceErr != nil {
		return 0, m.allowanceErr
	}
	return m.allowance, nil
}

func newWasmTestKeeper(t *testing.T) (wasmkeeper.Keeper, sdk.Context) {
	t.Helper()
	return newWasmTestKeeperWithBridge(t, &mockWasmBridgeKeeper{})
}

// newWasmTestKeeperWithBridge builds the keeper around a bridge the caller has
// already configured, so a test can pre-set balances and failure modes and read
// back the calls the host environment made through the same pointer.
func newWasmTestKeeperWithBridge(t *testing.T, bridge *mockWasmBridgeKeeper) (wasmkeeper.Keeper, sdk.Context) {
	t.Helper()
	storeKey := storetypes.NewKVStoreKey("wasm")
	storeService := runtime.NewKVStoreService(storeKey)
	ctx := testutil.DefaultContextWithDB(t, storeKey, storetypes.NewTransientStoreKey("transient_test")).Ctx

	k, err := wasmkeeper.NewKeeper(
		storeService,
		codec.NewProtoCodec(nil),
		bridge,
		wasmTestAuthority,
	)
	require.NoError(t, err)

	return k, ctx
}

func TestStoreCode(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)

	codeID, err := k.StoreCode(ctx, testWasm("mock wasm code"))
	assert.NoError(t, err)
	assert.Greater(t, codeID, uint64(0))

	code, err := k.GetCode(ctx, codeID)
	assert.NoError(t, err)
	assert.Equal(t, testWasm("mock wasm code"), code)
}

func TestInstantiateContract(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)

	codeID, err := k.StoreCode(ctx, minimalValidWasm)
	require.NoError(t, err)

	addr, err := k.InstantiateContract(ctx, "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685", codeID, "test-contract", []byte("{}"))
	assert.NoError(t, err)
	assert.NotEmpty(t, addr)

	contract, err := k.GetContract(ctx, addr)
	assert.NoError(t, err)
	assert.Equal(t, "test-contract", contract.Label)
	assert.Equal(t, uint64(codeID), contract.CodeID)
}

func TestContractState(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)

	codeID, err := k.StoreCode(ctx, minimalValidWasm)
	require.NoError(t, err)

	addr, err := k.InstantiateContract(ctx, "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685", codeID, "test-contract", []byte("{}"))
	require.NoError(t, err)

	err = k.SetContractState(ctx, addr, "key1", []byte("value1"))
	assert.NoError(t, err)

	val, err := k.GetContractState(ctx, addr, "key1")
	assert.NoError(t, err)
	assert.Equal(t, []byte("value1"), val)

	val2, err := k.GetContractState(ctx, addr, "nonexistent")
	assert.NoError(t, err)
	assert.Nil(t, val2)
}

func TestExecuteContractTransfer(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)

	codeID, err := k.StoreCode(ctx, minimalValidWasm)
	require.NoError(t, err)

	addr, err := k.InstantiateContract(ctx, "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685", codeID, "test-contract", []byte("{}"))
	require.NoError(t, err)

	msg := []byte(`{"action":"transfer","to":"cosmos1wfjkx6tsd9jkuazlv9jxgun9wde47h6lta047h6lta047hc8xlsu7","amount":100}`)
	result, err := k.ExecuteContract(ctx, "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685", addr, msg)
	assert.NoError(t, err)
	assert.Equal(t, "transfer_executed", result)
}

func TestExecuteContractApprove(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)

	codeID, err := k.StoreCode(ctx, minimalValidWasm)
	require.NoError(t, err)

	addr, err := k.InstantiateContract(ctx, "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685", codeID, "test-contract", []byte("{}"))
	require.NoError(t, err)

	msg := []byte(`{"action":"approve","spender":"cosmos1wdcx2mnyv4e97ctyv3ex2umnta047h6lta047h6lta0shqw8nw","amount":50}`)
	result, err := k.ExecuteContract(ctx, "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685", addr, msg)
	assert.NoError(t, err)
	assert.Equal(t, "approve_executed", result)
}

// TestExecuteContractUnauthorized covers the refusal that still stands: an action
// this module does not implement cannot be attempted by an account that neither
// created the contract nor admins it.
//
// It used to assert the same thing about wasm_execute, which was not a security
// property but the module's own unusability — a contract nobody but its deployer
// can call is not a contract anyone else can use, and it made every "any account
// may ask this jar" flow unreachable. That case is now TestRustJarTipDrawsFromTheSignersAllowance
// and TestRustJarKeepsTheJarOwnersMoneyPathsClosed in rust_jar_test.go, which
// prove the permission moved to where it belongs: the contract decides, and
// x/wasmbridge is what limits whose money a host call can move.
func TestExecuteContractUnauthorized(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)

	codeID, err := k.StoreCode(ctx, minimalValidWasm)
	require.NoError(t, err)

	addr, err := k.InstantiateContract(ctx, "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685", codeID, "test-contract", []byte("{}"))
	require.NoError(t, err)

	msg := []byte(`{"action":"migrate","data":"mock"}`)
	_, err = k.ExecuteContract(ctx, "cosmos1da6xsetjtaskgerjv4ehxh6lta047h6lta047h6le85ad4", addr, msg)
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "not authorized")
}

func TestQueryContract(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)

	codeID, err := k.StoreCode(ctx, minimalValidWasm)
	require.NoError(t, err)

	addr, err := k.InstantiateContract(ctx, "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685", codeID, "test-contract", []byte("{}"))
	require.NoError(t, err)

	resp, err := k.QueryContract(ctx, addr, []byte(`{"query":"owner"}`))
	assert.NoError(t, err)
	assert.Contains(t, string(resp), "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685")

	resp, err = k.QueryContract(ctx, addr, []byte(`{"query":"balance","address":"cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685"}`))
	assert.NoError(t, err)
	assert.Contains(t, string(resp), "1000")
}

func TestGetAllContracts(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)

	contracts, err := k.GetAllContracts(ctx)
	assert.NoError(t, err)
	assert.Empty(t, contracts)

	codeID, err := k.StoreCode(ctx, minimalValidWasm)
	require.NoError(t, err)

	for i := 0; i < 3; i++ {
		_, err = k.InstantiateContract(ctx, "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685", codeID, "test-contract", []byte("{}"))
		require.NoError(t, err)
	}

	contracts, err = k.GetAllContracts(ctx)
	assert.NoError(t, err)
	assert.Len(t, contracts, 3)
}

func TestGenerateContractAddress(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)

	addr1, err := k.GenerateContractAddress(ctx, "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685")
	assert.NoError(t, err)
	assert.NotEmpty(t, addr1)

	addr2, err := k.GenerateContractAddress(ctx, "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685")
	assert.NoError(t, err)
	assert.NotEmpty(t, addr2)
	assert.NotEqual(t, addr1, addr2)
}

// minimalValidWasm is a real, ABI-conformant WASM module (see WasmVM's doc
// comment in wasm_vm.go for the calling convention): it exports memory,
// allocate(size)->ptr, and _instantiate/_execute/_query(msg_ptr,msg_len)->
// ptr. _instantiate and _query return 0 (no result); _execute returns a
// genuine, real region — a preloaded {"success":true} — proving the VM
// actually reads a contract's real return value rather than fabricating
// one. Compiled from testdata/minimal.wat via wabt, validated against
// wazero v1.11.0.
//
//go:embed testdata/minimal.wasm
var minimalValidWasm []byte

func TestWasmVMIntegration(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)

	// Store real (minimal) WASM bytecode
	codeID, err := k.StoreCode(ctx, minimalValidWasm)
	require.NoError(t, err)
	require.Greater(t, codeID, uint64(0))

	// Verify code is stored correctly
	stored, err := k.GetCode(ctx, codeID)
	require.NoError(t, err)
	assert.Equal(t, minimalValidWasm, stored)

	// Instantiate contract with the real WASM code
	addr, err := k.InstantiateContract(ctx, "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685", codeID, "vm-test", []byte("{}"))
	require.NoError(t, err)
	assert.NotEmpty(t, addr)

	// Execute the contract via WASM VM
	msg := []byte(`{"action":"wasm_execute"}`)
	result, err := k.ExecuteContract(ctx, "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685", addr, msg)
	require.NoError(t, err)
	assert.Contains(t, string(result), "success")

	// Query the contract (owner query doesn't require WASM VM)
	resp, err := k.QueryContract(ctx, addr, []byte(`{"query":"owner"}`))
	require.NoError(t, err)
	assert.Contains(t, string(resp), "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685")
}

func TestWasmVMEmptyCodeRejected(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)

	// Empty bytecode should be rejected by validation
	_, err := k.StoreCode(ctx, []byte{})
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "empty")
}

func TestAuthorizeAction(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)

	codeID, err := k.StoreCode(ctx, minimalValidWasm)
	require.NoError(t, err)

	addr, err := k.InstantiateContract(ctx, "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685", codeID, "test-contract", []byte("{}"))
	require.NoError(t, err)

	err = k.AuthorizeAction(ctx, addr, "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685", "transfer")
	assert.NoError(t, err)

	err = k.AuthorizeAction(ctx, addr, "cosmos1other", "transfer")
	assert.NoError(t, err)

	// Asking a contract to run is not an owner-only operation. Without this the
	// module could only ever be driven by whoever deployed it, which is what made
	// the tip/split/claim flows unreachable; see the comment on AuthorizeAction
	// for why the boundary is safe there.
	err = k.AuthorizeAction(ctx, addr, "cosmos1other", "wasm_execute")
	assert.NoError(t, err)

	err = k.AuthorizeAction(ctx, addr, "cosmos1other", "unknown_action")
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "not authorized")
}
