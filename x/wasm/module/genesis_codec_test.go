package module_test

import (
	"context"
	"encoding/json"
	"testing"

	storetypes "cosmossdk.io/store/types"
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	"github.com/cosmos/cosmos-sdk/runtime"
	"github.com/cosmos/cosmos-sdk/testutil"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/require"

	wasmkeeper "marketplace/x/wasm/keeper"
	wasmmodule "marketplace/x/wasm/module"
	"marketplace/x/wasm/types"
	wasmbridgetypes "marketplace/x/wasmbridge/types"
)

type stubBridge struct{}

func (stubBridge) HandleTransfer(context.Context, wasmbridgetypes.MGP20TransferMsg) error {
	return nil
}
func (stubBridge) HandleApprove(context.Context, wasmbridgetypes.MGP20ApproveMsg) error {
	return nil
}
func (stubBridge) HandleTransferFrom(context.Context, wasmbridgetypes.MGP20TransferFromMsg) error {
	return nil
}
func (stubBridge) QueryBalance(context.Context, string) (uint64, error) { return 0, nil }
func (stubBridge) QueryAllowance(context.Context, string, string) (uint64, error) {
	return 0, nil
}

func newGenesisTestModule(t *testing.T) (sdk.Context, wasmmodule.AppModule, codec.Codec) {
	t.Helper()
	storeKey := storetypes.NewKVStoreKey("wasm")
	ctx := testutil.DefaultContextWithDB(t, storeKey, storetypes.NewTransientStoreKey("transient_wasm_genesis_test")).Ctx
	cdc := codec.NewProtoCodec(codectypes.NewInterfaceRegistry())
	k, err := wasmkeeper.NewKeeper(runtime.NewKVStoreService(storeKey), cdc, stubBridge{}, "mallgov1authority")
	require.NoError(t, err)
	return ctx, wasmmodule.NewAppModule(cdc, k), cdc
}

func sampleGenesis() types.GenesisState {
	return types.GenesisState{
		CodeEntries: []types.CodeEntry{
			{CodeID: 1, WasmCode: []byte{0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00}},
		},
		ContractEntries: []types.ContractEntry{{
			ContractAddr: "mallcontract1abc",
			Metadata:     json.RawMessage(`{"code_id":1,"creator":"mall1abc"}`),
			StateEntries: []types.StateEntry{
				{ContractAddr: "mallcontract1abc", Key: "admin", Value: []byte("mall1abc")},
			},
		}},
		CodeSequence:     2,
		ContractSequence: 1,
	}
}

// GenesisState is a plain JSON struct, not a generated protobuf message, so
// the module must encode it with encoding/json. The app codec's jsonpb path
// marshals it to {} and drops everything.
func TestGenesisStateJSONRoundTrips(t *testing.T) {
	in := sampleGenesis()
	bz, err := json.Marshal(&in)
	require.NoError(t, err)
	require.NotEqual(t, "{}", string(bz))

	var out types.GenesisState
	require.NoError(t, json.Unmarshal(bz, &out))
	require.Equal(t, in.CodeEntries, out.CodeEntries)
	require.Equal(t, in.ContractEntries, out.ContractEntries)
	require.Equal(t, in.CodeSequence, out.CodeSequence)
	require.Equal(t, in.ContractSequence, out.ContractSequence)
}

func TestAppModuleGenesisRoundTripPreservesState(t *testing.T) {
	ctx, m, cdc := newGenesisTestModule(t)
	in := sampleGenesis()

	bz, err := json.Marshal(&in)
	require.NoError(t, err)
	m.InitGenesis(ctx, cdc, bz)

	outBz := m.ExportGenesis(ctx, cdc)
	require.NotEqual(t, "{}", string(outBz))

	var out types.GenesisState
	require.NoError(t, json.Unmarshal(outBz, &out))
	require.Equal(t, in.CodeEntries, out.CodeEntries)
	require.Equal(t, in.ContractEntries, out.ContractEntries)
	require.Equal(t, in.CodeSequence, out.CodeSequence)
	require.Equal(t, in.ContractSequence, out.ContractSequence)
}

func TestAppModuleInitGenesisAcceptsEmptyState(t *testing.T) {
	for _, bz := range []json.RawMessage{nil, {}, []byte("null"), []byte("{}")} {
		ctx, m, cdc := newGenesisTestModule(t)
		m.InitGenesis(ctx, cdc, bz)

		var out types.GenesisState
		require.NoError(t, json.Unmarshal(m.ExportGenesis(ctx, cdc), &out))
		require.Empty(t, out.CodeEntries)
		require.Empty(t, out.ContractEntries)
		require.Zero(t, out.CodeSequence)
		require.Zero(t, out.ContractSequence)
	}
}

func TestAppModuleDefaultAndValidateGenesis(t *testing.T) {
	_, m, cdc := newGenesisTestModule(t)

	def := m.DefaultGenesis(cdc)
	require.JSONEq(t, `{}`, string(def))
	require.NoError(t, m.ValidateGenesis(cdc, def))
	require.NoError(t, m.ValidateGenesis(cdc, nil))
	require.Error(t, m.ValidateGenesis(cdc, []byte("{invalid")))
}
