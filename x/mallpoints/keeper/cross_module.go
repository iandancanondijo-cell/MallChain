package keeper

import (
	"context"
)

// HasBadge checks if a user has a badge (delegates to badge keeper)
func (k Keeper) HasBadge(ctx context.Context, address string) bool {
	return k.badgeKeeper.HasUserBadge(ctx, address)
}

// MintToUser mints Mallcoins to a user's wallet (delegates to mlcoin keeper).
//
// The category argument is what makes this call cross-module rather than just
// a function pointer: mlcoin records the mint in its per-activity position
// ledger under that category, so a Mallpoints conversion shows up as a
// "convert" emission on-chain instead of disappearing into EmittedTotal (which
// resets every month) and has to be reassembled off-chain. Callers that cannot
// say which activity they are are not accepted — an unattributed mint is the
// exact gap this closes.
func (k Keeper) MintToUser(ctx context.Context, address string, amount uint64, category string) error {
	return k.mlcoinKeeper.WithMintingEnabled(ctx, func() error {
		return k.mlcoinKeeper.MintToWalletAs(ctx, address, amount, category)
	})
}
