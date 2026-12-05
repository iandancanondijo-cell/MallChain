package keeper

import (
	"context"

	"marketplace/x/mlcoin/types"

	errorsmod "cosmossdk.io/errors"
	sdk "github.com/cosmos/cosmos-sdk/types"
	minttypes "github.com/cosmos/cosmos-sdk/x/mint/types"
)

func (k msgServer) MintMallcoin(ctx context.Context, msg *types.MsgMintMallcoin) (*types.MsgMintMallcoinResponse, error) {

	// Authority check: ensure the message authority matches keeper authority
	authStr, err := k.Keeper.addressCodec.BytesToString(k.Keeper.GetAuthority())
	if err != nil {
		return nil, errorsmod.Wrap(types.ErrUnauthorized, "invalid module authority")
	}
	if msg.Authority != authStr {
		return nil, errorsmod.Wrap(types.ErrUnauthorized, "unauthorized")
	}

	if msg.Amount == 0 {
		return nil, errorsmod.Wrap(types.ErrInvalidRequest, "amount must be > 0")
	}

	// Mint tokens into the mint module account, then transfer to recipient
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	coins := sdk.NewCoins(sdk.NewInt64Coin("mlcoin", int64(msg.Amount)))
	if err := k.Keeper.bankKeeper.MintCoins(sdkCtx, minttypes.ModuleName, coins); err != nil {
		return nil, err
	}

	recipientAddr, err := sdk.AccAddressFromBech32(msg.Recipient)
	if err != nil {
		return nil, errorsmod.Wrap(types.ErrInvalidRequest, "invalid recipient address")
	}
	if err := k.Keeper.bankKeeper.SendCoinsFromModuleToAccount(sdkCtx, minttypes.ModuleName, recipientAddr, coins); err != nil {
		return nil, err
	}

	// Record the mint in the activity position ledger.
	//
	// This path used to be invisible to every supply figure the module keeps:
	// it mints x/bank "mlcoin" coins, while EmissionState and WalletBalance
	// describe this module's internal MLCNS ledger, so neither moved. It is now
	// recorded in its own BankMinted field, deliberately outside the mint/burn
	// identity, because that distinction is the finding: an authority mint is a
	// second, separately-denominated money supply, and the parity report needs
	// to say so rather than let it look like emission that went unrecorded.
	if err := k.Keeper.RecordActivityPosition(ctx, ActivityDelta{
		Category:   PositionMint,
		Count:      1,
		BankMinted: msg.Amount,
	}); err != nil {
		sdkCtx.Logger().Error("authority mint position recording failed (mint succeeded)",
			"recipient", msg.Recipient, "amount", msg.Amount, "error", err)
	}

	// Record a transaction with unique ID
	txid, err := k.Keeper.RecordTransaction(ctx, authStr, msg.Recipient, msg.Amount, "mint", "Authority mint")
	if err != nil {
		sdkCtx.Logger().Error("Failed to record mint transaction", "error", err)
	}

	return &types.MsgMintMallcoinResponse{TxId: txid}, nil
}
