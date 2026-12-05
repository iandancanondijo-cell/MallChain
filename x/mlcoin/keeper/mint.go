package keeper

import (
	"context"

	"marketplace/x/mlcoin/types"

	errorsmod "cosmossdk.io/errors"
	"sync/atomic"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

// MintToWallet mints Mallcoins to a user's wallet with integrated burning.
// The caller MUST ensure minting authorisation is established via WithMintingEnabled.
// Automatic burn: burn_rate_bps from emission state (e.g., 100 = 1% burn)
//
// Kept as the default-category entry point; see MintToWalletAs for the variant
// that records which activity the issuance came from.
func (k *Keeper) MintToWallet(ctx context.Context, address string, amount uint64) error {
	return k.MintToWalletAs(ctx, address, amount, PositionMint)
}

// MintToWalletAs is MintToWallet with the issuing activity attached, so the
// emission a mint creates is attributable on-chain rather than only to the
// month it happened in. Callers pass one of the Position* category constants
// ("mint" for a plain mint, "convert" for Mallpoints conversion, "buy" for a
// marketplace purchase, "reward" for staking rewards). An unrecognised category
// is recorded under "other"; it never rejects the mint, because a rejected
// ledger write would take a real issuance down with it.
func (k *Keeper) MintToWalletAs(ctx context.Context, address string, amount uint64, category string) error {
	// Re-entry guard prevents nested calls from bypassing WithMintingEnabled.
	if atomic.LoadInt32(&k.internalMinting) == 0 {
		return errorsmod.Wrap(types.ErrUnauthorized, "minting not enabled for this caller")
	}
	// Get emission state
	emissionState, err := k.EmissionState.Get(ctx)
	if err != nil {
		return errorsmod.Wrap(types.ErrInvalidSupply, "emission state not initialized")
	}

	// Get daily limit from emission state
	dailyLimit := emissionState.DailyLimit

	// Overflow-safe supply check
	newCirculating, err := safeAdd(emissionState.Circulating, amount)
	if err != nil {
		return errorsmod.Wrap(types.ErrInvalidSupply, "circulating supply overflow")
	}
	if newCirculating > emissionState.TotalSupply {
		return errorsmod.Wrap(types.ErrSupplyExhausted, "cannot mint more than total supply")
	}

	// Check daily limit
	if amount > dailyLimit {
		return errorsmod.Wrapf(
			types.ErrDailyLimitExceeded,
			"amount %d exceeds daily emission limit %d (base units, 1e6 per MLCNS)",
			amount, dailyLimit,
		)
	}

	// Monthly cap. EmittedTotal is reset to 0 by updateEmissionSchedule when
	// the calendar month rolls over, so comparing it against MonthlyCap inside
	// the same month is the cap's intended meaning — which only works now that
	// both sides are denominated in base units (see mlcnMicroUnits in
	// end_blocker.go). MonthlyCap == 0 means "no cap configured", matching the
	// zero-value state older fixtures rely on.
	if emissionState.MonthlyCap > 0 {
		used, err := safeAdd(emissionState.EmittedTotal, amount)
		if err != nil {
			return errorsmod.Wrap(types.ErrInvalidSupply, "emitted total overflow")
		}
		if used > emissionState.MonthlyCap {
			return errorsmod.Wrapf(
				types.ErrMonthlyCapExceeded,
				"month %d cap %d reached with %d emitted and %d requested (base units)",
				emissionState.CurrentMonth, emissionState.MonthlyCap, emissionState.EmittedTotal, amount,
			)
		}
	}

	// Get or create wallet balance
	walletBalance, err := k.WalletBalance.Get(ctx, address)
	if err != nil {
		walletBalance = types.WalletBalance{
			Address: address,
			Balance: 0,
			Locked:  0,
		}
	}

	// Calculate burn amount (automatic burning based on burn_rate_bps)
	burnAmount := amount * emissionState.BurnRateBps / 10000
	netAmount := amount - burnAmount

	// Overflow-safe balance update (net amount after burn)
	newBalance, err := safeAdd(walletBalance.Balance, netAmount)
	if err != nil {
		return errorsmod.Wrap(types.ErrInvalidSupply, "wallet balance overflow on mint")
	}
	walletBalance.Balance = newBalance
	if err := k.WalletBalance.Set(ctx, address, walletBalance); err != nil {
		return err
	}

	// Update circulating supply (only net amount counts toward circulating)
	newCirc := newCirculating - burnAmount
	emissionState.Circulating = newCirc
	emissionState.EmittedTotal += amount
	emissionState.BurnedTotal += burnAmount
	if err := k.EmissionState.Set(ctx, emissionState); err != nil {
		return err
	}

	// Record the issuance against the activity that caused it. Non-fatal by
	// design (same convention as RecordTransaction below): the coins are
	// already minted, and failing the message would strand value. A ledger
	// write failure shows up as drift in GetSupplyDrift rather than as a
	// silent gap.
	if err := k.RecordActivityPosition(ctx, ActivityDelta{
		Category: category,
		// The mint IS the settlement for this category, so it carries the
		// count. A handler that records further legs of the same trade (buy's
		// KES leg) passes 0 and adds only its own figures.
		Count:  1,
		Mlcn:   netAmount,
		Minted: amount,
		Burned: burnAmount,
	}); err != nil {
		sdkCtx := sdk.UnwrapSDKContext(ctx)
		sdkCtx.Logger().Error("mint position recording failed (mint succeeded)",
			"address", address, "amount", amount, "category", category, "error", err)
	}

	// Record mint transaction — surface errors for observability
	if _, err := k.RecordTransaction(ctx, "system", address, amount, "mint", "Minted from conversion or reward"); err != nil {
		sdkCtx := sdk.UnwrapSDKContext(ctx)
		sdkCtx.Logger().Info("mint recording failed (mint succeeded)", "address", address, "amount", amount, "error", err)
	}

	// Record burn transaction if any
	if burnAmount > 0 {
		if _, err := k.RecordTransaction(ctx, "system", "burn", burnAmount, "burn", "Auto-burn on mint"); err != nil {
			// Non-fatal log
		}
	}

	return nil
}
