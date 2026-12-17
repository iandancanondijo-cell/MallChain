package keeper_test

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	wasmkeeper "marketplace/x/wasm/keeper"
	wasmtypes "marketplace/x/wasm/types"
)

func paddedWasm(payloadSize int) []byte {
	body := make([]byte, payloadSize)
	body[0] = 1
	body[1] = 'p'
	out := []byte{0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x00}
	n := uint32(len(body))
	for {
		b := byte(n & 0x7f)
		n >>= 7
		if n != 0 {
			b |= 0x80
		}
		out = append(out, b)
		if n == 0 {
			break
		}
	}
	return append(out, body...)
}

func TestStoreCodeRejectsStructurallyInvalidWasm(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)
	cases := map[string][]byte{
		"plain text":                      []byte("not wasm at all"),
		"bad magic":                       {0x01, 0x61, 0x73, 0x6d, 1, 0, 0, 0},
		"bad version":                     {0x00, 0x61, 0x73, 0x6d, 2, 0, 0, 0},
		"truncated header":                {0x00, 0x61, 0x73, 0x6d},
		"section exceeds module":          {0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0x01, 0x05, 0x00},
		"unknown section id":              {0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0x0d, 0x00},
		"duplicate non-custom section":    {0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0x01, 0x00, 0x01, 0x00},
		"out of order non-custom section": {0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0x02, 0x00, 0x01, 0x00},
	}
	for name, code := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := k.StoreCode(ctx, code)
			require.Error(t, err)
			require.ErrorIs(t, err, wasmtypes.ErrInvalidRequest)
		})
	}
}

func TestUpdateParamsRequiresAuthorityAndValidatesBounds(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)
	msgServer := wasmkeeper.NewMsgServerImpl(k)

	valid := &wasmtypes.MsgUpdateParams{
		Authority:          "mall1notgovernance",
		MaxCodeSizeBytes:   512 * 1024,
		ExecutionTimeoutMs: 750,
		DefaultGasLimit:    200000,
		InstantiateCost:    25000,
		ExecuteBaseCost:    12000,
		ExecuteExportCost:  55000,
		QueryCost:          6000,
		PerCallGasCost:     12,
	}
	_, err := msgServer.UpdateParams(ctx, valid)
	require.ErrorIs(t, err, wasmtypes.ErrUnauthorized)

	valid.Authority = wasmTestAuthority
	_, err = msgServer.UpdateParams(ctx, valid)
	require.NoError(t, err)

	got, err := k.GetParams(ctx)
	require.NoError(t, err)
	require.Equal(t, uint64(512*1024), got.MaxCodeSizeBytes)
	require.Equal(t, uint64(750), got.ExecutionTimeoutMs)
	require.Equal(t, uint64(12), got.GasConfig.PerCallGasCost)

	queryServer := wasmkeeper.NewQueryServerImpl(k)
	resp, err := queryServer.Params(ctx, &wasmtypes.QueryParamsRequest{})
	require.NoError(t, err)
	require.Equal(t, uint64(512*1024), resp.MaxCodeSizeBytes)
	require.Equal(t, uint64(750), resp.ExecutionTimeoutMs)
	require.Equal(t, uint64(200000), resp.DefaultGasLimit)
	require.Equal(t, uint64(12), resp.PerCallGasCost)

	tooSmall := *valid
	tooSmall.MaxCodeSizeBytes = wasmtypes.MinCodeSizeBytes - 1
	_, err = msgServer.UpdateParams(ctx, &tooSmall)
	require.ErrorIs(t, err, wasmtypes.ErrInvalidRequest)

	tooLarge := *valid
	tooLarge.MaxCodeSizeBytes = wasmtypes.MaxCodeSizeBytesCap + 1
	_, err = msgServer.UpdateParams(ctx, &tooLarge)
	require.ErrorIs(t, err, wasmtypes.ErrInvalidRequest)

	timeoutTooLow := *valid
	timeoutTooLow.ExecutionTimeoutMs = wasmtypes.MinExecutionTimeoutMs - 1
	_, err = msgServer.UpdateParams(ctx, &timeoutTooLow)
	require.ErrorIs(t, err, wasmtypes.ErrInvalidRequest)

	timeoutTooHigh := *valid
	timeoutTooHigh.ExecutionTimeoutMs = wasmtypes.MaxExecutionTimeoutMs + 1
	_, err = msgServer.UpdateParams(ctx, &timeoutTooHigh)
	require.ErrorIs(t, err, wasmtypes.ErrInvalidRequest)

	zeroGas := *valid
	zeroGas.PerCallGasCost = 0
	_, err = msgServer.UpdateParams(ctx, &zeroGas)
	require.ErrorIs(t, err, wasmtypes.ErrInvalidRequest)

	// The rejected updates must not have changed the stored params.
	after, err := k.GetParams(ctx)
	require.NoError(t, err)
	require.Equal(t, uint64(512*1024), after.MaxCodeSizeBytes)
}

