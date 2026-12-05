package app

import (
	"testing"

	"cosmossdk.io/log"
	dbm "github.com/cosmos/cosmos-db"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/module"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	"github.com/stretchr/testify/require"

	crosschainmoduletypes "marketplace/x/crosschain/types"
	mlcoinkeeper "marketplace/x/mlcoin/keeper"
	mlcointypes "marketplace/x/mlcoin/types"
)

// Locks in that setupUpgradeHandlers actually registers the template
// handler on the app's real UpgradeKeeper — before this, no
// SetUpgradeHandler call existed anywhere, so any governance-approved
// software-upgrade plan would halt the node at its target height with
// "UPGRADE ... NEEDED" and no handler able to run, since x/upgrade refuses
// to apply a plan with no matching handler registered.
func TestUpgradeHandlerIsRegistered(t *testing.T) {
	testApp := New(log.NewNopLogger(), dbm.NewMemDB(), nil, true, stubAppOptions{})
	require.NotNil(t, testApp)

	require.True(t, testApp.UpgradeKeeper.HasHandler(upgradeNameV2),
		"expected an upgrade handler registered for plan %q", upgradeNameV2)
	require.True(t, testApp.UpgradeKeeper.HasHandler(upgradeNameCrosschainICS20),
		"expected the prepared crosschain upgrade handler to be registered")
	require.False(t, testApp.UpgradeKeeper.HasHandler("some-plan-that-was-never-registered"))
}

func TestEnsureCrosschainModuleAccountCreatesMissingAccount(t *testing.T) {
	testApp := New(log.NewNopLogger(), dbm.NewMemDB(), nil, true, stubAppOptions{})
	ctx := testApp.NewContext(true)
	address := testApp.AuthKeeper.GetModuleAddress(crosschainmoduletypes.ModuleName)
	require.False(t, address.Empty())

	// Reproduce the live v1 state: auth creates module accounts lazily, and
	// crosschain has never needed one until the new ICS-20 custody path.
	require.Nil(t, testApp.AuthKeeper.GetAccount(ctx, address))

	require.NoError(t, testApp.ensureCrosschainModuleAccount(ctx))
	require.NoError(t, testApp.ensureCrosschainModuleAccount(ctx), "account preparation must be idempotent")
	account := testApp.AuthKeeper.GetAccount(ctx, address)
	moduleAccount, ok := account.(sdk.ModuleAccountI)
	require.True(t, ok)
	require.Equal(t, crosschainmoduletypes.ModuleName, moduleAccount.GetName())
	require.Empty(t, moduleAccount.GetPermissions())
}

func TestEnsureCrosschainModuleAccountRejectsAddressCollision(t *testing.T) {
	testApp := New(log.NewNopLogger(), dbm.NewMemDB(), nil, true, stubAppOptions{})
	ctx := testApp.NewContext(true)
	address := testApp.AuthKeeper.GetModuleAddress(crosschainmoduletypes.ModuleName)
	testApp.AuthKeeper.SetAccount(ctx, authtypes.NewBaseAccountWithAddress(address))

	require.ErrorContains(t, testApp.ensureCrosschainModuleAccount(ctx), "other than the crosschain module account")
}

func TestCrosschainV2MigrationIsRegistered(t *testing.T) {
	testApp := New(log.NewNopLogger(), dbm.NewMemDB(), nil, true, stubAppOptions{})
	ctx := testApp.NewContext(true)
	fromVM := crosschainV1VersionMap(testApp)

	updatedVM, err := testApp.ModuleManager.RunMigrations(ctx, testApp.Configurator(), fromVM)
	require.NoError(t, err)
	require.Equal(t, uint64(2), updatedVM[crosschainmoduletypes.ModuleName])
}

func crosschainV1VersionMap(testApp *App) module.VersionMap {
	fromVM := make(module.VersionMap, len(testApp.ModuleManager.Modules))
	for name, appModule := range testApp.ModuleManager.Modules {
		versioned, ok := appModule.(module.HasConsensusVersion)
		if ok {
			fromVM[name] = versioned.ConsensusVersion()
		}
	}
	fromVM[crosschainmoduletypes.ModuleName] = 1
	return fromVM
}

func seedLegacyPricingState(t *testing.T, testApp *App, ctx sdk.Context) {
	t.Helper()
	intervals := mlcointypes.DefaultModuleIntervals()
	intervals.ActivityWindowVersion = 0
	require.NoError(t, testApp.MlcoinKeeper.Intervals.Set(ctx, intervals))
	require.NoError(t, testApp.MlcoinKeeper.MarketPrice.Set(ctx, mlcointypes.MarketPrice{
		BuyPrice:         11,
		SellPrice:        10,
		TotalBuyVolume:   123,
		TotalSellVolume:  45,
		LastUpdateHeight: 82100,
	}))
	require.NoError(t, testApp.MlcoinKeeper.ActivityMetrics.Set(ctx, mlcointypes.ActivityMetrics{
		TotalTransactions: 70,
		TotalVolume:       19_944_190_451,
		ActiveUsers:       140,
		EngagementScore:   514,
		LastResetHeight:   40_000,
		CurrentPeriod:     "daily",
	}))
}

