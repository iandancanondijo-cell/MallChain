package keeper_test

import (
	"testing"
	"time"

	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/require"

	"marketplace/x/mlcoin/keeper"
	"marketplace/x/mlcoin/types"
)

// Coverage for the per-activity position ledger, the supply balance checker and
// the conversion-window state publication (x/mlcoin/keeper/activity_position.go,
// supply_balance.go, conversion_window.go).
//
// The unit these tests are written against is BASE units (1e6 per MLCNS),
// because that is what EmissionState and WalletBalance store. Tests that care
// about a whole-MLCNS figure say so through mlcnMicro.

const mlcnMicro = uint64(1_000_000)

// emissionFixture writes an EmissionState in the units the keeper actually
// compares against: base-unit caps, a burn rate in bps, and a circulating
// figure with headroom below total supply.
func emissionFixture(t *testing.T, k *keeper.Keeper, ctx sdk.Context, circulating uint64) {
	t.Helper()
	require.NoError(t, k.EmissionState.Set(sdk.WrapSDKContext(ctx), types.EmissionState{
		TotalSupply:  670_000_000 * mlcnMicro,
		Circulating:  circulating,
		MonthlyCap:   3_000_000 * mlcnMicro,
		DailyLimit:   100_000 * mlcnMicro,
		BurnRateBps:  100,
		CurrentMonth: 1,
	}))
}

func TestPositionLedgerAttributesMintToItsActivity(t *testing.T) {
	k, ctx := keeperWithDeps(t)
	wrapped := sdk.WrapSDKContext(ctx)

	emissionFixture(t, k, ctx, 160_000_000*mlcnMicro)

	// A 10 MLCNS mint attributed to a Mallpoints conversion. The 1% burn rate
	// (100 bps) destroys 0.1 MLCNS, i.e. 100,000 base units, and 9.9 MLCNS
	// reaches the wallet.
	const (
		minted = uint64(10 * mlcnMicro)
		burned = uint64(100_000) // 1% of 10 MLCNS in base units
	)
	require.NoError(t, k.WithMintingEnabled(wrapped, func() error {
		return k.MintToWalletAs(wrapped, testAddr(0x31), minted, keeper.PositionConvert)
	}))

	position, err := k.GetActivityPosition(wrapped, keeper.PositionConvert)
	require.NoError(t, err)
	require.Equal(t, uint64(1), position.Lifetime.Count, "one settlement")
	require.Equal(t, minted, position.Lifetime.Minted, "gross minted")
	require.Equal(t, burned, position.Lifetime.Burned, "1% burn of 10 MLCNS in base units")
	require.Equal(t, minted-burned, position.Lifetime.Mlcn, "net amount that reached the wallet")

	// The row that was not used must exist as a readable zero rather than an
	// error, so the economics screens can show "no sells settled yet".
	sell, err := k.GetActivityPosition(wrapped, keeper.PositionSell)
	require.NoError(t, err)
	require.Zero(t, sell.Lifetime.Count)
	require.Equal(t, keeper.PositionSell, sell.Category)

	// EmissionState's own monthly counter and the ledger's month minted must
	// agree, which is the in-month drift the balance check reports.
	drift, err := k.GetSupplyDrift(wrapped)
	require.NoError(t, err)
	require.Zero(t, drift.EmittedVsMinted, "EmittedTotal and the ledger's month minted must move together")
	require.True(t, drift.LedgerPopulated)
}

