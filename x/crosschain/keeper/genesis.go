package keeper

import (
	"context"
	"errors"

	"cosmossdk.io/collections"

	"marketplace/x/crosschain/types"
)

// InitGenesis initializes the module's state from a provided genesis state.
func (k Keeper) InitGenesis(ctx context.Context, genState types.GenesisState) error {
	if err := genState.Validate(); err != nil {
		return err
	}

	if err := k.Params.Set(ctx, genState.Params); err != nil {
		return err
	}

	if err := k.BridgeState.Set(ctx, genState.BridgeState); err != nil {
		return err
	}

	for _, entry := range genState.BridgeTransfers {
		if err := k.BridgeTransfers.Set(ctx, entry.Id, entry.Transfer); err != nil {
			return err
		}
	}

	for _, entry := range genState.ChainRoutes {
		route := types.ChainRoute{
			ChainID:               entry.ChainId,
			ChannelID:             entry.ChannelId,
			PortID:                entry.PortId,
			ConnectionID:          entry.ConnectionId,
			ClientID:              entry.ClientId,
			CounterpartyPortID:    entry.CounterpartyPortId,
			CounterpartyChannelID: entry.CounterpartyChannelId,
		}
		if err := k.ChainRoutes.Set(ctx, entry.Key, route); err != nil {
			return err
		}
	}

	for _, entry := range genState.TransferMeta {
		meta := types.TransferMeta{
			InitHeight:                  entry.InitHeight,
			IBCSequence:                 entry.IbcSequence,
			TimeoutBlocks:               entry.TimeoutBlocks,
			TimeoutTimestamp:            entry.TimeoutTimestamp,
			PortID:                      entry.PortId,
			ChannelID:                   entry.ChannelId,
			Custody:                     entry.Custody,
			ConnectionID:                entry.ConnectionId,
			ClientID:                    entry.ClientId,
			DestinationPortID:           entry.DestinationPortId,
			DestinationChannelID:        entry.DestinationChannelId,
			Sender:                      entry.Sender,
			Receiver:                    entry.Receiver,
			Amount:                      entry.Amount,
			Denom:                       entry.Denom,
			Memo:                        entry.Memo,
			TimeoutHeightRevisionNumber: entry.TimeoutHeightRevisionNumber,
			TimeoutHeightRevisionHeight: entry.TimeoutHeightRevisionHeight,
		}
		if err := k.TransferMeta.Set(ctx, entry.Id, meta); err != nil {
			return err
		}
	}

	return nil
}

// ExportGenesis returns the module's exported genesis.
//
// Like dex, the crosschain module can be present on a chain whose genesis was
// written before it existed, so Params/BridgeState may never have been set.
// Falling back to the genesis defaults keeps `export` usable on that state
// instead of panicking and taking the whole export down.
func (k Keeper) ExportGenesis(ctx context.Context) (*types.GenesisState, error) {
	params, err := k.Params.Get(ctx)
	if errors.Is(err, collections.ErrNotFound) {
		params = types.DefaultGenesisState().Params
	} else if err != nil {
		return nil, err
	}

	bridgeState, err := k.BridgeState.Get(ctx)
	if errors.Is(err, collections.ErrNotFound) {
		bridgeState = types.DefaultGenesisState().BridgeState
	} else if err != nil {
		return nil, err
	}

	var transferEntries []types.BridgeTransferEntry
	if err := k.BridgeTransfers.Walk(ctx, nil, func(key uint64, val types.BridgeTransfer) (bool, error) {
		transferEntries = append(transferEntries, types.BridgeTransferEntry{
			Id:       key,
			Transfer: val,
		})
		return false, nil
	}); err != nil {
		return nil, err
	}

	var routeEntries []types.ChainRouteEntry
	if err := k.ChainRoutes.Walk(ctx, nil, func(key string, val types.ChainRoute) (bool, error) {
		routeEntries = append(routeEntries, types.ChainRouteEntry{
			Key:                   key,
			ChainId:               val.ChainID,
			ChannelId:             val.ChannelID,
			PortId:                val.PortID,
			ConnectionId:          val.ConnectionID,
			ClientId:              val.ClientID,
			CounterpartyPortId:    val.CounterpartyPortID,
			CounterpartyChannelId: val.CounterpartyChannelID,
		})
		return false, nil
	}); err != nil {
		return nil, err
	}

	var metaEntries []types.TransferMetaEntry
	if err := k.TransferMeta.Walk(ctx, nil, func(key uint64, val types.TransferMeta) (bool, error) {
		metaEntries = append(metaEntries, types.TransferMetaEntry{
			Id:                          key,
			InitHeight:                  val.InitHeight,
			IbcSequence:                 val.IBCSequence,
			TimeoutBlocks:               val.TimeoutBlocks,
			TimeoutTimestamp:            val.TimeoutTimestamp,
			PortId:                      val.PortID,
			ChannelId:                   val.ChannelID,
			Custody:                     val.Custody,
			ConnectionId:                val.ConnectionID,
			ClientId:                    val.ClientID,
			DestinationPortId:           val.DestinationPortID,
			DestinationChannelId:        val.DestinationChannelID,
			Sender:                      val.Sender,
			Receiver:                    val.Receiver,
			Amount:                      val.Amount,
			Denom:                       val.Denom,
			Memo:                        val.Memo,
			TimeoutHeightRevisionNumber: val.TimeoutHeightRevisionNumber,
			TimeoutHeightRevisionHeight: val.TimeoutHeightRevisionHeight,
		})
		return false, nil
	}); err != nil {
		return nil, err
	}

	return &types.GenesisState{
		Params:          params,
		BridgeState:     bridgeState,
		BridgeTransfers: transferEntries,
		ChainRoutes:     routeEntries,
		TransferMeta:    metaEntries,
	}, nil
}
