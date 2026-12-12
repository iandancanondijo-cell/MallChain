package types_test

import (
	"strings"
	"testing"

	"github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	sdktx "github.com/cosmos/cosmos-sdk/types/tx"
	"github.com/cosmos/gogoproto/jsonpb"
	"github.com/stretchr/testify/require"

	crosschaintypes "marketplace/x/crosschain/types"
	dextypes "marketplace/x/dex/types"
	governancetypes "marketplace/x/governance/types"
	marketplacetypes "marketplace/x/marketplace/types"
	vaulttypes "marketplace/x/vault/types"
	wasmbridgetypes "marketplace/x/wasmbridge/types"
	wasmtypes "marketplace/x/wasm/types"
)

// The REST gateway (server/api/server.go) wires the interface registry into
// its JSONPb marshaler as the AnyResolver. Every TxMsgData.msg_responses Any
// therefore resolves through it: a module whose RegisterInterfaces omits
// msgservice.RegisterMsgServiceDesc executes its Msg fine on the node and
// still kills every simulate and tx-readback JSON response with
// "unable to resolve type URL ...Response".
const msgResponseInterface = "cosmos.tx.v1beta1.MsgResponse"

func registerAllCustomModules(registry types.InterfaceRegistry) {
	sdktx.RegisterInterfaces(registry)
	wasmtypes.RegisterInterfaces(registry)
	dextypes.RegisterInterfaces(registry)
	marketplacetypes.RegisterInterfaces(registry)
	vaulttypes.RegisterInterfaces(registry)
	governancetypes.RegisterInterfaces(registry)
	crosschaintypes.RegisterInterfaces(registry)
	wasmbridgetypes.RegisterInterfaces(registry)
}

func TestGatewayAnyResolverResolvesEveryResponse(t *testing.T) {
	registry := types.NewInterfaceRegistry()
	registerAllCustomModules(registry)

	for _, url := range []string{
		// x/wasm — the exact URL that failed a live simulate (U8).
		"/marketplace.wasm.types.v1.MsgStoreCodeResponse",
		"/marketplace.wasm.types.v1.MsgInstantiateContractResponse",
		"/marketplace.wasm.types.v1.MsgExecuteContractResponse",
		"/marketplace.dex.v1.MsgSwapResponse",
		"/marketplace.marketplace.v1.MsgCreateEscrowResponse",
		"/marketplace.vault.v1.MsgSetupVaultResponse",
		"/marketplace.governance.v1.MsgSubmitProposalResponse",
		"/marketplace.governance.v1.MsgSlashValidatorResponse",
		"/marketplace.crosschain.v1.MsgInitiateBridgeTransferResponse",
		"/marketplace.wasmbridge.v1.MsgExecuteActionResponse",
	} {
		msg, err := registry.Resolve(url)
		require.NoError(t, err, url)
		require.NotNil(t, msg, url)
	}
}

func TestRequestTypesRemainRegistered(t *testing.T) {
	// RegisterMsgServiceDesc re-registers request types after the explicit
	// RegisterImplementations; same concrete types, so it must not panic and
	// must not drop any request URL.
	registry := types.NewInterfaceRegistry()
	registerAllCustomModules(registry)

	for _, url := range []string{
		"/marketplace.wasm.types.v1.MsgStoreCode",
		"/marketplace.dex.v1.MsgSwap",
		"/marketplace.marketplace.v1.MsgCreateEscrow",
		"/marketplace.vault.v1.MsgSetupVault",
		"/marketplace.governance.v1.MsgSubmitProposal",
		"/marketplace.crosschain.v1.MsgInitiateBridgeTransfer",
		"/marketplace.wasmbridge.v1.MsgExecuteAction",
	} {
		msg, err := registry.Resolve(url)
		require.NoError(t, err, url)
		require.NotNil(t, msg, url)
	}
}

func TestWasmResponseMarshalsThroughGatewayResolver(t *testing.T) {
	registry := types.NewInterfaceRegistry()
	wasmtypes.RegisterInterfaces(registry)

	anyResp, err := types.NewAnyWithValue(&wasmtypes.MsgStoreCodeResponse{CodeId: 7})
	require.NoError(t, err)
	txMsgData := &sdk.TxMsgData{MsgResponses: []*types.Any{anyResp}}

	marshaler := jsonpb.Marshaler{OrigName: true, AnyResolver: registry}
	out, err := marshaler.MarshalToString(txMsgData)
	require.NoError(t, err)
	require.True(t, strings.Contains(out, `"@type":"/marketplace.wasm.types.v1.MsgStoreCodeResponse"`), out)
}

func TestWasmResponseMarshalFailsWithoutRegistration(t *testing.T) {
	// The negative canary: a bare registry (no RegisterInterfaces) must fail
	// exactly the way the live node did before the fix, so the other tests
	// cannot pass vacuously.
	registry := types.NewInterfaceRegistry()

	anyResp, err := types.NewAnyWithValue(&wasmtypes.MsgStoreCodeResponse{CodeId: 7})
	require.NoError(t, err)
	txMsgData := &sdk.TxMsgData{MsgResponses: []*types.Any{anyResp}}

	marshaler := jsonpb.Marshaler{OrigName: true, AnyResolver: registry}
	_, err = marshaler.MarshalToString(txMsgData)
	require.Error(t, err)
	require.True(t, strings.Contains(err.Error(), "unable to resolve type URL"), err.Error())
}

func TestAllCustomModuleResponsesImplementMsgResponse(t *testing.T) {
	registry := types.NewInterfaceRegistry()
	registerAllCustomModules(registry)

	impls := registry.ListImplementations(msgResponseInterface)
	require.NotEmpty(t, impls)

	for _, iface := range impls {
		msg, err := registry.Resolve(iface)
		require.NoError(t, err, iface)
		require.NotNil(t, msg, iface)
	}
}
