package keeper

import (
	"context"
	"fmt"
	"time"

	"cosmossdk.io/collections"
	cosmossdkerrors "cosmossdk.io/errors"
	"cosmossdk.io/math"
	corestore "cosmossdk.io/core/store"
	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"

	"marketplace/x/marketplace/types"
)

type Keeper struct {
	storeService corestore.KVStoreService
	cdc          codec.Codec
	bankKeeper   types.BankKeeper
	// authority is the only address allowed to arbitrate a disputed escrow
	// (MsgResolveDispute). It is wired to the governance module account in
	// app/custom_modules.go, so a dispute can only be decided by a passed
	// governance proposal, not by an operator key.
	authority []byte

	Schema    collections.Schema
	Escrows   collections.Map[string, types.Escrow]
	EscrowSeq collections.Sequence
}

func NewKeeper(
	storeService corestore.KVStoreService,
	cdc codec.Codec,
	bankKeeper types.BankKeeper,
	authority []byte,
) Keeper {
	sb := collections.NewSchemaBuilder(storeService)

	k := Keeper{
		storeService: storeService,
		cdc:          cdc,
		bankKeeper:   bankKeeper,
		authority:    authority,
		Escrows:      collections.NewMap(sb, []byte(types.EscrowStateKey), "escrows", collections.StringKey, codec.CollValue[types.Escrow](cdc)),
		EscrowSeq:    collections.NewSequence(sb, collections.NewPrefix(types.EscrowSeqKey), "escrow_seq"),
	}

	schema, err := sb.Build()
	if err != nil {
		panic(err)
	}
	k.Schema = schema

	return k
}

// CreateEscrow creates a new escrow and locks funds from buyer
func (k Keeper) CreateEscrow(sdkCtx sdk.Context, buyer, seller, amount, denom, description string, disputeWindowSeconds uint64) (string, error) {
	amountInt, ok := math.NewIntFromString(amount)
	if !ok {
		return "", cosmossdkerrors.Wrap(types.ErrInvalidAmount, "invalid amount format")
	}

	if amountInt.IsNegative() || amountInt.IsZero() {
		return "", cosmossdkerrors.Wrap(types.ErrInvalidAmount, "amount must be positive")
	}

	buyerAddr, err := sdk.AccAddressFromBech32(buyer)
	if err != nil {
		return "", cosmossdkerrors.Wrap(types.ErrInvalidAmount, "invalid buyer address")
	}

	_, err = sdk.AccAddressFromBech32(seller)
	if err != nil {
		return "", cosmossdkerrors.Wrap(types.ErrInvalidAmount, "invalid seller address")
	}

	// sdk.NewCoin below panics on a malformed denom (ValidateDenom fails) —
	// checking first turns a would-be chain-halting panic into an ordinary
	// rejected transaction.
	if err := sdk.ValidateDenom(denom); err != nil {
		return "", cosmossdkerrors.Wrap(types.ErrInvalidAmount, "invalid denom")
	}

	coins := sdk.NewCoins(sdk.NewCoin(denom, amountInt))

	// Transfer funds from buyer to module account
	if err := k.bankKeeper.SendCoinsFromAccountToModule(sdkCtx, buyerAddr, types.ModuleName, coins); err != nil {
		return "", cosmossdkerrors.Wrap(types.ErrInsufficientBalance, err.Error())
	}

	escrow := types.Escrow{
		Buyer:         buyer,
		Seller:        seller,
		Amount:        amount,
		Denom:         denom,
		Description:   description,
		Status:        types.StatusHeld,
		LockedFunds:   amount,
		CreatedAt:     sdkCtx.BlockTime().Unix(),
		ReleaseTime:   0,
		DisputeWindow: int64(disputeWindowSeconds),
	}

	// Block height + BlockTime() alone can collide: BlockTime() returns the
	// same value for every tx within one block, so two escrows created by
	// the same buyer in the same block previously produced identical IDs
	// and the second Escrows.Set silently overwrote the first. A monotonic
	// on-chain sequence can't collide regardless of how many escrows land
	// in the same block.
	seq, err := k.EscrowSeq.Next(sdkCtx)
	if err != nil {
		return "", err
	}
	escrowID := fmt.Sprintf("%s-%d-%d-%d", buyer, sdkCtx.BlockHeight(), sdkCtx.BlockTime().UnixNano(), seq)
	escrow.Id = escrowID

	if err := k.Escrows.Set(sdkCtx, escrowID, escrow); err != nil {
		// Refund if escrow creation fails
		_ = k.bankKeeper.SendCoinsFromModuleToAccount(sdkCtx, types.ModuleName, buyerAddr, coins)
		return "", err
	}

	sdkCtx.EventManager().EmitEvents(sdk.Events{
		sdk.NewEvent(
			"escrow_created",
			sdk.NewAttribute("escrow_id", escrowID),
			sdk.NewAttribute("buyer", buyer),
			sdk.NewAttribute("seller", seller),
			sdk.NewAttribute("amount", amount),
			sdk.NewAttribute("denom", denom),
		),
	})

	return escrowID, nil
}

