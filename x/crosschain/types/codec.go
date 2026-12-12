package types

import (
	"github.com/cosmos/cosmos-sdk/codec"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/msgservice"
)

// RegisterCodec registers the necessary x/crosschain interfaces and concrete types
// on the provided LegacyAmino codec. These types are used for Amino JSON serialization.
func RegisterCodec(cdc *codec.LegacyAmino) {
	cdc.RegisterConcrete(&MsgInitiateBridgeTransfer{}, "crosschain/InitiateBridgeTransfer", nil)
	cdc.RegisterConcrete(&MsgCompleteBridgeTransfer{}, "crosschain/CompleteBridgeTransfer", nil)
	cdc.RegisterConcrete(&MsgUpdateParams{}, "crosschain/UpdateParams", nil)
}

// RegisterInterfaces registers interfaces and implementations of the crosschain module.
func RegisterInterfaces(registry codectypes.InterfaceRegistry) {
	registry.RegisterImplementations((*sdk.Msg)(nil),
		&MsgInitiateBridgeTransfer{},
		&MsgCompleteBridgeTransfer{},
		&MsgUpdateParams{},
	)
	// Response types must be registered or the REST gateway's AnyResolver
	// fails marshaling simulate/tx JSON ("unable to resolve type URL ...Response").
	msgservice.RegisterMsgServiceDesc(registry, &_Msg_serviceDesc)
}

var (
	Amino     = codec.NewLegacyAmino()
	ModuleCdc = codec.NewProtoCodec(codectypes.NewInterfaceRegistry())
)
