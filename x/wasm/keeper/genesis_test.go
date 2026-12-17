package keeper_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"marketplace/x/wasm/types"
)

const genesisTestSender = "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685"

func TestInitGenesisRestoresCodeIndexAndSequences(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)
	codeA := testWasm("genesis code a")
	codeB := testWasm("genesis code b")

	gen := types.GenesisState{
		CodeEntries: []types.CodeEntry{
			{CodeID: 1, WasmCode: codeA},
			{CodeID: 5, WasmCode: codeB},
		},
		ContractEntries: []types.ContractEntry{{
			ContractAddr: "mallcontract1seed",
			Metadata:     []byte(`{"code_id":1,"creator":"mall1seed","label":"seed"}`),
			StateEntries: []types.StateEntry{
				{ContractAddr: "mallcontract1seed", Key: "admin", Value: []byte(genesisTestSender)},
				{ContractAddr: "mallcontract1seed", Key: "note", Value: []byte("hello")},
			},
		}},
	}
	require.NoError(t, k.InitGenesis(ctx, gen))

	// Duplicate detection survived the import.
	_, err := k.StoreCode(ctx, codeB)
	require.ErrorIs(t, err, types.ErrDuplicateCode)

	// New code gets an id above every imported id.
	newID, err := k.StoreCode(ctx, testWasm("fresh code"))
	require.NoError(t, err)
	require.Equal(t, uint64(6), newID)

	// A new contract address cannot reuse the imported contract's slot.
	addr, err := k.GenerateContractAddress(ctx, genesisTestSender)
	require.NoError(t, err)
	require.NotEqual(t, "mallcontract1seed", addr)

	exported, err := k.ExportGenesis(ctx)
	require.NoError(t, err)
	require.Equal(t, uint64(7), exported.CodeSequence)
	require.Equal(t, uint64(2), exported.ContractSequence)
	require.Len(t, exported.CodeEntries, 3)
	require.Len(t, exported.ContractEntries, 1)
	require.Len(t, exported.ContractEntries[0].StateEntries, 2)

	// Importing the export into a fresh keeper keeps issuing fresh ids and
	// preserves contract state.
	k2, ctx2 := newWasmTestKeeper(t)
	require.NoError(t, k2.InitGenesis(ctx2, exported))

	id2, err := k2.StoreCode(ctx2, testWasm("after restart"))
	require.NoError(t, err)
	require.Equal(t, uint64(7), id2)

	exported2, err := k2.ExportGenesis(ctx2)
	require.NoError(t, err)
	require.Equal(t, exported.ContractEntries, exported2.ContractEntries)
	require.Equal(t, uint64(8), exported2.CodeSequence)
}

func TestInitGenesisLegacyGenesisWithoutSequences(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)
	gen := types.GenesisState{
		CodeEntries: []types.CodeEntry{{CodeID: 3, WasmCode: testWasm("legacy code")}},
		ContractEntries: []types.ContractEntry{{
			ContractAddr: "mallcontract1legacy",
			Metadata:     []byte(`{"code_id":3}`),
		}},
	}
	require.NoError(t, k.InitGenesis(ctx, gen))

	exported, err := k.ExportGenesis(ctx)
	require.NoError(t, err)
	require.Equal(t, uint64(4), exported.CodeSequence)
	require.Equal(t, uint64(1), exported.ContractSequence)

	id, err := k.StoreCode(ctx, testWasm("post export"))
	require.NoError(t, err)
	require.Equal(t, uint64(4), id)

	addr, err := k.GenerateContractAddress(ctx, genesisTestSender)
	require.NoError(t, err)
	require.NotEqual(t, "mallcontract1legacy", addr)
}

func TestInitGenesisRejectsDuplicateCodeUnderDifferentIDs(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)
	gen := types.GenesisState{
		CodeEntries: []types.CodeEntry{
			{CodeID: 1, WasmCode: testWasm("same bytes")},
			{CodeID: 2, WasmCode: testWasm("same bytes")},
		},
	}
	require.ErrorIs(t, k.InitGenesis(ctx, gen), types.ErrDuplicateCode)
}
