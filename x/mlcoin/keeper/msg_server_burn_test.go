package keeper_test

import (
	"reflect"
	"testing"

	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/require"

	"marketplace/x/mlcoin/keeper"
	"marketplace/x/mlcoin/types"
)

// The cash-out settlement (backend sellBurnService) burns the policy share of
// every sale on-chain. Before MsgBurnMallcoin existed the backend signed a
// /marketplace.mlcoin.v1.MsgBurn that the chain has never defined, so every
// burn step failed silently and the treasury ledger still described the coins
// as burned. These tests pin what an actual burn must do: destroy the holder's
// own coins, and move the two supply counters in the same transaction.

func burnFixture(t *testing.T, address string, balance, circulating, burned uint64) (*fixture, types.MsgServer, sdk.Context) {
	t.Helper()
	f := initFixture(t)
	require.NoError(t, f.keeper.WalletBalance.Set(f.ctx, address, types.WalletBalance{
		Address: address,
		Balance: balance,
	}))
	require.NoError(t, f.keeper.EmissionState.Set(f.ctx, types.EmissionState{
		TotalSupply:  670_000_000_000_000,
		Circulating:  circulating,
		BurnedTotal:  burned,
		EmittedTotal: circulating,
		DailyLimit:   100_000,
	}))
	sdkCtx := f.ctx.(sdk.Context)
	return f, keeper.NewMsgServerImpl(&f.keeper), sdkCtx
}

func TestBurnMallcoinDestroysCoinsAndUpdatesSupply(t *testing.T) {
	holder := testAddr(0x71)
	f, srv, sdkCtx := burnFixture(t, holder, 3_000_000_000, 5_000_000_000, 1_000_000)

	resp, err := srv.BurnMallcoin(sdk.WrapSDKContext(sdkCtx), &types.MsgBurnMallcoin{
		Creator: holder,
		Amount:  900_000_000, // 30% of the holder's balance, base units
		Memo:    "Mallcoin sale burn SALE-1",
	})
	require.NoError(t, err)

	wallet, err := f.keeper.WalletBalance.Get(f.ctx, holder)
	require.NoError(t, err)
	require.Equal(t, uint64(2_100_000_000), wallet.Balance, "burned coins must leave the wallet")

	emission, err := f.keeper.EmissionState.Get(f.ctx)
	require.NoError(t, err)
	require.Equal(t, uint64(4_100_000_000), emission.Circulating, "circulating supply must drop by the burn")
	require.Equal(t, uint64(901_000_000), emission.BurnedTotal, "burned total must accumulate")

	// The response reports the cumulative figure, not this burn alone, so the
	// backend's treasury ledger and the chain agree without a second query.
	require.Equal(t, uint64(901_000_000), resp.BurnedTotal)
	require.NotEmpty(t, resp.TxId)

	// And the burn is auditable on-chain like every other movement.
	tx, err := f.keeper.Transactions.Get(f.ctx, resp.TxId)
	require.NoError(t, err)
	require.Equal(t, "burn", tx.TxType)
	require.Equal(t, holder, tx.From)
	require.Equal(t, uint64(900_000_000), tx.Amount)
	require.Equal(t, "Mallcoin sale burn SALE-1", tx.Memo)
}

func TestBurnMallcoinCannotExceedOwnBalance(t *testing.T) {
	holder := testAddr(0x72)
	f, srv, sdkCtx := burnFixture(t, holder, 1_000_000_000, 5_000_000_000, 0)

	_, err := srv.BurnMallcoin(sdk.WrapSDKContext(sdkCtx), &types.MsgBurnMallcoin{
		Creator: holder,
		Amount:  1_000_000_001,
	})
	require.Error(t, err)
	require.Contains(t, err.Error(), types.ErrInsufficientBalance.Error())

	wallet, err := f.keeper.WalletBalance.Get(f.ctx, holder)
	require.NoError(t, err)
	require.Equal(t, uint64(1_000_000_000), wallet.Balance, "a rejected burn must not move coins")

	emission, err := f.keeper.EmissionState.Get(f.ctx)
	require.NoError(t, err)
	require.Equal(t, uint64(5_000_000_000), emission.Circulating, "a rejected burn must not change supply")
	require.Zero(t, emission.BurnedTotal)
}

