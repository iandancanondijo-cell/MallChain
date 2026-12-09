package keeper_test

import (
	"testing"

	"marketplace/x/mlcoin/types"

	"github.com/stretchr/testify/require"
)

func TestGenesis(t *testing.T) {
	genesisState := types.GenesisState{
		Params:           types.DefaultParams(),
		WalletBalanceMap: []types.WalletBalance{{Index: "0"}, {Index: "1"}}, EmissionState: &types.EmissionState{TotalSupply: 55,
			Circulating:  14,
			MonthlyCap:   100,
			DailyLimit:   66,
			CurrentMonth: 50,
			CurrentDay:   4,
		},
		FeesAccumulated: types.FeesAccumulated{
			TransactionFees:      100,
			TradingFees:          50,
			ConversionFees:       25,
			LastDistributionTime: 123456,
		},
	}

	f := initFixture(t)
	err := f.keeper.InitGenesis(f.ctx, genesisState)
	require.NoError(t, err)
	got, err := f.keeper.ExportGenesis(f.ctx)
	require.NoError(t, err)
	require.NotNil(t, got)

	require.EqualExportedValues(t, genesisState.Params, got.Params)
	// ExportGenesis backfills a blank Address/Index from the store key (the key IS
	// the wallet address) so a later InitGenesis can't collapse wallets onto one
	// key — so the round trip preserves the keys, not the blank input fields.
	require.Len(t, got.WalletBalanceMap, len(genesisState.WalletBalanceMap))
	for i, wallet := range got.WalletBalanceMap {
		require.Equal(t, genesisState.WalletBalanceMap[i].Index, wallet.Index)
		require.Equal(t, genesisState.WalletBalanceMap[i].Index, wallet.Address)
	}
	require.EqualExportedValues(t, genesisState.EmissionState, got.EmissionState)
	require.EqualExportedValues(t, genesisState.FeesAccumulated, got.FeesAccumulated)
}