// ReleaseFunds releases escrow funds to seller after optional dispute window
func (k Keeper) ReleaseFunds(sdkCtx sdk.Context, escrowID string, releaseBy string) error {
	escrow, err := k.Escrows.Get(sdkCtx, escrowID)
	if err != nil {
		return cosmossdkerrors.Wrap(types.ErrEscrowNotFound, fmt.Sprintf("escrow %s not found", escrowID))
	}

	if releaseBy != escrow.Buyer {
		return cosmossdkerrors.Wrap(types.ErrUnauthorized, "only the escrow's buyer can release funds")
	}

	if escrow.Status != types.StatusHeld && escrow.Status != types.StatusDisputed {
		return cosmossdkerrors.Wrap(types.ErrInvalidStatus, "escrow not in releasable state")
	}

	if escrow.Status == types.StatusReleased || escrow.Status == types.StatusRefunded {
		return cosmossdkerrors.Wrap(types.ErrAlreadyResolved, "escrow already resolved")
	}

	// If there was a dispute, check if dispute window has passed
	if escrow.Status == types.StatusDisputed {
		if escrow.ReleaseTime > 0 && sdkCtx.BlockTime().Unix() < escrow.ReleaseTime {
			return cosmossdkerrors.Wrap(types.ErrDisputePeriodPassed, "dispute resolution period not yet elapsed")
		}
	}

	escrow.Status = types.StatusReleased
	if err := k.Escrows.Set(sdkCtx, escrowID, escrow); err != nil {
		return err
	}

	amountInt, _ := math.NewIntFromString(escrow.Amount)
	coins := sdk.NewCoins(sdk.NewCoin(escrow.Denom, amountInt))

	sellerAddr, err := sdk.AccAddressFromBech32(escrow.Seller)
	if err != nil {
		return err
	}

	// Release funds to seller
	if err := k.bankKeeper.SendCoinsFromModuleToAccount(sdkCtx, types.ModuleName, sellerAddr, coins); err != nil {
		// Rollback status on failure
		escrow.Status = types.StatusHeld
		_ = k.Escrows.Set(sdkCtx, escrowID, escrow)
		return err
	}

	sdkCtx.EventManager().EmitEvents(sdk.Events{
		sdk.NewEvent(
			"escrow_released",
			sdk.NewAttribute("escrow_id", escrowID),
			sdk.NewAttribute("seller", escrow.Seller),
			sdk.NewAttribute("amount", escrow.Amount),
		),
	})

	return nil
}