func TestCrosschainUpgradeRepairsLegacyPricingBeforeMigrations(t *testing.T) {
	testApp := New(log.NewNopLogger(), dbm.NewMemDB(), nil, true, stubAppOptions{})
	ctx := testApp.NewContext(true).WithBlockHeight(82100)
	seedLegacyPricingState(t, testApp, ctx)
	legacyTrade := mlcointypes.Trade{
		TxId:        "legacy-trade-1",
		Trader:      "mall1legacytrader",
		TradeType:   "buy",
		MlcnAmount:  100,
		KesAmount:   62,
		Price:       62,
		Timestamp:   1_700_000_000,
		BlockHeight: 82_000,
	}
	require.NoError(t, testApp.MlcoinKeeper.TradeHistory.Set(ctx, legacyTrade.TxId, legacyTrade))

	updatedVM, err := testApp.applyCrosschainICS20Upgrade(
		sdk.WrapSDKContext(ctx),
		crosschainV1VersionMap(testApp),
	)
	require.NoError(t, err)
	require.Equal(t, uint64(2), updatedVM[crosschainmoduletypes.ModuleName])

	market, err := testApp.MlcoinKeeper.MarketPrice.Get(ctx)
	require.NoError(t, err)
	require.Equal(t, uint64(mlcointypes.InitialBuyPriceCents), market.BuyPrice)
	require.Equal(t, uint64(mlcointypes.InitialSellPriceCents), market.SellPrice)
	require.Equal(t, uint64(123), market.TotalBuyVolume, "price repair must preserve volume diagnostics")
	require.Equal(t, uint64(45), market.TotalSellVolume, "price repair must preserve volume diagnostics")
	require.Equal(t, uint64(82100), market.LastUpdateHeight, "price repair is not a trade")

	preservedTrade, err := testApp.MlcoinKeeper.TradeHistory.Get(ctx, legacyTrade.TxId)
	require.NoError(t, err)
	require.Equal(t, legacyTrade, preservedTrade, "price repair must preserve actual trade history")

	intervals, err := testApp.MlcoinKeeper.Intervals.Get(ctx)
	require.NoError(t, err)
	require.Equal(t, mlcointypes.ActivityWindowVersionWindowed, intervals.ActivityWindowVersion)

	metrics, err := testApp.MlcoinKeeper.ActivityMetrics.Get(ctx)
	require.NoError(t, err)
	require.Zero(t, metrics.TotalTransactions)
	require.Zero(t, metrics.TotalVolume)
	require.Zero(t, metrics.ActiveUsers)
	require.Zero(t, metrics.EngagementScore)
	require.Equal(t, uint64(82100), metrics.LastResetHeight)

	cursor, err := testApp.MlcoinKeeper.PricingActivityCursor.Get(ctx)
	require.NoError(t, err)
	require.Equal(t, mlcoinkeeper.PricingActivityCursor{Initialized: true}, cursor)

	address := testApp.AuthKeeper.GetModuleAddress(crosschainmoduletypes.ModuleName)
	account := testApp.AuthKeeper.GetAccount(ctx, address)
	moduleAccount, ok := account.(sdk.ModuleAccountI)
	require.True(t, ok)
	require.Equal(t, crosschainmoduletypes.ModuleName, moduleAccount.GetName())
}

func TestCrosschainUpgradeAccountCollisionLeavesPricingUntouched(t *testing.T) {
	testApp := New(log.NewNopLogger(), dbm.NewMemDB(), nil, true, stubAppOptions{})
	ctx := testApp.NewContext(true).WithBlockHeight(82100)
	address := testApp.AuthKeeper.GetModuleAddress(crosschainmoduletypes.ModuleName)
	testApp.AuthKeeper.SetAccount(ctx, authtypes.NewBaseAccountWithAddress(address))
	seedLegacyPricingState(t, testApp, ctx)

	_, err := testApp.applyCrosschainICS20Upgrade(
		sdk.WrapSDKContext(ctx),
		crosschainV1VersionMap(testApp),
	)
	require.ErrorContains(t, err, "prepare crosschain custody account")

	market, getErr := testApp.MlcoinKeeper.MarketPrice.Get(ctx)
	require.NoError(t, getErr)
	require.Equal(t, uint64(11), market.BuyPrice)
	require.Equal(t, uint64(10), market.SellPrice)

	intervals, getErr := testApp.MlcoinKeeper.Intervals.Get(ctx)
	require.NoError(t, getErr)
	require.Zero(t, intervals.ActivityWindowVersion)

	metrics, getErr := testApp.MlcoinKeeper.ActivityMetrics.Get(ctx)
	require.NoError(t, getErr)
	require.Equal(t, uint64(70), metrics.TotalTransactions)
}

func TestCrosschainUpgradeDoesNotRemountExistingStore(t *testing.T) {
	// The legacy binary already mounts crosschain. An Added entry would reset
	// IAVL's expected initial version and reject the existing store history.
	require.Nil(t, storeUpgradesForUpgrade(upgradeNameCrosschainICS20))
	require.Nil(t, storeUpgradesForUpgrade(upgradeNameV2))
}
