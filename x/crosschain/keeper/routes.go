package keeper

import (
	"context"
	"fmt"

	sdk "github.com/cosmos/cosmos-sdk/types"
	ibctransfertypes "github.com/cosmos/ibc-go/v10/modules/apps/transfer/types"
	connectiontypes "github.com/cosmos/ibc-go/v10/modules/core/03-connection/types"
	channeltypes "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"
	ibcexported "github.com/cosmos/ibc-go/v10/modules/core/exported"

	"marketplace/x/crosschain/types"
)

func invalidRoute(format string, args ...any) error {
	return fmt.Errorf("%w: %s", types.ErrInvalidRoute, fmt.Sprintf(format, args...))
}

// validateChainRoute checks every route field against live IBC state. A route
// is never accepted from configuration alone.
func (k Keeper) validateChainRoute(ctx sdk.Context, route types.ChainRoute) error {
	if k.ibcChannelKeeper == nil || k.ibcClientKeeper == nil {
		return invalidRoute("IBC keepers are unavailable")
	}
	if route.ChainID == "" || route.ChannelID == "" || route.ConnectionID == "" ||
		route.ClientID == "" || route.CounterpartyPortID == "" || route.CounterpartyChannelID == "" {
		return invalidRoute("all route binding fields are required")
	}
	if route.PortID != types.DefaultPortID || route.CounterpartyPortID != types.DefaultPortID {
		return invalidRoute("only the %q ICS-20 port is supported", types.DefaultPortID)
	}

	channel, found := k.ibcChannelKeeper.GetChannel(ctx, route.PortID, route.ChannelID)
	if !found {
		return invalidRoute("channel %s/%s does not exist", route.PortID, route.ChannelID)
	}
	if channel.State != channeltypes.OPEN {
		return invalidRoute("channel %s is not open", route.ChannelID)
	}
	if channel.Ordering != channeltypes.UNORDERED {
		return invalidRoute("channel %s is not unordered", route.ChannelID)
	}
	if channel.Version != ibctransfertypes.V1 {
		return invalidRoute("channel %s uses version %q, want %q", route.ChannelID, channel.Version, ibctransfertypes.V1)
	}
	if len(channel.ConnectionHops) != 1 || channel.ConnectionHops[0] != route.ConnectionID {
		return invalidRoute("channel connection hops do not match connection %s", route.ConnectionID)
	}
	if channel.Counterparty.PortId != route.CounterpartyPortID || channel.Counterparty.ChannelId != route.CounterpartyChannelID {
		return invalidRoute("channel counterparty does not match the configured remote endpoint")
	}

	connection, err := k.ibcChannelKeeper.GetConnection(ctx, route.ConnectionID)
	if err != nil {
		return invalidRoute("connection %s is unavailable: %v", route.ConnectionID, err)
	}
	if connection.State != connectiontypes.OPEN {
		return invalidRoute("connection %s is not open", route.ConnectionID)
	}
	if connection.ClientId != route.ClientID {
		return invalidRoute("connection client %s does not match configured client %s", connection.ClientId, route.ClientID)
	}

	clientID, clientState, err := k.ibcChannelKeeper.GetChannelClientState(ctx, route.PortID, route.ChannelID)
	if err != nil {
		return invalidRoute("channel client state is unavailable: %v", err)
	}
	if clientID != route.ClientID {
		return invalidRoute("channel client %s does not match configured client %s", clientID, route.ClientID)
	}
	if clientState == nil || clientState.ClientType() != ibcexported.Tendermint {
		return invalidRoute("client %s is not a Tendermint client", route.ClientID)
	}
	tendermintState, ok := clientState.(interface{ GetChainID() string })
	if !ok || tendermintState.GetChainID() != route.ChainID {
		return invalidRoute("client chain ID does not match %q", route.ChainID)
	}
	if status := k.ibcClientKeeper.GetClientStatus(ctx, route.ClientID); status != ibcexported.Active {
		return invalidRoute("client %s is not active", route.ClientID)
	}

	return nil
}

// SetChainRoute validates and persists a route. Authorization is enforced by
// MsgSetChainRoute in the message server.
func (k Keeper) SetChainRoute(ctx context.Context, chain string, route types.ChainRoute) error {
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	if chain == "" {
		return invalidRoute("destination chain is empty")
	}
	params, err := k.GetParams(sdkCtx)
	if err != nil {
		return err
	}
	if err := k.validateDestinationChain(params, chain); err != nil {
		return err
	}
	if err := k.validateChainRoute(sdkCtx, route); err != nil {
		return err
	}
	return k.ChainRoutes.Set(sdkCtx, chain, route)
}

func (k Keeper) GetChainRoute(ctx context.Context, chain string) (types.ChainRoute, error) {
	return k.ChainRoutes.Get(ctx, chain)
}
