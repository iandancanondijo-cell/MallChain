package keeper_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"cosmossdk.io/core/address"
	storetypes "cosmossdk.io/store/types"
	addresscodec "github.com/cosmos/cosmos-sdk/codec/address"
	"github.com/cosmos/cosmos-sdk/runtime"
	"github.com/cosmos/cosmos-sdk/testutil"
	sdk "github.com/cosmos/cosmos-sdk/types"
	moduletestutil "github.com/cosmos/cosmos-sdk/types/module/testutil"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	"github.com/stretchr/testify/require"

	"marketplace/x/mallpoints/keeper"
	module "marketplace/x/mallpoints/module"
	"marketplace/x/mallpoints/types"
	mlkeeper "marketplace/x/mlcoin/keeper"
)

type fixture struct {
	ctx          context.Context
	keeper       keeper.Keeper
	addressCodec address.Codec
}

type mockBadgeKeeper struct{ has bool }

func (m mockBadgeKeeper) HasUserBadge(ctx context.Context, address string) bool { return m.has }

type mockMlcoinKeeper struct{}

// MintToWalletAs matches the real mlcoin keeper's attributed mint entry point:
// the category is the activity that caused the issuance, which is how a
// Mallpoints conversion lands in mlcoin's position ledger as "convert" instead
// of an unattributed mint.
func (m mockMlcoinKeeper) MintToWalletAs(ctx context.Context, address string, amount uint64, category string) error {
	return nil
}
func (m mockMlcoinKeeper) WithMintingEnabled(ctx context.Context, fn func() error) error { return fn() }

// ConversionWindowOpen reports published=false, the state of a chain whose
// conversion EndBlocker tick has not run yet. That is what the real handler is
// expected to fall back to its own schedule for, so these fixtures keep
// exercising the mallpoints-side window rule rather than mlcoin's copy of it.
func (m mockMlcoinKeeper) ConversionWindowOpen(ctx context.Context, hasBadge bool) (bool, string, bool) {
	return false, "no conversion window published yet", false
}

// GetConversionRatio matches the on-chain default ratio used by
// x/mlcoin/types DefaultMlptsPerMlcns and MLPTSPerMlcnsScale so the test
// fixture's settled amount matches the live Go/JS parity formula.
func (m mockMlcoinKeeper) GetConversionRatio(ctx context.Context) (mlptsPerMlcns uint64, scale uint64) {
	return 3_200_000, 1_000_000
}

func (m mockMlcoinKeeper) GetConversionRateBounds(ctx context.Context) (minRate uint64, maxRate uint64) {
	return 1, 10_000_000_000
}

func initFixture(t *testing.T) *fixture {
	t.Helper()

	encCfg := moduletestutil.MakeTestEncodingConfig(module.AppModule{})
	addressCodec := addresscodec.NewBech32Codec(sdk.GetConfig().GetBech32AccountAddrPrefix())
	storeKey := storetypes.NewKVStoreKey(types.StoreKey)

	storeService := runtime.NewKVStoreService(storeKey)
	ctx := testutil.DefaultContextWithDB(t, storeKey, storetypes.NewTransientStoreKey("transient_test")).Ctx

	authority := authtypes.NewModuleAddress(types.GovModuleName)

	badgeKeeper := mockBadgeKeeper{has: true}
	mlcoinKeeper := mockMlcoinKeeper{}

	k := keeper.NewKeeper(
		storeService,
		encCfg.Codec,
		addressCodec,
		authority,
		badgeKeeper,
		mlcoinKeeper,
	)

	if err := k.Params.Set(ctx, types.DefaultParams()); err != nil {
		t.Fatalf("failed to set params: %v", err)
	}

	return &fixture{
		ctx:          ctx,
		keeper:       k,
		addressCodec: addressCodec,
	}
}

func makeTestAddr(codec address.Codec, name string) string {
	str, err := codec.BytesToString([]byte(name))
	if err != nil {
		panic(fmt.Sprintf("failed to create address: %v", err))
	}
	return str
}

func TestMintToUserSuccess(t *testing.T) {
	f := initFixture(t)
	recipient := "test-address"
	err := f.keeper.MintToUser(f.ctx, recipient, 1000, keeper.ConversionActivityCategory)
	require.NoError(t, err)
}