func TestPositionWindowsRollWithTheEmissionSchedule(t *testing.T) {
	k, ctx := keeperWithDeps(t)

	require.NoError(t, k.SetModuleIntervals(sdk.WrapSDKContext(ctx), types.ModuleIntervals{
		DynamicPricingBlocks: 100,
		EmissionTickBlocks:   100,
		ConversionTickBlocks: 100,
		StakingLockBlocks:    50,
		RewardDivisor:        10,
		BlocksPerDay:         0,
	}))
	emissionFixture(t, k, ctx, 160_000_000*mlcnMicro)

	september := ctx.WithBlockHeight(100).WithBlockTime(time.Date(2026, 9, 3, 0, 0, 0, 0, time.UTC))
	// The schedule ticks before the first settlement, so the emission anchor
	// lands in September and CurrentMonth is 1 — the state a live chain is in.
	require.NoError(t, k.EndBlocker(sdk.WrapSDKContext(september)))
	require.NoError(t, k.WithMintingEnabled(sdk.WrapSDKContext(september), func() error {
		return k.MintToWalletAs(sdk.WrapSDKContext(september), testAddr(0x32), 5*mlcnMicro, keeper.PositionBuy)
	}))

	position, err := k.GetActivityPosition(sdk.WrapSDKContext(september), keeper.PositionBuy)
	require.NoError(t, err)
	require.Equal(t, 5*mlcnMicro, position.Month.Minted, "September's month window holds the mint")
	monthIdxSeptember := position.MonthIdx

	// A month later, through the real EndBlocker tick: EmittedTotal resets, and
	// the ledger's month window must reset on the same tick rather than lag it.
	october := ctx.WithBlockHeight(300).WithBlockTime(time.Date(2026, 10, 3, 0, 0, 0, 0, time.UTC))
	require.NoError(t, k.EndBlocker(sdk.WrapSDKContext(october)))

	require.NoError(t, k.WithMintingEnabled(sdk.WrapSDKContext(october), func() error {
		return k.MintToWalletAs(sdk.WrapSDKContext(october), testAddr(0x32), 2*mlcnMicro, keeper.PositionBuy)
	}))

	position, err = k.GetActivityPosition(sdk.WrapSDKContext(october), keeper.PositionBuy)
	require.NoError(t, err)
	require.Equal(t, 2*mlcnMicro, position.Month.Minted, "October's month window holds only October")
	require.Equal(t, 7*mlcnMicro, position.Lifetime.Minted, "lifetime keeps both months")
	require.NotEqual(t, monthIdxSeptember, position.MonthIdx, "the month window rolled")
	require.EqualValues(t, 1, position.Windows.MonthResets)

	emission, err := k.EmissionState.Get(sdk.WrapSDKContext(october))
	require.NoError(t, err)
	require.Equal(t, uint64(2), emission.CurrentMonth)
	require.Equal(t, 2*mlcnMicro, emission.EmittedTotal, "EmittedTotal is the monthly counter and reset with the window")

	// Both sides reset together, so the in-month drift stays zero across a
	// month boundary instead of spiking for a tick.
	drift, err := k.GetSupplyDrift(sdk.WrapSDKContext(october))
	require.NoError(t, err)
	require.Zero(t, drift.EmittedVsMinted)
}

func TestSupplyBalanceSeesEveryTrackedMovement(t *testing.T) {
	k, ctx := keeperWithDeps(t)
	wrapped := sdk.WrapSDKContext(ctx)

	buyer := testAddr(0x41)
	seller := testAddr(0x42)

	emissionFixture(t, k, ctx, 160_000_000*mlcnMicro)
	require.NoError(t, k.KesBalance.Set(wrapped, buyer, types.KesBalance{Address: buyer, Balance: 100_000_000}))
	require.NoError(t, k.WalletBalance.Set(wrapped, seller, types.WalletBalance{Address: seller, Balance: 1_000 * mlcnMicro}))

	srv := keeper.NewMsgServerImpl(k)

	// Anchor the check before any activity.
	baseline, err := k.CheckSupplyBalance(wrapped)
	require.NoError(t, err)
	require.Equal(t, 160_000_000*mlcnMicro, baseline.Baseline.Circulating)

	_, err = srv.BuyMallcoin(wrapped, &types.MsgBuyMallcoin{Buyer: buyer, MlcnAmount: 1_000})
	require.NoError(t, err)
	_, err = srv.SellMallcoin(wrapped, &types.MsgSellMallcoin{Seller: seller, MlcnAmount: 400})
	require.NoError(t, err)

	report, err := k.CheckSupplyBalance(wrapped)
	require.NoError(t, err)

	require.True(t, report.Healthy, "tracked movements must not read as drift: %v", report.Findings)
	require.Zero(t, report.Unexplained)
	require.Greater(t, report.Minted, uint64(0), "the buy minted supply")
	require.Greater(t, report.Sold, uint64(0), "the sell removed supply without a burn record")
	require.Equal(t, report.Minted-report.Burned-report.Sold, uint64(report.ExpectedDelta))
	require.Equal(t, report.ExpectedDelta, report.ActualDelta, "the supply counters moved exactly as the ledger says")

	// The sell is the one activity that removes circulating supply with no
	// burn and no recipient, so it is reported as its own component instead of
	// being folded into "unexplained".
	require.Contains(t, joinFindings(report.Findings), "sells")

	// Fiat side: the buy took cents in, the sell paid cents out.
	require.Greater(t, report.KesIn, uint64(0))
	require.Greater(t, report.KesOut, uint64(0))
	require.GreaterOrEqual(t, report.FiatNet, int64(0), "the chain may not pay out more fiat than it holds")
}

