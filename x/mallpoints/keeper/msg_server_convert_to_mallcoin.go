package keeper

import (
	"context"
	"fmt"
	"math"
	"strconv"

	"marketplace/x/mallpoints/types"
	mlcointypes "marketplace/x/mlcoin/types"

	errorsmod "cosmossdk.io/errors"
	sdk "github.com/cosmos/cosmos-sdk/types"
)

// ConversionActivityCategory is how this flow names itself in mlcoin's
// per-activity position ledger. It reuses mlcoin's own constant rather than a
// local literal so the two modules cannot drift into recording the same flow
// under two different rows.
const ConversionActivityCategory = mlcointypes.PositionConvert

// safeMulDiv computes (a * b) / c as uint64 with explicit overflow guard on
// the intermediate multiply. Used for ratio-scaled financial conversions
// where client and chain must produce byte-identical results.
func safeMulDiv(a, b, c uint64) (uint64, error) {
	if c == 0 {
		return 0, errorsmod.Wrap(types.ErrInvalidRequest, "safeMulDiv: divisor is zero")
	}
	if b == 0 {
		return 0, nil
	}
	if a > math.MaxUint64/b {
		return 0, errorsmod.Wrap(types.ErrInvalidRequest, "safeMulDiv: arithmetic overflow")
	}
	return (a * b) / c, nil
}

func (k msgServer) ConvertToMallcoin(ctx context.Context, msg *types.MsgConvertToMallcoin) (*types.MsgConvertToMallcoinResponse, error) {
	if _, err := k.addressCodec.StringToBytes(msg.Creator); err != nil {
		return nil, errorsmod.Wrap(err, "invalid creator address")
	}

	// Dynamic conversion rate validation: backend submits a proposed_rate which
	// must fall within the on-chain [min_conversion_rate, max_conversion_rate] bounds.
	// This prevents extreme rates while allowing fiat-pegged dynamic pricing.
	minRate, maxRate := k.mlcoinKeeper.GetConversionRateBounds(ctx)

	if msg.ProposedRate < minRate {
		return nil, errorsmod.Wrapf(
			types.ErrInvalidRequest,
			"proposed_rate %d below minimum bound %d; backend oracle rate too low",
			msg.ProposedRate, minRate,
		)
	}
	if msg.ProposedRate > maxRate {
		return nil, errorsmod.Wrapf(
			types.ErrInvalidRequest,
			"proposed_rate %d above maximum bound %d; backend oracle rate too high",
			msg.ProposedRate, maxRate,
		)
	}

	// Use the backend-proposed rate for conversion calculation.
	// Scale is always 1_000_000 (6 decimal fixed-point).
	scale := uint64(1_000_000)
	mintedAmount, err := safeMulDiv(msg.Amount, msg.ProposedRate, scale)
	if err != nil {
		return nil, errorsmod.Wrap(err, "conversion rate math")
	}
	if mintedAmount == 0 && msg.Amount > 0 {
		return nil, errorsmod.Wrapf(
			types.ErrInvalidRequest,
			"convert amount %d points rounds down to zero coins at rate %d/%d; increase amount",
			msg.Amount, msg.ProposedRate, scale,
		)
	}

	// Check if user has a badge
	hasBadge := k.HasBadge(ctx, msg.Creator)

	// Validate conversion window based on badge status and module params
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	currentTime := sdkCtx.BlockTime()
	dayOfMonth := currentTime.Day()
	monthOfYear := currentTime.Month()

	intervals, err := k.Keeper.GetModuleIntervals(ctx)
	if err != nil {
		return nil, err
	}

	conversionAllowed := false
	closureReason := ""

	if hasBadge {
		conversionAllowed = uint64(dayOfMonth) == intervals.BadgeConversionDay
		closureReason = "badge holders can only convert on configured conversion day"
	} else {
		conversionAllowed = (uint64(monthOfYear) == intervals.NonBadgeConversionMon) && (uint64(dayOfMonth) == intervals.NonBadgeConversionDay)
		closureReason = "non-badge holders can only convert on configured annual conversion date"
	}

	// Cross-module calendar check. x/mlcoin runs the conversion EndBlocker tick
	// and publishes its verdict on the same window (keeper/conversion_window.go
	// in that module); this is the call the "would need a cross-module call"
	// TODO left behind.
	//
	// This module's own check stays authoritative for whether the conversion
	// proceeds — the schedule it enforces is the one its params describe, and
	// switching to a borrowed verdict mid-handler would silently change who can
	// convert depending on another module's tick. What the comparison buys is
	// visibility: when the two disagree, that is a params/tick bug, and it is
	// reported on-chain instead of surfacing later as users being refused on a
	// day the status screen said was open.
	mlcoinOpen, mlcoinReason, mlcoinPublished := k.mlcoinKeeper.ConversionWindowOpen(ctx, hasBadge)
	if mlcoinPublished && mlcoinOpen != conversionAllowed {
		sdkCtx.EventManager().EmitEvent(
			mlcointypes.NewWindowDivergenceEvent(
				msg.Creator, hasBadge, conversionAllowed, mlcoinOpen, mlcoinPublished, mlcoinReason,
			),
		)
	}

	if !conversionAllowed {
		return nil, errorsmod.Wrap(types.ErrConversionWindowClosed, closureReason)
	}

	// Get user's Mallpoints balance
	userPoints, err := k.Keeper.UserPoints.Get(ctx, msg.Creator)
	if err != nil {
		return nil, errorsmod.Wrap(types.ErrUserNotFound, "user has no Mallpoints")
	}

	// Check if user has sufficient Mallpoints
	if userPoints.Points < msg.Amount {
		return nil, errorsmod.Wrap(types.ErrInsufficientPoints, "insufficient Mallpoints balance")
	}

	// Deduct Mallpoints first (treasury double-spend guard).
	userPoints.Points -= msg.Amount
	if err := k.Keeper.UserPoints.Set(ctx, msg.Creator, userPoints); err != nil {
		return nil, err
	}

	// Mint the ratio-scaled amount of Mallcoins. Previously hardcoded 1:1
	// (C4 root cause); now derives from x/mlcoin Params.MlptsPerMlcns.
	//
	// The category argument carries this flow across the module boundary: mlcoin
	// records the mint in its position ledger as "convert", so the emission this
	// conversion caused is attributable on-chain instead of landing in
	// EmittedTotal, which resets monthly.
	err = k.MintToUser(ctx, msg.Creator, mintedAmount, ConversionActivityCategory)
	if err != nil {
		return nil, errorsmod.Wrap(err, fmt.Sprintf("failed to mint %d Mallcoins", mintedAmount))
	}

	sdkCtx.EventManager().EmitEvent(sdk.NewEvent(
		types.EventTypeConvertPoints,
		sdk.NewAttribute(sdk.AttributeKeyModule, types.ModuleName),
		sdk.NewAttribute(types.AttributeKeyUser, msg.Creator),
		sdk.NewAttribute(types.AttributeKeyPoints, strconv.FormatUint(msg.Amount, 10)),
		sdk.NewAttribute(types.AttributeKeyAmount, strconv.FormatUint(mintedAmount, 10)),
		sdk.NewAttribute("proposed_rate", strconv.FormatUint(msg.ProposedRate, 10)),
		sdk.NewAttribute("rate_scale", strconv.FormatUint(scale, 10)),
		sdk.NewAttribute("min_rate", strconv.FormatUint(minRate, 10)),
		sdk.NewAttribute("max_rate", strconv.FormatUint(maxRate, 10)),
	))

	return &types.MsgConvertToMallcoinResponse{}, nil
}
