package keeper

import (
	"context"
	"errors"

	"marketplace/x/mlcoin/types"

	"cosmossdk.io/collections"
)

// InitGenesis initializes the module's state from a provided genesis state.
func (k Keeper) InitGenesis(ctx context.Context, genState types.GenesisState) error {
	for _, elem := range genState.WalletBalanceMap {
		if err := k.WalletBalance.Set(ctx, elem.Index, elem); err != nil {
			return err
		}
	}
	// initialize KES balances from genesis
	for _, kb := range genState.KesBalanceMap {
		if err := k.KesBalance.Set(ctx, kb.Address, kb); err != nil {
			return err
		}
	}
	if genState.EmissionState != nil {
		if err := k.EmissionState.Set(ctx, *genState.EmissionState); err != nil {
			return err
		}
	}

	// Initialize FeesAccumulated from genesis or use default
	feesAcc := genState.FeesAccumulated
	if feesAcc.TransactionFees == 0 && feesAcc.TradingFees == 0 && feesAcc.ConversionFees == 0 {
		feesAcc = types.FeesAccumulated{
			TransactionFees:      0,
			TradingFees:          0,
			ConversionFees:       0,
			LastDistributionTime: 0,
		}
	}
	if err := k.FeesAccumulated.Set(ctx, feesAcc); err != nil {
		return err
	}

	// Initialize transactions from genesis
	for _, tx := range genState.TransactionMap {
		if err := k.Transactions.Set(ctx, tx.TxId, tx); err != nil {
			return err
		}
	}

	// Initialize transaction count sequence
	if genState.TransactionCount > 0 {
		if err := k.TransactionCount.Set(ctx, genState.TransactionCount); err != nil {
			return err
		}
	}

	// Initialize market price from genesis through the canonical write boundary.
	market := types.InitialMarketPrice()
	if genState.MarketPrice != nil {
		market = types.NormalizeMarketPrice(*genState.MarketPrice)
	}
	if err := k.setMarketPrice(ctx, market); err != nil {
		return err
	}

	// Initialize trade history from genesis
	for _, trade := range genState.TradeHistory {
		if err := k.TradeHistory.Set(ctx, trade.TxId, trade); err != nil {
			return err
		}
	}

	if err := k.Params.Set(ctx, genState.Params); err != nil {
		return err
	}
	return k.initIntervals(ctx)
}

func (k Keeper) initIntervals(ctx context.Context) error {
	if _, err := k.Intervals.Get(ctx); err == nil {
		return nil
	}
	return k.Intervals.Set(ctx, types.DefaultModuleIntervals())
}

// ExportGenesis returns the module's exported genesis.
func (k Keeper) ExportGenesis(ctx context.Context) (*types.GenesisState, error) {
	var err error

	// start with an empty genesis state so we only export on-chain data
	genesis := &types.GenesisState{}
	genesis.Params, err = k.Params.Get(ctx)
	if errors.Is(err, collections.ErrNotFound) {
		// Params were never written because this module did not exist when the
		// chain's genesis was created; export must still succeed, so fall back
		// to the genesis defaults instead of failing (and panicking) the export.
		genesis.Params = types.DefaultParams()
		err = nil
	}
	if err != nil {
		return nil, err
	}
	if err := k.WalletBalance.Walk(ctx, nil, func(key string, val types.WalletBalance) (stop bool, err error) {
		// InitGenesis re-inserts by elem.Index, so an export that leaves Index
		// blank collapses every wallet onto the same key and destroys the state
		// on restart. Records written through the keeper paths (mint/transfer/
		// staking) never set Index, but their store key IS the bech32 address,
		// so restore both identity fields from the key. Records that came from a
		// genesis which set Index are exported exactly as imported, keeping the
		// InitGenesis/ExportGenesis round-trip faithful.
		if val.Index == "" {
			val.Index = key
			if val.Address == "" {
				val.Address = key
			}
		}
		genesis.WalletBalanceMap = append(genesis.WalletBalanceMap, val)
		return false, nil
	}); err != nil {
		return nil, err
	}
	emissionState, err := k.EmissionState.Get(ctx)
	if err != nil && !errors.Is(err, collections.ErrNotFound) {
		return nil, err
	}
	genesis.EmissionState = &emissionState

	feesAcc, err := k.FeesAccumulated.Get(ctx)
	if err != nil && !errors.Is(err, collections.ErrNotFound) {
		return nil, err
	}
	genesis.FeesAccumulated = feesAcc

	// Export transactions
	if err := k.Transactions.Walk(ctx, nil, func(_ string, val types.Transaction) (stop bool, err error) {
		genesis.TransactionMap = append(genesis.TransactionMap, val)
		return false, nil
	}); err != nil {
		return nil, err
	}

	// Export transaction count sequence (Peek returns next value without incrementing)
	txCount, err := k.TransactionCount.Peek(ctx)
	if err != nil && !errors.Is(err, collections.ErrNotFound) {
		return nil, err
	}
	genesis.TransactionCount = txCount

	// Export the canonical in-band quote, including when legacy state has not
	// yet been normalized by the upgrade handler.
	marketPrice, err := k.getMarketPrice(ctx)
	if err != nil {
		return nil, err
	}
	genesis.MarketPrice = &marketPrice

	// Export KES balances
	if err := k.KesBalance.Walk(ctx, nil, func(_ string, val types.KesBalance) (stop bool, err error) {
		genesis.KesBalanceMap = append(genesis.KesBalanceMap, val)
		return false, nil
	}); err != nil {
		return nil, err
	}

	// Export trade history
	if err := k.TradeHistory.Walk(ctx, nil, func(_ string, val types.Trade) (stop bool, err error) {
		genesis.TradeHistory = append(genesis.TradeHistory, val)
		return false, nil
	}); err != nil {
		return nil, err
	}

	return genesis, nil
}
