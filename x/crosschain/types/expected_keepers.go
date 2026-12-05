package types

import (
	"context"

	sdk "github.com/cosmos/cosmos-sdk/types"
	ibctransfertypes "github.com/cosmos/ibc-go/v10/modules/apps/transfer/types"
	connectiontypes "github.com/cosmos/ibc-go/v10/modules/core/03-connection/types"
	channeltypes "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"
	ibcexported "github.com/cosmos/ibc-go/v10/modules/core/exported"
)

// BankKeeper defines the expected interface needed to escrow and refund funds.
type BankKeeper interface {
	SpendableCoins(ctx context.Context, addr sdk.AccAddress) sdk.Coins
	SendCoinsFromAccountToModule(ctx context.Context, senderAddr sdk.AccAddress, recipientModule string, amt sdk.Coins) error
	SendCoinsFromModuleToAccount(ctx context.Context, module string, recipient sdk.AccAddress, amt sdk.Coins) error
}

// IBCTransferKeeper defines the expected ICS-20 transfer surface.
type IBCTransferKeeper interface {
	TokenFromCoin(ctx sdk.Context, coin sdk.Coin) (ibctransfertypes.Token, error)
	Transfer(ctx context.Context, msg *ibctransfertypes.MsgTransfer) (*ibctransfertypes.MsgTransferResponse, error)
}

// IBCChannelKeeper exposes the live channel and connection state used to
// validate routes. GetChannelClientState must only be called after checking
// that the channel has exactly one connection hop.
type IBCChannelKeeper interface {
	GetChannel(ctx sdk.Context, portID, channelID string) (channeltypes.Channel, bool)
	GetConnection(ctx sdk.Context, connectionID string) (connectiontypes.ConnectionEnd, error)
	GetChannelClientState(ctx sdk.Context, portID, channelID string) (string, ibcexported.ClientState, error)
	GetPacketCommitment(ctx sdk.Context, portID, channelID string, sequence uint64) []byte
}

// IBCClientKeeper exposes light-client status for route validation.
type IBCClientKeeper interface {
	GetClientStatus(ctx sdk.Context, clientID string) ibcexported.Status
}