func TestBurnMallcoinRejectsZeroAndUnknownWallet(t *testing.T) {
	holder := testAddr(0x73)
	_, srv, sdkCtx := burnFixture(t, holder, 1_000_000_000, 5_000_000_000, 0)

	_, err := srv.BurnMallcoin(sdk.WrapSDKContext(sdkCtx), &types.MsgBurnMallcoin{Creator: holder, Amount: 0})
	require.Error(t, err)
	require.Contains(t, err.Error(), types.ErrInvalidRequest.Error())

	_, err = srv.BurnMallcoin(sdk.WrapSDKContext(sdkCtx), &types.MsgBurnMallcoin{
		Creator: testAddr(0x74), // never had a wallet
		Amount:  1,
	})
	require.Error(t, err)
	require.Contains(t, err.Error(), types.ErrWalletNotFound.Error())
}

// There is no `from` field other than the signer, so the only wallet a burn
// can touch is the signer's. This is the property that lets the message run
// without a governance authority — assert it directly instead of trusting the
// proto comment.
func TestBurnMallcoinHasNoFieldToBurnSomeoneElsesCoins(t *testing.T) {
	v := reflect.ValueOf(&types.MsgBurnMallcoin{}).Elem()
	names := make([]string, 0, v.NumField())
	for i := 0; i < v.NumField(); i++ {
		names = append(names, v.Type().Field(i).Name)
	}
	require.Equal(t, []string{"Creator", "Amount", "Memo"}, names)
}

// The cash-out settlement signs this message by type URL, and the earlier
// backend implementation used /marketplace.mlcoin.v1.MsgBurn — a name the chain
// never defined, so every burn was rejected at decode. Pinning the URL the
// descriptor produces keeps the two sides from drifting apart again.
func TestBurnMallcoinWireName(t *testing.T) {
	packed, err := codectypes.NewAnyWithValue(&types.MsgBurnMallcoin{Creator: testAddr(0x77), Amount: 1})
	require.NoError(t, err)
	require.Equal(t, "/marketplace.mlcoin.v1.MsgBurnMallcoin", packed.TypeUrl)
}

func TestBurnMallcoinRequiresEmissionState(t *testing.T) {
	f := initFixture(t)
	srv := keeper.NewMsgServerImpl(&f.keeper)
	holder := testAddr(0x75)
	require.NoError(t, f.keeper.WalletBalance.Set(f.ctx, holder, types.WalletBalance{Address: holder, Balance: 1_000_000}))

	sdkCtx := f.ctx.(sdk.Context)
	_, err := srv.BurnMallcoin(sdk.WrapSDKContext(sdkCtx), &types.MsgBurnMallcoin{Creator: holder, Amount: 1})
	require.Error(t, err)
	require.Contains(t, err.Error(), types.ErrInvalidSupply.Error(),
		"burning without supply bookkeeping must fail closed, not silently uncirculate coins")
}

func TestBurnMallcoinRespectsVestingLockAndMaturity(t *testing.T) {
	holder := testAddr(0x76)
	f := initFixture(t)
	sdkCtx := f.ctx.(sdk.Context)
	srv := keeper.NewMsgServerImpl(&f.keeper)

	// Immature vesting: only the unlocked part is burnable.
	require.NoError(t, f.keeper.WalletBalance.Set(f.ctx, holder, types.WalletBalance{
		Address: holder, Balance: 2_000_000_000, Locked: 1_000_000_000,
		UnlockTime: sdkCtx.BlockTime().Unix() + 86_400,
	}))
	require.NoError(t, f.keeper.EmissionState.Set(f.ctx, types.EmissionState{Circulating: 5_000_000_000}))

	_, err := srv.BurnMallcoin(sdk.WrapSDKContext(sdkCtx), &types.MsgBurnMallcoin{Creator: holder, Amount: 1})
	require.Error(t, err)
	require.Contains(t, err.Error(), types.ErrLockedFunds.Error())

	// Matured vesting: the schedule is released first, exactly as a transfer
	// would, and the burn then succeeds over the full balance.
	require.NoError(t, f.keeper.WalletBalance.Set(f.ctx, holder, types.WalletBalance{
		Address: holder, Balance: 2_000_000_000, Locked: 1_000_000_000,
		UnlockTime: sdkCtx.BlockTime().Unix() - 1,
	}))
	_, err = srv.BurnMallcoin(sdk.WrapSDKContext(sdkCtx), &types.MsgBurnMallcoin{Creator: holder, Amount: 3_000_000_000})
	require.NoError(t, err)

	wallet, err := f.keeper.WalletBalance.Get(f.ctx, holder)
	require.NoError(t, err)
	require.Zero(t, wallet.Balance)
	require.Zero(t, wallet.Locked)
}