func TestConvertToMallcoinIntegration(t *testing.T) {
	f := initFixture(t)
	srv := keeper.NewMsgServerImpl(f.keeper)
	user := makeTestAddr(f.addressCodec, "testuser")
	_ = f.keeper.UserPoints.Set(f.ctx, user, types.UserPoints{
		Address:        user,
		Points:         5000,
		TasksCompleted: 10,
	})
	sdkCtx := f.ctx.(sdk.Context).WithBlockTime(time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC))
	wrappedCtx := sdk.WrapSDKContext(sdkCtx)
	_, err := srv.ConvertToMallcoin(wrappedCtx, &types.MsgConvertToMallcoin{
		Creator:      user,
		Amount:       1000,
		ProposedRate: 3_200_000,
	})
	require.NoError(t, err)
	userPoints, err := f.keeper.UserPoints.Get(wrappedCtx, user)
	require.NoError(t, err)
	require.Equal(t, uint64(4000), userPoints.Points)
}

// recordingMlcoinKeeper wraps mockMlcoinKeeper to capture what MintToWalletAs
// was actually called with, so tests can assert the settled MLCNS amount and
// the activity category it was attributed to — not just the Mallpoints
// deducted. Pointer receivers so the recorded values survive being passed into
// keeper.NewKeeper as an interface value.
type recordingMlcoinKeeper struct {
	mockMlcoinKeeper
	mintedAddress  string
	mintedAmount   uint64
	mintedCategory string
	mintCalls      int
}

func (m *recordingMlcoinKeeper) MintToWalletAs(ctx context.Context, address string, amount uint64, category string) error {
	m.mintedAddress = address
	m.mintedAmount = amount
	m.mintedCategory = category
	m.mintCalls++
	return nil
}

// TestConvertToMallcoinMintsCorrectMlcnsAmount guards against a regression
// of the C4 fix (see x/mlcoin/types/params.go's DefaultMlptsPerMlcns doc
// comment): the settled MLCNS credit must be points * ratioFixed / scale
// (multiply), not points / ratioFixed (divide) or a hardcoded 1:1. At the
// default ratio (3_200_000 / 1_000_000 = 3.2), converting 1000 MLPTS must
// mint exactly 3200 MLCNS.
func TestConvertToMallcoinMintsCorrectMlcnsAmount(t *testing.T) {
	encCfg := moduletestutil.MakeTestEncodingConfig(module.AppModule{})
	addressCodec := addresscodec.NewBech32Codec(sdk.GetConfig().GetBech32AccountAddrPrefix())
	storeKey := storetypes.NewKVStoreKey(types.StoreKey)
	storeService := runtime.NewKVStoreService(storeKey)
	sdkCtx := testutil.DefaultContextWithDB(t, storeKey, storetypes.NewTransientStoreKey("transient_test")).Ctx
	authority := authtypes.NewModuleAddress(types.GovModuleName)
	badgeKeeper := mockBadgeKeeper{has: true}
	mlcoinKeeper := &recordingMlcoinKeeper{}

	k := keeper.NewKeeper(storeService, encCfg.Codec, addressCodec, authority, badgeKeeper, mlcoinKeeper)
	if err := k.Params.Set(sdkCtx, types.DefaultParams()); err != nil {
		t.Fatalf("failed to set params: %v", err)
	}
	srv := keeper.NewMsgServerImpl(k)
	user := makeTestAddr(addressCodec, "mintamountuser")
	_ = k.UserPoints.Set(sdkCtx, user, types.UserPoints{Address: user, Points: 5000})
	sdkCtx = sdkCtx.WithBlockTime(time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC))
	wrappedCtx := sdk.WrapSDKContext(sdkCtx)

	_, err := srv.ConvertToMallcoin(wrappedCtx, &types.MsgConvertToMallcoin{Creator: user, Amount: 1000, ProposedRate: 3_200_000})
	require.NoError(t, err)

	require.Equal(t, 1, mlcoinKeeper.mintCalls)
	require.Equal(t, user, mlcoinKeeper.mintedAddress)
	require.Equal(t, uint64(3200), mlcoinKeeper.mintedAmount)
	// The mint must arrive attributed: an unattributed conversion mint is
	// invisible to mlcoin's per-activity position ledger, which is the gap the
	// cross-module category argument exists to close.
	require.Equal(t, mlkeeper.PositionConvert, mlcoinKeeper.mintedCategory)
}

func TestConvertToMallcoinWindowClosed(t *testing.T) {
	f := initFixture(t)
	srv := keeper.NewMsgServerImpl(f.keeper)
	user := makeTestAddr(f.addressCodec, "windowuser")
	_ = f.keeper.UserPoints.Set(f.ctx, user, types.UserPoints{
		Address: user,
		Points:  5000,
	})
	sdkCtx := f.ctx.(sdk.Context).WithBlockTime(time.Date(2026, 6, 16, 12, 0, 0, 0, time.UTC))
	wrappedCtx := sdk.WrapSDKContext(sdkCtx)
	_, err := srv.ConvertToMallcoin(wrappedCtx, &types.MsgConvertToMallcoin{
		Creator:      user,
		Amount:       1000,
		ProposedRate: 3_200_000,
	})
	require.Error(t, err)
	require.Contains(t, err.Error(), "conversion window is closed")
}

