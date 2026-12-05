package ibc

import (
	"errors"
	"fmt"

	sdk "github.com/cosmos/cosmos-sdk/types"
	ibctransfertypes "github.com/cosmos/ibc-go/v10/modules/apps/transfer/types"
	channeltypes "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"
	channeltypesv2 "github.com/cosmos/ibc-go/v10/modules/core/04-channel/v2/types"
	porttypes "github.com/cosmos/ibc-go/v10/modules/core/05-port/types"
	ibcapi "github.com/cosmos/ibc-go/v10/modules/core/api"
	ibcexported "github.com/cosmos/ibc-go/v10/modules/core/exported"

	"marketplace/x/crosschain/keeper"
)

var _ porttypes.IBCModule = IBCModule{}

// IBCModule wraps ICS-20 with fail-closed bridge bookkeeping. Authentication
// happens before token movement and finalization happens after it.
type IBCModule struct {
	keeper keeper.Keeper
	app    porttypes.IBCModule
}

func NewIBCModule(k keeper.Keeper, app porttypes.IBCModule) IBCModule {
	return IBCModule{keeper: k, app: app}
}

// ErrIBCV2Disabled is returned until IBC v2 packets can be bound to the same
// authenticated bridge custody records as ICS-20 v1 packets.
var ErrIBCV2Disabled = errors.New("IBC v2 transfer is disabled until crosschain packet authentication is supported")

// DisabledIBCV2Module fails closed instead of exposing an unwrapped ICS-20 v2
// route that could move tokens outside bridge authorization and accounting.
type DisabledIBCV2Module struct{}

var _ ibcapi.IBCModule = DisabledIBCV2Module{}

func NewDisabledIBCV2Module() DisabledIBCV2Module {
	return DisabledIBCV2Module{}
}

func (DisabledIBCV2Module) OnSendPacket(
	_ sdk.Context,
	_, _ string,
	_ uint64,
	_ channeltypesv2.Payload,
	_ sdk.AccAddress,
) error {
	return ErrIBCV2Disabled
}

func (DisabledIBCV2Module) OnRecvPacket(
	_ sdk.Context,
	_, _ string,
	_ uint64,
	_ channeltypesv2.Payload,
	_ sdk.AccAddress,
) channeltypesv2.RecvPacketResult {
	return channeltypesv2.RecvPacketResult{Status: channeltypesv2.PacketStatus_Failure}
}

func (DisabledIBCV2Module) OnTimeoutPacket(
	_ sdk.Context,
	_, _ string,
	_ uint64,
	_ channeltypesv2.Payload,
	_ sdk.AccAddress,
) error {
	return ErrIBCV2Disabled
}

func (DisabledIBCV2Module) OnAcknowledgementPacket(
	_ sdk.Context,
	_, _ string,
	_ uint64,
	_ []byte,
	_ channeltypesv2.Payload,
	_ sdk.AccAddress,
) error {
	return ErrIBCV2Disabled
}

func (im IBCModule) OnRecvPacket(
	ctx sdk.Context,
	version string,
	packet channeltypes.Packet,
	relayer sdk.AccAddress,
) ibcexported.Acknowledgement {
	var data ibctransfertypes.FungibleTokenPacketData
	if err := ibctransfertypes.ModuleCdc.UnmarshalJSON(packet.GetData(), &data); err == nil {
		if err := im.keeper.HandleInboundIBCTransfer(ctx, packet, data); err != nil {
			return channeltypes.NewErrorAcknowledgement(fmt.Errorf("crosschain inbound bookkeeping failed: %w", err))
		}
	}
	return im.app.OnRecvPacket(ctx, version, packet, relayer)
}

func (im IBCModule) OnAcknowledgementPacket(ctx sdk.Context, version string, packet channeltypes.Packet, acknowledgement []byte, relayer sdk.AccAddress) error {
	bridgeTransferID, err := im.keeper.AuthenticateOutboundIBCAck(ctx, packet, acknowledgement)
	if err != nil {
		return err
	}
	if err := im.app.OnAcknowledgementPacket(ctx, version, packet, acknowledgement, relayer); err != nil {
		return err
	}
	if bridgeTransferID != 0 {
		return im.keeper.HandleOutboundIBCAck(ctx, packet, acknowledgement)
	}
	return nil
}

func (im IBCModule) OnTimeoutPacket(ctx sdk.Context, version string, packet channeltypes.Packet, relayer sdk.AccAddress) error {
	bridgeTransferID, err := im.keeper.AuthenticateOutboundIBCTimeout(ctx, packet)
	if err != nil {
		return err
	}
	if err := im.app.OnTimeoutPacket(ctx, version, packet, relayer); err != nil {
		return err
	}
	if bridgeTransferID != 0 {
		return im.keeper.HandleOutboundIBCTimeout(ctx, packet)
	}
	return nil
}

func (im IBCModule) OnChanOpenInit(ctx sdk.Context, order channeltypes.Order, connectionHops []string, portID, channelID string, counterparty channeltypes.Counterparty, version string) (string, error) {
	return im.app.OnChanOpenInit(ctx, order, connectionHops, portID, channelID, counterparty, version)
}

func (im IBCModule) OnChanOpenTry(ctx sdk.Context, order channeltypes.Order, connectionHops []string, portID, channelID string, counterparty channeltypes.Counterparty, counterpartyVersion string) (string, error) {
	return im.app.OnChanOpenTry(ctx, order, connectionHops, portID, channelID, counterparty, counterpartyVersion)
}

func (im IBCModule) OnChanOpenAck(ctx sdk.Context, portID, channelID, counterpartyChannelID, counterpartyVersion string) error {
	return im.app.OnChanOpenAck(ctx, portID, channelID, counterpartyChannelID, counterpartyVersion)
}

func (im IBCModule) OnChanOpenConfirm(ctx sdk.Context, portID, channelID string) error {
	return im.app.OnChanOpenConfirm(ctx, portID, channelID)
}

func (im IBCModule) OnChanCloseInit(ctx sdk.Context, portID, channelID string) error {
	return im.app.OnChanCloseInit(ctx, portID, channelID)
}

func (im IBCModule) OnChanCloseConfirm(ctx sdk.Context, portID, channelID string) error {
	return im.app.OnChanCloseConfirm(ctx, portID, channelID)
}
