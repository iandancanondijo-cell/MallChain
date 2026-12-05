package keeper

import (
	"context"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

// maxCompletedTransfersToKeep bounds finalized history so it cannot grow
// without limit over the chain's lifetime.
const maxCompletedTransfersToKeep = 10000

// EndBlocker prunes finalized bridge history. Packet timeouts are owned by
// ICS-20 and authenticated callbacks; local block height never releases funds.
func (k Keeper) EndBlocker(ctx context.Context) error {
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	if _, err := k.PruneOldTransfers(sdkCtx, maxCompletedTransfersToKeep); err != nil {
		sdkCtx.Logger().Error("failed to prune finalized bridge transfers", "error", err)
		return err
	}
	return nil
}
