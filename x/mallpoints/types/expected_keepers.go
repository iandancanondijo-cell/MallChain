package types

import (
	"context"

	sdk "github.com/cosmos/cosmos-sdk/types"
	authkeeper "github.com/cosmos/cosmos-sdk/x/auth/keeper"
)

// AuthKeeper is the concrete auth keeper type from the SDK used for wiring.
type AuthKeeper = authkeeper.AccountKeeper

// BankKeeper defines the expected interface for the Bank module.
type BankKeeper interface {
	SpendableCoins(context.Context, sdk.AccAddress) sdk.Coins
	// Methods imported from bank should be defined here
}

// ParamSubspace defines the expected Subspace interface for parameters.
type ParamSubspace interface {
	Get(context.Context, []byte, interface{})
	Set(context.Context, []byte, interface{})
}

// BadgeKeeper defines the expected interface for the Badge module.
type BadgeKeeper interface {
	HasUserBadge(ctx context.Context, address string) bool
}

// MlcoinKeeper defines the expected interface for the Mlcoin module.
type MlcoinKeeper interface {
	// MintToWalletAs is the only mint entry point x/mallpoints uses. The
	// category names the activity that caused the issuance — the Mallpoints
	// conversion passes "convert" — so mlcoin's per-activity position ledger
	// (x/mlcoin/keeper/activity_position.go) can show emissions BY activity
	// instead of a single monthly counter that resets. Plain MintToWallet is
	// deliberately not in this interface: an unattributed mint is exactly the
	// gap that made the two sides of the economy drift apart.
	MintToWalletAs(ctx context.Context, address string, amount uint64, category string) error
	WithMintingEnabled(ctx context.Context, fn func() error) error
	// ConversionWindowOpen asks mlcoin whether the conversion window is open
	// right now, from the verdict its EndBlocker tick publishes.
	//
	// This is the cross-module call the conversion-window TODO left behind in
	// x/mlcoin/keeper/end_blocker.go: mlcoin computed the dates, stored only a
	// prose label, and x/mallpoints re-derived the same calendar from its own
	// params copy. mlcoin is the module that runs the tick, so it now publishes
	// the answer and mallpoints asks. published=false means no verdict exists
	// yet (the tick has not run), and the caller must fall back to its own
	// schedule rather than treat silence as a refusal.
	ConversionWindowOpen(ctx context.Context, hasBadge bool) (open bool, reason string, published bool)
	// GetConversionRatio returns the single source of truth for the
	// Mallpoints (MLPTS) -> Mallcoin (MLCNS) conversion ratio used by
	// MsgConvertMallpoints on both sides of the API/chain boundary.
	// Returns (mlptsPerMlcnsFixedPoint, scale) so callers compute:
	//   mlcnsAmount = (pointsAmount * mlptsPerMlcnsFixedPoint) / scale
	// Defaults are (3_200_000, 1_000_000) = 3.2 MLCNS per 1 MLPTS.
	GetConversionRatio(ctx context.Context) (mlptsPerMlcns uint64, scale uint64)
	// GetConversionRateBounds returns the min and max allowed conversion rates
	// (fixed-point, 6 decimals) for dynamic rate validation.
	GetConversionRateBounds(ctx context.Context) (minRate uint64, maxRate uint64)
}
