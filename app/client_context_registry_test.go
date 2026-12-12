package app

import (
	"strings"
	"testing"

	"github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/gogoproto/jsonpb"
	"github.com/stretchr/testify/require"

	wasmtypes "marketplace/x/wasm/types"
)

// The REST gateway's JSONPb resolves Any type URLs against the interface
// registry from NewClientContext (server/api/server.go wires it in), and CLI
// tx encoding uses the same context. NewClientContext's depinject graph never
// runs RegisterModules — that happens on the app's own registry after
// appBuilder.Build() — so the seven hybrid-wired modules must be registered in
// NewClientContext or every simulate of their Msgs dies at response JSON
// marshal with "unable to resolve type URL ...Response".
func TestClientContextRegistryResolvesCustomModuleResponses(t *testing.T) {
	clientCtx, err := NewClientContext()
	require.NoError(t, err)
	registry := clientCtx.InterfaceRegistry

	responseURLs := []string{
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
	}
	for _, url := range responseURLs {
		impl, err := registry.Resolve(url)
		require.NoError(t, err, url)
		require.NotNil(t, impl, url)
	}

	requestURLs := []string{
		"/marketplace.wasm.types.v1.MsgStoreCode",
		"/marketplace.dex.v1.MsgSwap",
		"/marketplace.marketplace.v1.MsgCreateEscrow",
		"/marketplace.vault.v1.MsgSetupVault",
		"/marketplace.governance.v1.MsgSubmitProposal",
		"/marketplace.crosschain.v1.MsgInitiateBridgeTransfer",
		"/marketplace.wasmbridge.v1.MsgExecuteAction",
	}
	for _, url := range requestURLs {
		impl, err := registry.Resolve(url)
		require.NoError(t, err, url)
		require.NotNil(t, impl, url)
	}
}

// Marshals a wasm simulate response payload through the same jsonpb
// configuration the REST gateway uses, proving the exact live failure mode is
// gone rather than just the type being present in the registry.
func TestClientContextRegistryMarshalsWasmResponseLikeGateway(t *testing.T) {
	clientCtx, err := NewClientContext()
	require.NoError(t, err)
	registry := clientCtx.InterfaceRegistry

	anyResp, err := types.NewAnyWithValue(&wasmtypes.MsgStoreCodeResponse{CodeId: 7})
	require.NoError(t, err)
	txMsgData := &sdk.TxMsgData{MsgResponses: []*types.Any{anyResp}}

	marshaler := jsonpb.Marshaler{OrigName: true, AnyResolver: registry}
	out, err := marshaler.MarshalToString(txMsgData)
	require.NoError(t, err)
	require.True(t, strings.Contains(out, `"@type":"/marketplace.wasm.types.v1.MsgStoreCodeResponse"`), out)
}
