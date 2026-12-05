package keeper

import (
	"context"
	"errors"

	"marketplace/x/mlcoin/types"

	"cosmossdk.io/collections"
	errorsmod "cosmossdk.io/errors"
	sdk "github.com/cosmos/cosmos-sdk/types"
)

func allowanceKey(owner, spender string) string {
	return owner + "|" + spender
}

// GetBalance returns the wallet balance for address, or 0 if no wallet exists.
func (k Keeper) GetBalance(ctx context.Context, address string) (uint64, error) {
	wallet, err := k.WalletBalance.Get(ctx, address)
	if err != nil {
		if errors.Is(err, collections.ErrNotFound) {
			return 0, nil
		}
		return 0, errorsmod.Wrap(err, "failed to read wallet balance")
	}
	return wallet.Balance, nil
}

// GetAllowance returns the current approved allowance from owner to spender.
func (k Keeper) GetAllowance(ctx context.Context, owner, spender string) (uint64, error) {
	allowance, err := k.Allowances.Get(ctx, allowanceKey(owner, spender))
	if err != nil {
		if errors.Is(err, collections.ErrNotFound) {
			return 0, nil
		}
		return 0, errorsmod.Wrap(err, "failed to read allowance")
	}

	return allowance, nil
}

// SetAllowance updates the approved allowance from owner to spender.
func (k Keeper) SetAllowance(ctx context.Context, owner, spender string, amount uint64) error {
	return k.Allowances.Set(ctx, allowanceKey(owner, spender), amount)
}

// Approve grants spender permission to transfer up to amount from owner's balance.
func (k Keeper) Approve(ctx context.Context, owner, spender string, amount uint64) error {
	if owner == "" || spender == "" {
		return errorsmod.Wrap(types.ErrInvalidRequest, "owner and spender must be specified")
	}

	if _, err := k.addressCodec.StringToBytes(owner); err != nil {
		return errorsmod.Wrap(err, "invalid owner address")
	}
	if _, err := k.addressCodec.StringToBytes(spender); err != nil {
		return errorsmod.Wrap(err, "invalid spender address")
	}

	return k.SetAllowance(ctx, owner, spender, amount)
}

// TransferFrom moves amount from owner to recipient using spender's allowance.
func (k Keeper) TransferFrom(ctx context.Context, owner, spender, recipient string, amount uint64) (string, error) {
	if amount == 0 {
		return "", errorsmod.Wrap(types.ErrInvalidRequest, "transfer amount must be greater than zero")
	}

	if _, err := k.addressCodec.StringToBytes(owner); err != nil {
		return "", errorsmod.Wrap(err, "invalid owner address")
	}
	if _, err := k.addressCodec.StringToBytes(spender); err != nil {
		return "", errorsmod.Wrap(err, "invalid spender address")
	}
	if _, err := k.addressCodec.StringToBytes(recipient); err != nil {
		return "", errorsmod.Wrap(err, "invalid recipient address")
	}

	allowance, err := k.GetAllowance(ctx, owner, spender)
	if err != nil {
		return "", err
	}
	if allowance < amount {
		return "", errorsmod.Wrap(types.ErrInsufficientAllowance, "allowance too low")
	}

	ownerWallet, err := k.WalletBalance.Get(ctx, owner)
	if err != nil {
		return "", errorsmod.Wrap(types.ErrWalletNotFound, "owner wallet not found")
	}
	if ownerWallet.Balance < amount {
		return "", errorsmod.Wrap(types.ErrInsufficientBalance, "owner has insufficient balance")
	}

	recipientWallet, err := k.WalletBalance.Get(ctx, recipient)
	if err != nil {
		recipientWallet = types.WalletBalance{Address: recipient, Balance: 0}
	}

	// Update allowance BEFORE updating balances to prevent reentrancy attacks
	// This follows the checks-effects-interactions pattern
	if err := k.SetAllowance(ctx, owner, spender, allowance-amount); err != nil {
		return "", errorsmod.Wrap(err, "failed to update allowance")
	}

	ownerWallet.Balance -= amount
	recipientWallet.Balance += amount

	if err := k.WalletBalance.Set(ctx, owner, ownerWallet); err != nil {
		return "", errorsmod.Wrap(err, "failed to update owner balance")
	}
	if err := k.WalletBalance.Set(ctx, recipient, recipientWallet); err != nil {
		return "", errorsmod.Wrap(err, "failed to update recipient balance")
	}

	sdkCtx := sdk.UnwrapSDKContext(ctx)
	txID, err := k.RecordTransaction(ctx, owner, recipient, amount, "transfer_from", "Allowed transfer")
	if err != nil {
		sdkCtx.Logger().Error("Failed to record transfer_from transaction", "error", err)
	}

	// Every balance-moving path has to update the activity position ledger too,
	// otherwise the ledger's transfer row under-reports what actually moved and
	// the supply-position check starts blaming the drain on the paths that did
	// record themselves. An allowance-mediated transfer is still a transfer.
	if err := k.RecordActivityPosition(ctx, ActivityDelta{
		Category: PositionTransfer,
		Count:    1,
		Mlcn:     amount,
	}); err != nil {
		sdkCtx.Logger().Error("transfer_from position recording failed (transfer succeeded)",
			"owner", owner, "spender", spender, "amount", amount, "error", err)
	}

	return txID, nil
}