func TestSupplyBalanceFlagsUntrackedSupplyMovement(t *testing.T) {
	k, ctx := keeperWithDeps(t)
	wrapped := sdk.WrapSDKContext(ctx)

	emissionFixture(t, k, ctx, 160_000_000*mlcnMicro)

	_, err := k.CheckSupplyBalance(wrapped)
	require.NoError(t, err)

	// Simulate the failure mode the checker exists for: something changed
	// circulating supply without recording an activity. This is what a bug in a
	// new mint/drain path looks like from the outside. 1,600,000 MLCNS is 1% of
	// the 160,000,000 MLCNS in circulation, i.e. 100 basis points.
	emission, err := k.EmissionState.Get(wrapped)
	require.NoError(t, err)
	const untracked = uint64(1_600_000 * mlcnMicro)
	emission.Circulating += untracked
	require.NoError(t, k.EmissionState.Set(wrapped, emission))

	report, err := k.CheckSupplyBalance(wrapped)
	require.NoError(t, err)
	require.False(t, report.Healthy, "an untracked 1,600,000 MLCNS must be flagged")
	require.Equal(t, int64(untracked), report.Unexplained)
	// 1,600,000 of 160,000,000 MLCNS is 1%, but the denominator the checker
	// reports against is circulating supply as it now reads (161,600,000), so
	// the figure lands just under 100 basis points.
	require.Equal(t, uint64(99), report.UnexplainedBps)
	require.NotEmpty(t, report.Findings)
}

func TestBankDenominatedPathsStayOutOfTheTokenIdentity(t *testing.T) {
	k, ctx := keeperWithDeps(t)
	wrapped := sdk.WrapSDKContext(ctx)

	emissionFixture(t, k, ctx, 160_000_000*mlcnMicro)
	_, err := k.CheckSupplyBalance(wrapped)
	require.NoError(t, err)

	// x/bank "mlcoin" coins are a different denomination from this module's
	// internal MLCNS ledger. They must be countable without being mistaken for
	// emissions.
	require.NoError(t, k.RecordActivityPosition(wrapped, keeper.ActivityDelta{
		Category:   keeper.PositionMint,
		Count:      1,
		BankMinted: 999,
	}))
	require.NoError(t, k.RecordActivityPosition(wrapped, keeper.ActivityDelta{
		Category: keeper.PositionFee,
		Count:    1,
		FeesPaid: 111,
	}))

	report, err := k.CheckSupplyBalance(wrapped)
	require.NoError(t, err)
	require.Zero(t, report.Minted, "bank coins are not MLCNS emissions")
	require.Equal(t, uint64(999), report.BankMinted)
	require.Equal(t, uint64(111), report.FeesPaid)
	require.Zero(t, report.Unexplained, "counting bank coins must not create token drift")
}

func TestEveryBalanceMovingPathRecordsItsPosition(t *testing.T) {
	k, ctx := keeperWithDeps(t)
	wrapped := sdk.WrapSDKContext(ctx)

	emissionFixture(t, k, ctx, 160_000_000*mlcnMicro)

	sender := testAddr(0x51)
	spender := testAddr(0x52)
	recipient := testAddr(0x53)

	require.NoError(t, k.WalletBalance.Set(wrapped, sender, types.WalletBalance{Address: sender, Balance: 10 * mlcnMicro}))
	require.NoError(t, k.WalletBalance.Set(wrapped, spender, types.WalletBalance{Address: spender, Balance: 0}))

	// The WASM bridge leg of intercommunication.
	require.NoError(t, k.Transfer(wrapped, sender, recipient, 3*mlcnMicro))
	// The allowance-mediated leg.
	require.NoError(t, k.Approve(wrapped, sender, spender, 2*mlcnMicro))
	_, err := k.TransferFrom(wrapped, sender, spender, recipient, 2*mlcnMicro)
	require.NoError(t, err)

	position, err := k.GetActivityPosition(wrapped, keeper.PositionTransfer)
	require.NoError(t, err)
	require.Equal(t, uint64(2), position.Lifetime.Count, "both transfer legs recorded")
	require.Equal(t, 5*mlcnMicro, position.Lifetime.Mlcn, "5 MLCNS moved across the two legs")
}