// RefundBuyer refunds escrow funds back to buyer. requestedBy must be the
// escrow's seller — the counterparty who is giving up their claim to the
// held funds by agreeing to the refund.
func (k Keeper) RefundBuyer(sdkCtx sdk.Context, escrowID string, requestedBy string) error {
	escrow, err := k.Escrows.Get(sdkCtx, escrowID)
	if err != nil {
		return cosmossdkerrors.Wrap(types.ErrEscrowNotFound, fmt.Sprintf("escrow %s not found", escrowID))
	}

	if requestedBy != escrow.Seller {
		return cosmossdkerrors.Wrap(types.ErrUnauthorized, "only the escrow's seller can approve a refund")
	}

	// Allow refund in any state except released/refunded
	if escrow.Status == types.StatusReleased || escrow.Status == types.StatusRefunded {
		return cosmossdkerrors.Wrap(types.ErrAlreadyResolved, "escrow already resolved")
	}

	escrow.Status = types.StatusRefunded
	if err := k.Escrows.Set(sdkCtx, escrowID, escrow); err != nil {
		return err
	}

	amountInt, _ := math.NewIntFromString(escrow.Amount)
	coins := sdk.NewCoins(sdk.NewCoin(escrow.Denom, amountInt))

	buyerAddr, err := sdk.AccAddressFromBech32(escrow.Buyer)
	if err != nil {
		return err
	}

	// Refund funds to buyer
	if err := k.bankKeeper.SendCoinsFromModuleToAccount(sdkCtx, types.ModuleName, buyerAddr, coins); err != nil {
		// Rollback status on failure
		escrow.Status = types.StatusHeld
		_ = k.Escrows.Set(sdkCtx, escrowID, escrow)
		return err
	}

	sdkCtx.EventManager().EmitEvents(sdk.Events{
		sdk.NewEvent(
			"escrow_refunded",
			sdk.NewAttribute("escrow_id", escrowID),
			sdk.NewAttribute("buyer", escrow.Buyer),
			sdk.NewAttribute("amount", escrow.Amount),
		),
	})

	return nil
}

// GetAuthority returns the configured arbitration authority address.
func (k Keeper) GetAuthority() []byte {
	return k.authority
}

// ResolveDispute settles a disputed escrow in the arbiter's chosen direction.
//
// Only the module's configured arbitration authority (governance in app
// wiring) may call this — it is the third path for a dispute that neither
// party resolves through the buyer-release or seller-refund paths. The escrow
// must be in StatusDisputed so an arbiter cannot short-circuit an ordinary
// held escrow, and the status transition + bank transfer are rolled back
// together if the transfer fails.
func (k Keeper) ResolveDispute(sdkCtx sdk.Context, escrowID, arbiter string, resolution types.DisputeResolution, note string) error {
	escrow, err := k.Escrows.Get(sdkCtx, escrowID)
	if err != nil {
		return cosmossdkerrors.Wrap(types.ErrEscrowNotFound, fmt.Sprintf("escrow %s not found", escrowID))
	}

	arbiterAddr, err := sdk.AccAddressFromBech32(arbiter)
	if err != nil {
		return cosmossdkerrors.Wrap(types.ErrInvalidRequest, "invalid arbiter address")
	}
	if len(k.authority) == 0 || !arbiterAddr.Equals(sdk.AccAddress(k.authority)) {
		return cosmossdkerrors.Wrap(types.ErrUnauthorized, "only the marketplace arbiter can resolve a dispute")
	}

	if escrow.Status != types.StatusDisputed {
		return cosmossdkerrors.Wrap(types.ErrInvalidStatus, "escrow is not in dispute")
	}

	var recipient, newStatus string
	switch resolution {
	case types.DISPUTE_RESOLUTION_RELEASE_SELLER:
		recipient, newStatus = escrow.Seller, types.StatusReleased
	case types.DISPUTE_RESOLUTION_REFUND_BUYER:
		recipient, newStatus = escrow.Buyer, types.StatusRefunded
	default:
		return cosmossdkerrors.Wrap(types.ErrInvalidRequest, "unsupported dispute resolution")
	}

	amountInt, ok := math.NewIntFromString(escrow.Amount)
	if !ok || !amountInt.IsPositive() {
		return cosmossdkerrors.Wrap(types.ErrInvalidAmount, "stored escrow amount is not a positive integer")
	}

	recipientAddr, err := sdk.AccAddressFromBech32(recipient)
	if err != nil {
		return err
	}

	previous := escrow
	escrow.Status = newStatus
	escrow.LockedFunds = "0"
	escrow.ReleaseTime = sdkCtx.BlockTime().Unix()
	if err := k.Escrows.Set(sdkCtx, escrowID, escrow); err != nil {
		return err
	}

	coins := sdk.NewCoins(sdk.NewCoin(escrow.Denom, amountInt))
	if err := k.bankKeeper.SendCoinsFromModuleToAccount(sdkCtx, types.ModuleName, recipientAddr, coins); err != nil {
		// Roll back the whole record, not just the status.
		_ = k.Escrows.Set(sdkCtx, escrowID, previous)
		return err
	}

	attrs := []sdk.Attribute{
		sdk.NewAttribute("escrow_id", escrowID),
		sdk.NewAttribute("arbiter", arbiter),
		sdk.NewAttribute("resolution", resolution.String()),
		sdk.NewAttribute("recipient", recipient),
		sdk.NewAttribute("amount", escrow.Amount),
		sdk.NewAttribute("denom", escrow.Denom),
	}
	if note != "" {
		attrs = append(attrs, sdk.NewAttribute("note", note))
	}
	sdkCtx.EventManager().EmitEvents(sdk.Events{
		sdk.NewEvent("escrow_resolved", attrs...),
	})

	return nil
}