func TestUpdateParamsMaxCodeSizeAppliedToStoreCode(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)
	params := wasmtypes.DefaultParams()
	params.MaxCodeSizeBytes = wasmtypes.MinCodeSizeBytes
	require.NoError(t, k.SetParams(ctx, params))

	large := paddedWasm(1024)
	require.Greater(t, uint64(len(large)), params.MaxCodeSizeBytes)
	_, err := k.StoreCode(ctx, large)
	require.ErrorIs(t, err, wasmtypes.ErrInvalidRequest)

	params.MaxCodeSizeBytes = 4096
	require.NoError(t, k.SetParams(ctx, params))
	id, err := k.StoreCode(ctx, large)
	require.NoError(t, err)
	require.Greater(t, id, uint64(0))
}

func TestUpdateParamsExecutionTimeoutAppliedToVM(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)
	sender := "cosmos1wdjkuer9wf0kzerywfjhxu6lta047h6lta047h6ltukxm685"

	codeID, err := k.StoreCode(ctx, spinWasm)
	require.NoError(t, err)
	addr, err := k.InstantiateContract(ctx, sender, codeID, "spin-timeout", []byte("{}"))
	require.NoError(t, err)

	params := wasmtypes.DefaultParams()
	params.ExecutionTimeoutMs = 20
	require.NoError(t, k.SetParams(ctx, params))

	start := time.Now()
	_, err = k.ExecuteContract(ctx, sender, addr, []byte(`{"action":"wasm_execute"}`))
	require.Error(t, err)
	require.Less(t, time.Since(start), 400*time.Millisecond, "configured timeout was not applied")
}

func TestParamsGenesisRoundTrip(t *testing.T) {
	k, ctx := newWasmTestKeeper(t)
	params := wasmtypes.DefaultParams()
	params.MaxCodeSizeBytes = 4096
	params.ExecutionTimeoutMs = 1200
	params.GasConfig.QueryCost = 7777
	require.NoError(t, k.SetParams(ctx, params))

	exported, err := k.ExportGenesis(ctx)
	require.NoError(t, err)
	require.NotEmpty(t, exported.Params)

	k2, ctx2 := newWasmTestKeeper(t)
	require.NoError(t, k2.InitGenesis(ctx2, exported))
	got, err := k2.GetParams(ctx2)
	require.NoError(t, err)
	require.Equal(t, params, got)

	gasCfg, err := k2.GetGasConfig(ctx2)
	require.NoError(t, err)
	require.Equal(t, params.GasConfig, gasCfg)
}

func TestGenesisValidateRejectsInvalidParams(t *testing.T) {
	invalid := wasmtypes.DefaultParams()
	invalid.MaxCodeSizeBytes = 1
	bz, err := json.Marshal(invalid)
	require.NoError(t, err)
	require.Error(t, wasmtypes.GenesisState{Params: bz}.Validate())

	good, err := json.Marshal(wasmtypes.DefaultParams())
	require.NoError(t, err)
	require.NoError(t, wasmtypes.GenesisState{Params: good}.Validate())
	require.NoError(t, wasmtypes.GenesisState{}.Validate())
}
