package keeper_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"marketplace/x/mlcoin/keeper"
	"marketplace/x/mlcoin/types"
)

func TestNormalizePricingStateRollsBackStagedQuoteOnLaterFailure(t *testing.T) {
	k, ctx, storeKey := keeperWithDepsAndStore(t)
	ctx = ctx.WithBlockHeight(82100)
	require.NoError(t, k.MarketPrice.Set(ctx, types.MarketPrice{
		BuyPrice:         11,
		SellPrice:        10,
		TotalBuyVolume:   123,
		TotalSellVolume:  45,
		LastUpdateHeight: 82100,
	}))
	require.NoError(t, k.ActivityMetrics.Set(ctx, types.ActivityMetrics{
		TotalTransactions: 70,
		TotalVolume:       19_944_190_451,
		ActiveUsers:       140,
		EngagementScore:   514,
		LastResetHeight:   40_000,
		CurrentPeriod:     "daily",
	}))

	// Intervals uses a JSON codec at this raw collections key. Corrupt it in
	// the parent store so normalization stages the quote write and then fails
	// on the next read. Nothing from the cached context may reach parent state.
	ctx.KVStore(storeKey).Set([]byte("p_mlcoin_intervals"), []byte("{"))

	err := k.NormalizePricingState(ctx)
	require.Error(t, err)

	market, getErr := k.MarketPrice.Get(ctx)
	require.NoError(t, getErr)
	require.Equal(t, uint64(11), market.BuyPrice, "staged quote write must roll back")
	require.Equal(t, uint64(10), market.SellPrice, "staged quote write must roll back")

	metrics, getErr := k.ActivityMetrics.Get(ctx)
	require.NoError(t, getErr)
	require.Equal(t, uint64(70), metrics.TotalTransactions, "later failure must not clear activity")
	require.Equal(t, uint64(19_944_190_451), metrics.TotalVolume)
}

func TestNormalizePricingStateRepairsLegacyStateIdempotently(t *testing.T) {
	k, ctx := keeperWithDeps(t)
	ctx = ctx.WithBlockHeight(82100)
	require.NoError(t, k.SetModuleIntervals(ctx, pricingTestIntervals(0)))
	require.NoError(t, k.MarketPrice.Set(ctx, types.MarketPrice{
		BuyPrice:         11,
		SellPrice:        10,
		TotalBuyVolume:   123,
		TotalSellVolume:  45,
		LastUpdateHeight: 82100,
	}))
	require.NoError(t, k.ActivityMetrics.Set(ctx, types.ActivityMetrics{
		TotalTransactions: 70,
		TotalVolume:       19_944_190_451,
		ActiveUsers:       140,
		EngagementScore:   514,
		LastResetHeight:   40_000,
		CurrentPeriod:     "daily",
	}))

	for i := 0; i < 2; i++ {
		require.NoError(t, k.NormalizePricingState(ctx))

		market, err := k.MarketPrice.Get(ctx)
		require.NoError(t, err)
		require.Equal(t, uint64(62), market.BuyPrice)
		require.Equal(t, uint64(58), market.SellPrice)
		require.Equal(t, uint64(123), market.TotalBuyVolume)
		require.Equal(t, uint64(45), market.TotalSellVolume)
		require.Equal(t, uint64(82100), market.LastUpdateHeight, "normalization is not a trade")

		intervals, err := k.Intervals.Get(ctx)
		require.NoError(t, err)
		require.Equal(t, types.ActivityWindowVersionWindowed, intervals.ActivityWindowVersion)

		metrics, err := k.ActivityMetrics.Get(ctx)
		require.NoError(t, err)
		require.Zero(t, metrics.TotalTransactions)
		require.Zero(t, metrics.TotalVolume)
		require.Zero(t, metrics.ActiveUsers)
		require.Zero(t, metrics.EngagementScore)
		require.Equal(t, uint64(82100), metrics.LastResetHeight)
		require.Equal(t, "daily", metrics.CurrentPeriod)

		cursor, err := k.PricingActivityCursor.Get(ctx)
		require.NoError(t, err)
		require.Equal(t, keeper.PricingActivityCursor{Initialized: true}, cursor)
	}
}
