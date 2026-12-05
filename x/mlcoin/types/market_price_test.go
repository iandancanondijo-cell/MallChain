package types_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"marketplace/x/mlcoin/types"
)

func TestMarketPriceCanonicalBand(t *testing.T) {
	require.Equal(t, types.MarketPrice{BuyPrice: 62, SellPrice: 58}, types.InitialMarketPrice())
	require.Equal(t, uint64(62), types.InitialBuyPriceCents)
	require.Equal(t, uint64(58), types.InitialSellPriceCents)
	require.Equal(t, uint64(93), types.MaxBuyPriceCents)
	require.Equal(t, uint64(87), types.MaxSellPriceCents)
}

func TestNormalizeMarketPriceClampsWithoutLosingMetadata(t *testing.T) {
	legacy := types.MarketPrice{
		BuyPrice:         13,
		SellPrice:        12,
		TotalBuyVolume:   1234,
		TotalSellVolume:  567,
		LastUpdateHeight: 82000,
	}
	normalized := types.NormalizeMarketPrice(legacy)
	require.Equal(t, uint64(62), normalized.BuyPrice)
	require.Equal(t, uint64(58), normalized.SellPrice)
	require.Equal(t, legacy.TotalBuyVolume, normalized.TotalBuyVolume)
	require.Equal(t, legacy.TotalSellVolume, normalized.TotalSellVolume)
	require.Equal(t, legacy.LastUpdateHeight, normalized.LastUpdateHeight)
	require.True(t, types.MarketPriceInBand(normalized))

	overshoot := types.NormalizeMarketPrice(types.MarketPrice{BuyPrice: 150, SellPrice: 160})
	require.Equal(t, uint64(93), overshoot.BuyPrice)
	require.Equal(t, uint64(87), overshoot.SellPrice)
}

func TestMarketPriceValidateRejectsQuotesOutsideBand(t *testing.T) {
	require.NoError(t, (types.MarketPrice{BuyPrice: 62, SellPrice: 58}).Validate())
	require.NoError(t, (types.MarketPrice{BuyPrice: 93, SellPrice: 87}).Validate())
	require.Error(t, (types.MarketPrice{BuyPrice: 61, SellPrice: 58}).Validate())
	require.Error(t, (types.MarketPrice{BuyPrice: 62, SellPrice: 57}).Validate())
	require.Error(t, (types.MarketPrice{BuyPrice: 94, SellPrice: 87}).Validate())
	require.Error(t, (types.MarketPrice{BuyPrice: 93, SellPrice: 88}).Validate())
}