func TestConvertToMallcoinNonBadgeHolderDec27(t *testing.T) {
	encCfg := moduletestutil.MakeTestEncodingConfig(module.AppModule{})
	addressCodec := addresscodec.NewBech32Codec(sdk.GetConfig().GetBech32AccountAddrPrefix())
	storeKey := storetypes.NewKVStoreKey(types.StoreKey)
	storeService := runtime.NewKVStoreService(storeKey)
	sdkCtx := testutil.DefaultContextWithDB(t, storeKey, storetypes.NewTransientStoreKey("transient_test")).Ctx
	authority := authtypes.NewModuleAddress(types.GovModuleName)
	badgeKeeper := mockBadgeKeeper{has: false}
	mlcoinKeeper := mockMlcoinKeeper{}
	k := keeper.NewKeeper(storeService, encCfg.Codec, addressCodec, authority, badgeKeeper, mlcoinKeeper)
	if err := k.Params.Set(sdkCtx, types.DefaultParams()); err != nil {
		t.Fatalf("failed to set params: %v", err)
	}
	srv := keeper.NewMsgServerImpl(k)
	user := makeTestAddr(addressCodec, "nobadgeuser")
	_ = k.UserPoints.Set(sdkCtx, user, types.UserPoints{Address: user, Points: 5000})
	sdkCtx = sdkCtx.WithBlockTime(time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC))
	wrappedCtx := sdk.WrapSDKContext(sdkCtx)
	_, err := srv.ConvertToMallcoin(wrappedCtx, &types.MsgConvertToMallcoin{Creator: user, Amount: 1000, ProposedRate: 3_200_000})
	require.NoError(t, err)
}

func TestConvertToMallcoinNonBadgeHolderWrongDate(t *testing.T) {
	encCfg := moduletestutil.MakeTestEncodingConfig(module.AppModule{})
	addressCodec := addresscodec.NewBech32Codec(sdk.GetConfig().GetBech32AccountAddrPrefix())
	storeKey := storetypes.NewKVStoreKey(types.StoreKey)
	storeService := runtime.NewKVStoreService(storeKey)
	sdkCtx := testutil.DefaultContextWithDB(t, storeKey, storetypes.NewTransientStoreKey("transient_test")).Ctx
	authority := authtypes.NewModuleAddress(types.GovModuleName)
	badgeKeeper := mockBadgeKeeper{has: false}
	mlcoinKeeper := mockMlcoinKeeper{}
	k := keeper.NewKeeper(storeService, encCfg.Codec, addressCodec, authority, badgeKeeper, mlcoinKeeper)
	if err := k.Params.Set(sdkCtx, types.DefaultParams()); err != nil {
		t.Fatalf("failed to set params: %v", err)
	}
	srv := keeper.NewMsgServerImpl(k)
	user := makeTestAddr(addressCodec, "wrongdateuser")
	_ = k.UserPoints.Set(sdkCtx, user, types.UserPoints{Address: user, Points: 5000})
	sdkCtx = sdkCtx.WithBlockTime(time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC))
	wrappedCtx := sdk.WrapSDKContext(sdkCtx)
	_, err := srv.ConvertToMallcoin(wrappedCtx, &types.MsgConvertToMallcoin{Creator: user, Amount: 1000, ProposedRate: 3_200_000})
	require.Error(t, err)
	require.Contains(t, err.Error(), "conversion window is closed")
}

func TestConvertToMallcoinInsufficientPoints(t *testing.T) {
	f := initFixture(t)
	srv := keeper.NewMsgServerImpl(f.keeper)
	user := makeTestAddr(f.addressCodec, "insuffuser")
	_ = f.keeper.UserPoints.Set(f.ctx, user, types.UserPoints{Address: user, Points: 100})
	sdkCtx := f.ctx.(sdk.Context).WithBlockTime(time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC))
	wrappedCtx := sdk.WrapSDKContext(sdkCtx)
	_, err := srv.ConvertToMallcoin(wrappedCtx, &types.MsgConvertToMallcoin{Creator: user, Amount: 1000, ProposedRate: 3_200_000})
	require.Error(t, err)
	require.Contains(t, err.Error(), "insufficient Mallpoints balance")
}

func TestHasBadgeDelegation(t *testing.T) {
	f := initFixture(t)
	userWithBadge := makeTestAddr(f.addressCodec, "badgeuser")
	hasBadge := f.keeper.HasBadge(f.ctx, userWithBadge)
	require.True(t, hasBadge, "HasBadge should return true when badgeKeeper returns true")
}
