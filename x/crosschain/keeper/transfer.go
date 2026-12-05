package keeper

import (
	"context"
	"errors"
	"fmt"

	"cosmossdk.io/collections"
	"cosmossdk.io/math"
	sdk "github.com/cosmos/cosmos-sdk/types"

	"marketplace/x/crosschain/types"
)

// InitiateBridgeTransfer validates the complete outbound path before moving
// funds. Once escrowed, the funds belong to ICS-20 custody; any later error
// aborts the transaction and relies on the SDK cache rollback rather than a
// manual refund from the shared module account.
func (k Keeper) InitiateBridgeTransfer(ctx sdk.Context, msg *types.MsgInitiateBridgeTransfer) (uint64, error) {
	params, err := k.GetParams(ctx)
	if err != nil {
		return 0, err
	}
	if err := k.validateDestinationChain(params, msg.DestinationChain); err != nil {
		return 0, err
	}
	if err := k.validateTransferAmount(params, msg.Amount); err != nil {
		return 0, err
	}
	if msg.Recipient == "" {
		return 0, types.ErrInvalidTransfer
	}

	senderAddr, err := sdk.AccAddressFromBech32(msg.Sender)
	if err != nil {
		return 0, fmt.Errorf("%w: invalid sender: %v", types.ErrInvalidTransfer, err)
	}

	bridgeState, err := k.GetBridgeState(ctx)
	if err != nil {
		return 0, err
	}
	if uint64(len(bridgeState.PendingTransfers)) >= types.MaxPendingTransfers {
		return 0, fmt.Errorf("maximum pending bridge transfers reached (%d)", types.MaxPendingTransfers)
	}
	if bridgeState.NextTransferId == 0 {
		bridgeState.NextTransferId = 1
	}
	if bridgeState.NextTransferId == ^uint64(0) {
		return 0, fmt.Errorf("%w: transfer id space exhausted", types.ErrInvalidTransfer)
	}
	exists, err := k.BridgeTransfers.Has(ctx, bridgeState.NextTransferId)
	if err != nil {
		return 0, err
	}
	if exists {
		return 0, fmt.Errorf("%w: next transfer id %d already exists", types.ErrInvalidTransfer, bridgeState.NextTransferId)
	}

	route, err := k.GetChainRoute(ctx, msg.DestinationChain)
	if err != nil {
		if errors.Is(err, collections.ErrNotFound) {
			return 0, invalidRoute("no validated route for destination %q", msg.DestinationChain)
		}
		return 0, err
	}
	if err := k.validateChainRoute(ctx, route); err != nil {
		return 0, err
	}

	amount := msg.Amount
	transferID := bridgeState.NextTransferId
	transfer := types.BridgeTransfer{
		Id:               transferID,
		Sender:           msg.Sender,
		Recipient:        msg.Recipient,
		Amount:           &amount,
		SourceChain:      "marketplace",
		DestinationChain: msg.DestinationChain,
		AssetDenom:       msg.Amount.Denom,
		Status:           BridgeTransferStatus_PENDING,
		Timestamp:        uint64(ctx.BlockTime().Unix()),
	}

	if err := k.bankKeeper.SendCoinsFromAccountToModule(ctx, senderAddr, types.ModuleName, sdk.NewCoins(amount)); err != nil {
		return 0, err
	}
	if err := k.BridgeTransfers.Set(ctx, transferID, transfer); err != nil {
		return 0, err
	}

	bridgeState.NextTransferId++
	transferCopy := transfer
	bridgeState.PendingTransfers = append(bridgeState.PendingTransfers, &transferCopy)
	if err := k.BridgeState.Set(ctx, bridgeState); err != nil {
		return 0, err
	}

	if err := k.sendOutboundIBCTransfer(ctx, transfer, transferID, route); err != nil {
		return 0, fmt.Errorf("send ICS-20 transfer: %w", err)
	}

	return transferID, nil
}

// CompleteBridgeTransfer is permanently disabled. A local packet commitment
// proves sending, not destination delivery, and must never release funds.
func (k Keeper) CompleteBridgeTransfer(_ sdk.Context, _ *types.MsgCompleteBridgeTransfer) error {
	return types.ErrManualCompletionDisabled
}

// validateDestinationChain checks if the destination chain is supported.
func (k Keeper) validateDestinationChain(params types.Params, destinationChain string) error {
	for _, chain := range params.SupportedChains {
		if chain == destinationChain {
			return nil
		}
	}
	return types.ErrInvalidChain
}

// validateTransferAmount checks coin validity and configured bounds. A zero
// maximum means no upper bound; a zero amount is always invalid.
func (k Keeper) validateTransferAmount(params types.Params, amount sdk.Coin) error {
	if !amount.IsValid() || !amount.Amount.IsPositive() {
		return types.ErrInvalidAmount
	}
	if amount.Amount.LT(math.NewIntFromUint64(params.MinTransferAmount)) {
		return types.ErrInvalidAmount
	}
	if params.MaxTransferAmount != 0 && amount.Amount.GT(math.NewIntFromUint64(params.MaxTransferAmount)) {
		return types.ErrInvalidAmount
	}
	return nil
}

func (k Keeper) PruneOldTransfers(ctx context.Context, maxToKeep uint64) (uint64, error) {
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	state, err := k.GetBridgeState(sdkCtx)
	if err != nil {
		return 0, err
	}

	completed := state.CompletedTransfers
	if uint64(len(completed)) <= maxToKeep {
		return 0, nil
	}

	pruneCount := uint64(len(completed)) - maxToKeep
	state.CompletedTransfers = completed[pruneCount:]

	if err := k.SetBridgeState(sdkCtx, state); err != nil {
		return 0, err
	}

	return pruneCount, nil
}