// OpenDispute opens a dispute on an escrow, starting the dispute window
func (k Keeper) OpenDispute(sdkCtx sdk.Context, escrowID string, opener string) error {
	escrow, err := k.Escrows.Get(sdkCtx, escrowID)
	if err != nil {
		return cosmossdkerrors.Wrap(types.ErrEscrowNotFound, fmt.Sprintf("escrow %s not found", escrowID))
	}

	// Only buyer can dispute (they haven't received goods/services)
	if opener != escrow.Buyer {
		return cosmossdkerrors.Wrap(types.ErrUnauthorized, "only buyer can open dispute")
	}

	if escrow.Status != types.StatusHeld {
		return cosmossdkerrors.Wrap(types.ErrInvalidStatus, "escrow not in held state")
	}

	escrow.Status = types.StatusDisputed
	// Set release time to current time + dispute window
	escrow.ReleaseTime = sdkCtx.BlockTime().Add(time.Duration(escrow.DisputeWindow) * time.Second).Unix()

	if err := k.Escrows.Set(sdkCtx, escrowID, escrow); err != nil {
		return err
	}

	sdkCtx.EventManager().EmitEvents(sdk.Events{
		sdk.NewEvent(
			"escrow_disputed",
			sdk.NewAttribute("escrow_id", escrowID),
			sdk.NewAttribute("opener", opener),
			sdk.NewAttribute("resolution_time", fmt.Sprintf("%d", escrow.ReleaseTime)),
		),
	})

	return nil
}

// GetEscrow returns escrow details
func (k Keeper) GetEscrow(sdkCtx sdk.Context, escrowID string) (types.Escrow, error) {
	escrow, err := k.Escrows.Get(sdkCtx, escrowID)
	return escrow, err
}

// GetAllEscrows returns all escrows (for query server)
func (k Keeper) GetAllEscrows(sdkCtx sdk.Context) ([]types.Escrow, error) {
	var escrows []types.Escrow
	err := k.Escrows.Walk(sdkCtx, nil, func(key string, escrow types.Escrow) (bool, error) {
		escrows = append(escrows, escrow)
		return false, nil
	})
	return escrows, err
}

func (k Keeper) InitGenesis(ctx context.Context, genState types.GenesisState) error {
	for _, escrow := range genState.Escrows {
		if err := k.Escrows.Set(ctx, escrow.Id, escrow); err != nil {
			return err
		}
	}
	return nil
}

func (k Keeper) ExportGenesis(ctx context.Context) (types.GenesisState, error) {
	escrows, err := k.GetAllEscrows(sdk.UnwrapSDKContext(ctx))
	if err != nil {
		return types.GenesisState{}, err
	}
	return types.GenesisState{Escrows: escrows}, nil
}