func TestConversionWindowStateIsPublishedAndReadable(t *testing.T) {
	k, ctx := keeperWithDeps(t)

	require.NoError(t, k.SetModuleIntervals(sdk.WrapSDKContext(ctx), types.ModuleIntervals{
		DynamicPricingBlocks: 100,
		EmissionTickBlocks:   100,
		ConversionTickBlocks: 100,
		StakingLockBlocks:    50,
		RewardDivisor:        10,
		BlocksPerDay:         0,
		BadgeConversionDay:   15,
	}))

	// Before any tick there is no verdict, which is a different answer from
	// "closed": a caller must fall back rather than refuse.
	open, reason, published := k.ConversionWindowOpen(sdk.WrapSDKContext(ctx), true)
	require.False(t, published)
	require.False(t, open)
	require.Contains(t, reason, "no conversion window published")

	// The 15th: badge window open, all-users window not.
	fifteenth := ctx.WithBlockHeight(100).WithBlockTime(time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC))
	require.NoError(t, k.EndBlocker(sdk.WrapSDKContext(fifteenth)))

	state, err := k.GetConversionWindowState(sdk.WrapSDKContext(fifteenth))
	require.NoError(t, err)
	require.True(t, state.BadgeWindowOpen)
	require.False(t, state.AllUsersWindowOpen)
	require.Equal(t, uint64(15), state.BadgeDayOfMonth)
	require.Equal(t, uint64(12), state.AllUsersMonth, "unset calendar fields fall back to the shipped schedule")
	require.Equal(t, uint64(27), state.AllUsersDayOfMonth)
	require.NotZero(t, state.LastUpdateHeight, "the stamp proves the tick ran, not that the verdict is frozen")

	open, reason, published = k.ConversionWindowOpen(sdk.WrapSDKContext(fifteenth), true)
	require.True(t, published)
	require.True(t, open)
	require.Contains(t, reason, "badge conversion day 15")

	// Compatibility: the label ActivityMetrics.CurrentPeriod has always carried
	// still says the same thing, and now comes from the published verdict.
	metrics, err := k.ActivityMetrics.Get(sdk.WrapSDKContext(fifteenth))
	require.NoError(t, err)
	require.Equal(t, "badge_conversion_15th", metrics.CurrentPeriod)

	// The 16th: closed, and the answer changes because the tick ran again.
	sixteenth := ctx.WithBlockHeight(200).WithBlockTime(time.Date(2026, 6, 16, 12, 0, 0, 0, time.UTC))
	require.NoError(t, k.EndBlocker(sdk.WrapSDKContext(sixteenth)))

	open, _, published = k.ConversionWindowOpen(sdk.WrapSDKContext(sixteenth), true)
	require.True(t, published)
	require.False(t, open)

	metrics, err = k.ActivityMetrics.Get(sdk.WrapSDKContext(sixteenth))
	require.NoError(t, err)
	require.Equal(t, "daily", metrics.CurrentPeriod)

	// December 27th is the all-users window for holders without a badge.
	dayTwentySeventh := ctx.WithBlockHeight(300).WithBlockTime(time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC))
	require.NoError(t, k.EndBlocker(sdk.WrapSDKContext(dayTwentySeventh)))

	open, reason, published = k.ConversionWindowOpen(sdk.WrapSDKContext(dayTwentySeventh), false)
	require.True(t, published)
	require.True(t, open)
	require.Contains(t, reason, "all-users conversion window 12/27")

	metrics, err = k.ActivityMetrics.Get(sdk.WrapSDKContext(dayTwentySeventh))
	require.NoError(t, err)
	require.Equal(t, "all_users_conversion_27th_dec", metrics.CurrentPeriod)
}

func joinFindings(findings []string) string {
	out := ""
	for _, f := range findings {
		out += f
	}
	return out
}
