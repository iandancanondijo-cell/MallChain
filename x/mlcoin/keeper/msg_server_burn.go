package keeper

import (
	"context"
	"fmt"

	"marketplace/x/mlcoin/types"

	errorsmod "cosmossdk.io/errors"
	sdk "github.com/cosmos/cosmos-sdk/types"
)

// BurnMallcoin permanently destroys MLCN held by the signer's own wallet.
//
// Why self-burn only: the message carries no `from` other than the signer, so
// there is nothing to authorize beyond "you may destroy your own coins". That
// is what lets this run without a governance authority while still being
// unexploitable — nobody can burn someone else's balance, and a burn can never
// mint, so EmissionState.Circulating can only move toward BurnedTotal.
//
// Why the module ledger and not x/bank: MLCNS balances live in WalletBalance
// (MsgBuyMallcoin/TransferMallcoin/SellMallcoin all move that ledger and never
// touch bank coins), so a bank BurnCoins would destroy something that is not
// the token being burned. The authoritative supply figure is therefore
// EmissionState, and it is updated here in the same transaction as the debit —
// a burn that leaves circulating supply unchanged would be worse than no burn,
// because the cash-out burn rate is derived from that supply.
//
// The cash-out settlement path uses this for the burn share of a sale: the
// holder's MLCNS arrives at the treasury/operator wallet by
// MsgTransferMallcoin, and the operator key then burns the policy percentage
// and keeps the remainder as treasury backing.
func (k msgServer) BurnMallcoin(ctx context.Context, msg *types.MsgBurnMallcoin) (*types.MsgBurnMallcoinResponse, error) {
	if msg.Amount == 0 {
		return nil, errorsmod.Wrap(types.ErrInvalidRequest, "burn amount must be > 0")
	}
	if _, err := k.addressCodec.StringToBytes(msg.Creator); err != nil {
		return nil, errorsmod.Wrap(err, "invalid burner address")
	}
	sdkCtx := sdk.UnwrapSDKContext(ctx)

	wallet, err := k.Keeper.WalletBalance.Get(ctx, msg.Creator)
	if err != nil {
		return nil, errorsmod.Wrapf(types.ErrWalletNotFound, "no wallet for %s", msg.Creator)
	}

	// Release matured vesting first, exactly as MsgTransferMallcoin does, so a
	// wallet whose lock has already expired is not frozen out of burning its
	// own coins.
	if wallet.Locked > 0 && wallet.UnlockTime > 0 && sdkCtx.BlockTime().Unix() >= wallet.UnlockTime {
		wallet.Balance += wallet.Locked
		wallet.Locked = 0
		wallet.UnlockTime = 0
		if err := k.Keeper.WalletBalance.Set(ctx, msg.Creator, wallet); err != nil {
			return nil, errorsmod.Wrap(err, "failed to release vested tokens before burn")
		}
	}

	// A wallet with vesting-locked coins must burn from the unlocked part only.
	// Rather than silently choosing which bucket to take from (which would
	// corrupt the vesting schedule accounting), refuse and let the caller burn
	// after the vesting release, same rule as MsgTransferMallcoin.
	if wallet.Locked > 0 {
		return nil, errorsmod.Wrap(types.ErrLockedFunds, "cannot burn from a wallet with locked funds")
	}

	// The < comparison (rather than a subtraction) keeps this overflow-safe:
	// msg.Amount is bounded by the existing balance once it passes.
	if wallet.Balance < msg.Amount {
		return nil, errorsmod.Wrapf(
			types.ErrInsufficientBalance,
			"cannot burn %d, wallet holds %d",
			msg.Amount, wallet.Balance,
		)
	}

	// Read and validate the supply bookkeeping BEFORE writing anything, so a
	// rejected burn cannot leave the debit and the emission counters in
	// different states even outside the tx branch machinery.
	emission, err := k.Keeper.EmissionState.Get(ctx)
	if err != nil {
		// Fail closed: no emission state means no provable supply accounting,
		// so the burn would destroy coins while leaving the figure the
		// cash-out burn rate is derived from untouched.
		return nil, errorsmod.Wrap(types.ErrInvalidSupply, "emission state not initialized")
	}
	newCirculating, err := safeSub(emission.Circulating, msg.Amount)
	if err != nil {
		return nil, errorsmod.Wrap(types.ErrInvalidSupply, "burn exceeds circulating supply")
	}
	newBurnedTotal, err := safeAdd(emission.BurnedTotal, msg.Amount)
	if err != nil {
		return nil, errorsmod.Wrap(types.ErrInvalidSupply, "burned total overflow")
	}

	// Everything above is validation; from here the two writes either both
	// happen or the message fails with them discarded.
	newBalance, err := safeSub(wallet.Balance, msg.Amount)
	if err != nil {
		return nil, errorsmod.Wrap(err, "burned amount exceeds wallet balance")
	}
	wallet.Balance = newBalance
	if err := k.Keeper.WalletBalance.Set(ctx, msg.Creator, wallet); err != nil {
		return nil, errorsmod.Wrap(err, "failed to update wallet balance after burn")
	}

	emission.Circulating = newCirculating
	emission.BurnedTotal = newBurnedTotal
	if err := k.Keeper.EmissionState.Set(ctx, emission); err != nil {
		return nil, errorsmod.Wrap(err, "failed to update emission state after burn")
	}

	memo := msg.Memo
	if memo == "" {
		memo = "On-chain burn"
	}

	// Record the destruction in the activity position ledger. This is the
	// figure the backend's burn-parity check reads from the chain, instead of
	// only trusting the backend's own TreasuryLedger rows about whether a
	// cash-out's burn share really left circulation.
	if err := k.Keeper.RecordActivityPosition(ctx, ActivityDelta{
		Category: PositionBurn,
		Count:    1,
		Burned:   msg.Amount,
	}); err != nil {
		sdkCtx.Logger().Error("burn position recording failed (burn succeeded)",
			"burner", msg.Creator, "amount", msg.Amount, "error", err)
	}

	// Recorded like every other value movement so the explorer, /api/tx/history
	// and the treasury reconciliation read the burn from the chain instead of
	// only from the backend's own ledger. Non-fatal, as elsewhere: the coins
	// are already provably destroyed.
	txID, err := k.Keeper.RecordTransaction(ctx, msg.Creator, "burn", msg.Amount, "burn", memo)
	if err != nil {
		sdkCtx.Logger().Info("burn transaction recording failed (burn succeeded)",
			"burner", msg.Creator, "amount", msg.Amount, "error", err)
	}

	sdkCtx.EventManager().EmitEvent(sdk.NewEvent(
		types.EventTypeBurn,
		sdk.NewAttribute(sdk.AttributeKeyModule, types.ModuleName),
		sdk.NewAttribute(types.AttributeKeyFrom, msg.Creator),
		sdk.NewAttribute(types.AttributeKeyAmount, fmt.Sprintf("%d", msg.Amount)),
		sdk.NewAttribute(types.AttributeKeyBurnedTotal, fmt.Sprintf("%d", emission.BurnedTotal)),
		sdk.NewAttribute(types.AttributeKeyTxID, txID),
	))

	sdkCtx.Logger().Info("mallcoin burned",
		"burner", msg.Creator,
		"amount", msg.Amount,
		"circulating", emission.Circulating,
		"burned_total", emission.BurnedTotal,
	)

	return &types.MsgBurnMallcoinResponse{TxId: txID, BurnedTotal: emission.BurnedTotal}, nil
}
