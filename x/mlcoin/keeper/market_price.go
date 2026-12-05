package keeper

import (
	"context"
	"errors"

	"marketplace/x/mlcoin/types"

	"cosmossdk.io/collections"
	sdk "github.com/cosmos/cosmos-sdk/types"
)

// PricingActivityCursor is the activity watermark observed at the previous
// dynamic-pricing tick. It is JSON state inside mlcoin's existing store, so it
// needs no proto or store-layout migration. Without it, a busy window could
// raise the price on every later empty tick merely because its cumulative
// counters remained high.
type PricingActivityCursor struct {
	Initialized       bool   `json:"initialized"`
	TotalTransactions uint64 `json:"total_transactions"`
	TotalVolume       uint64 `json:"total_volume"`
	ActiveUsers       uint64 `json:"active_users"`
}

// getMarketPrice is the read boundary used by trades and pricing. It returns
// the canonical initial quote when unset and clamps legacy/corrupt state in
// memory so no transaction settles against a below-floor price.
func (k Keeper) getMarketPrice(ctx context.Context) (types.MarketPrice, error) {
	market, err := k.MarketPrice.Get(ctx)
	if errors.Is(err, collections.ErrNotFound) {
		return types.InitialMarketPrice(), nil
	}
	if err != nil {
		return types.MarketPrice{}, err
	}
	return types.NormalizeMarketPrice(market), nil
}

// setMarketPrice is the only write boundary for live pricing. Genesis, trades,
// dynamic pricing and upgrades all pass through the same invariant.
func (k Keeper) setMarketPrice(ctx context.Context, market types.MarketPrice) error {
	return k.MarketPrice.Set(ctx, types.NormalizeMarketPrice(market))
}

// NormalizeMarketPrice repairs persisted legacy state idempotently. It does not
// invent activity or change the update height; this is a policy-band correction,
// not a trade.
func (k Keeper) NormalizeMarketPrice(ctx context.Context) (types.MarketPrice, error) {
	market, err := k.getMarketPrice(ctx)
	if err != nil {
		return types.MarketPrice{}, err
	}
	if err := k.setMarketPrice(ctx, market); err != nil {
		return types.MarketPrice{}, err
	}
	return market, nil
}

// NormalizePricingState is the upgrade-time correction for chains that ran the
// old lifetime-counter pricing code. It clamps the quote and starts a clean
// activity window/watermark so stale counters cannot immediately ratchet the
// corrected price upward. Repeated calls at the same height produce the same
// state.
func (k Keeper) NormalizePricingState(ctx context.Context) error {
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	cacheCtx, write := sdkCtx.CacheContext()
	ctx = sdk.WrapSDKContext(cacheCtx)

	if _, err := k.NormalizeMarketPrice(ctx); err != nil {
		return err
	}

	height := uint64(sdkCtx.BlockHeight())
	intervals, err := k.Intervals.Get(ctx)
	if errors.Is(err, collections.ErrNotFound) {
		intervals = types.DefaultModuleIntervals()
	} else if err != nil {
		return err
	}
	intervals.ActivityWindowVersion = types.ActivityWindowVersionWindowed
	if err := k.Intervals.Set(ctx, intervals); err != nil {
		return err
	}

	metrics, err := k.ActivityMetrics.Get(ctx)
	if errors.Is(err, collections.ErrNotFound) {
		metrics = types.ActivityMetrics{CurrentPeriod: "daily"}
	} else if err != nil {
		return err
	}
	if err := k.ActivityMetrics.Set(ctx, zeroActivityWindow(metrics, height)); err != nil {
		return err
	}

	if err := k.PricingActivityCursor.Set(ctx, PricingActivityCursor{Initialized: true}); err != nil {
		return err
	}

	write()
	return nil
}
