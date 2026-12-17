package types

import (
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/msgservice"
)

// RegisterCodec registers the necessary x/wasm interfaces and concrete types on the provided LegacyAmino codec.
func RegisterCodec(cdc *codec.LegacyAmino) {
	cdc.RegisterConcrete(&MsgStoreCode{}, "wasm/StoreCode", nil)
	cdc.RegisterConcrete(&MsgInstantiateContract{}, "wasm/InstantiateContract", nil)
	cdc.RegisterConcrete(&MsgExecuteContract{}, "wasm/ExecuteContract", nil)
	cdc.RegisterConcrete(&MsgUpdateParams{}, "wasm/UpdateParams", nil)
}

// RegisterInterfaces registers interfaces and implementations of the wasm module.
func RegisterInterfaces(registry codectypes.InterfaceRegistry) {
	registry.RegisterImplementations((*sdk.Msg)(nil),
		&MsgStoreCode{},
		&MsgInstantiateContract{},
		&MsgExecuteContract{},
		&MsgUpdateParams{},
	)
	// Without this the REST gateway's AnyResolver (server/api/server.go wires
	// the interface registry into its JSONPb) cannot marshal the module's own
	// response types: a simulate of any Msg here executed fine on the node and
	// then died at "unable to resolve type URL ...MsgStoreCodeResponse".
	msgservice.RegisterMsgServiceDesc(registry, &_Msg_serviceDesc)
}
