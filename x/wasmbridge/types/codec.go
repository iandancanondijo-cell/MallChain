package types

import (
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/msgservice"
)

// RegisterCodec registers the necessary x/wasmbridge interfaces and concrete types on the provided LegacyAmino codec.
func RegisterCodec(cdc *codec.LegacyAmino) {
	cdc.RegisterConcrete(&MsgExecuteAction{}, "wasmbridge/ExecuteAction", nil)
}

// RegisterInterfaces registers interfaces and implementations of the wasmbridge module.
func RegisterInterfaces(registry codectypes.InterfaceRegistry) {
	registry.RegisterImplementations((*sdk.Msg)(nil),
		&MsgExecuteAction{},
	)
	// Response types must be registered or the REST gateway's AnyResolver
	// fails marshaling simulate/tx JSON ("unable to resolve type URL ...Response").
	msgservice.RegisterMsgServiceDesc(registry, &_Msg_serviceDesc)
}
