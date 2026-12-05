package keeper

import (
	"context"
	"fmt"
	"strings"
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

	Schema    collections.Schema
	Escrows   collections.Map[string, types.Escrow]
	EscrowSeq collections.Sequence

	Listings      collections.Map[string, types.Listing]
	ListingsBySku collections.Map[string, string]
	ListingSeq    collections.Sequence
}

func NewKeeper(
	storeService corestore.KVStoreService,
	cdc codec.Codec,
	bankKeeper types.BankKeeper,
) Keeper {
	sb := collections.NewSchemaBuilder(storeService)

	k := Keeper{
		storeService:  storeService,
		cdc:           cdc,
		bankKeeper:    bankKeeper,
		Escrows:       collections.NewMap(sb, []byte(types.EscrowStateKey), "escrows", collections.StringKey, codec.CollValue[types.Escrow](cdc)),
		EscrowSeq:     collections.NewSequence(sb, collections.NewPrefix(types.EscrowSeqKey), "escrow_seq"),
		Listings:      collections.NewMap(sb, []byte(types.ListingStateKey), "listings", collections.StringKey, codec.CollValue[types.Listing](cdc)),
		ListingsBySku: collections.NewMap(sb, []byte(types.ListingSkuKey), "listings_by_sku", collections.StringKey, collections.StringValue),
		ListingSeq:    collections.NewSequence(sb, collections.NewPrefix(types.ListingSeqKey), "listing_seq"),
	}

	schema, err := sb.Build()
	if err != nil {
		panic(err)
	}
	k.Schema = schema

	return k
}

// CreateEscrowParams carries MsgCreateEscrow into the keeper. It is a struct
// rather than nine positional strings because two of the windows silently
// change who can take the money, and a call site that swapped them by accident
// must not compile.
type CreateEscrowParams struct {
	Buyer                string
	Seller               string
	Amount               string
	Denom                string
	Description          string
	DisputeWindowSeconds uint64
	// ListingID binds the payment to a chain-minted listing. When it is set the
	// listing must exist, be active, and belong to this seller.
	ListingID string
	// ConfirmWindowSeconds is how long the buyer has to dispute a recorded
	// delivery before the seller may collect. 0 selects the default.
	ConfirmWindowSeconds uint64
	// RefundWindowSeconds is how long the seller has to deliver at all before
	// the buyer may reclaim the funds on their own. 0 selects the default.
	RefundWindowSeconds uint64
	// RequireFulfillment is the rule the escrow enforces: no payment until the
	// seller records delivery (goods) or completion (service). It is forced on
	// for any escrow bound to a listing.
	RequireFulfillment bool
}

// CreateEscrow creates a new escrow and locks funds from buyer
func (k Keeper) CreateEscrow(sdkCtx sdk.Context, p CreateEscrowParams) (string, error) {
	amountInt, ok := math.NewIntFromString(p.Amount)
	if !ok {
		return "", cosmossdkerrors.Wrap(types.ErrInvalidAmount, "invalid amount format")
	}

	if amountInt.IsNegative() || amountInt.IsZero() {
		return "", cosmossdkerrors.Wrap(types.ErrInvalidAmount, "amount must be positive")
	}

	buyerAddr, err := sdk.AccAddressFromBech32(p.Buyer)
	if err != nil {
		return "", cosmossdkerrors.Wrap(types.ErrInvalidAmount, "invalid buyer address")
	}

	sellerAddr, err := sdk.AccAddressFromBech32(p.Seller)
	if err != nil {
		return "", cosmossdkerrors.Wrap(types.ErrInvalidAmount, "invalid seller address")
	}

	// sdk.NewCoin below panics on a malformed denom (ValidateDenom fails) —
	// checking first turns a would-be chain-halting panic into an ordinary
	// rejected transaction.
	if err := sdk.ValidateDenom(p.Denom); err != nil {
		return "", cosmossdkerrors.Wrap(types.ErrInvalidAmount, "invalid denom")
	}

	// A payment that claims to be for a listing has to be for a *real* one,
	// owned by the seller actually being paid. Without this, "escrow references
	// MLCL-000042" would be a free-text field a scammer could point at somebody
	// else's product to look legitimate.
	var listing types.Listing
	if p.ListingID != "" {
		listing, err = k.Listings.Get(sdkCtx, p.ListingID)
		if err != nil {
			return "", cosmossdkerrors.Wrapf(types.ErrListingNotFound, "listing %s", p.ListingID)
		}
		if listing.State != types.ListingState_LISTING_STATE_ACTIVE {
			return "", cosmossdkerrors.Wrapf(types.ErrListingNotActive, "listing %s", p.ListingID)
		}
		owner, ownerErr := sdk.AccAddressFromBech32(listing.Seller)
		if ownerErr != nil || !owner.Equals(sellerAddr) {
			return "", cosmossdkerrors.Wrap(types.ErrUnauthorized, "listing belongs to a different seller")
		}
		// Any purchase of a catalog item is gated. A caller cannot opt out by
		// leaving the flag off.
		p.RequireFulfillment = true
	}

	confirmWindow, err := resolveWindow(p.ConfirmWindowSeconds, types.DefaultConfirmWindowSeconds, types.MaxConfirmWindowSeconds, "confirm_window_seconds")
	if err != nil {
		return "", err
	}
	refundWindow, err := resolveWindow(p.RefundWindowSeconds, types.DefaultRefundWindowSeconds, types.MaxRefundWindowSeconds, "refund_window_seconds")
	if err != nil {
		return "", err
	}

	coins := sdk.NewCoins(sdk.NewCoin(p.Denom, amountInt))

	// Transfer funds from buyer to module account
	if err := k.bankKeeper.SendCoinsFromAccountToModule(sdkCtx, buyerAddr, types.ModuleName, coins); err != nil {
		return "", cosmossdkerrors.Wrap(types.ErrInsufficientBalance, err.Error())
	}

	now := sdkCtx.BlockTime().Unix()
	escrow := types.Escrow{
		Buyer:                buyerAddr.String(),
		Seller:               sellerAddr.String(),
		Amount:               p.Amount,
		Denom:                p.Denom,
		Description:          p.Description,
		Status:               types.StatusHeld,
		LockedFunds:          p.Amount,
		CreatedAt:            now,
		ReleaseTime:          0,
		DisputeWindow:        int64(p.DisputeWindowSeconds),
		ListingId:            p.ListingID,
		RequireFulfillment:   p.RequireFulfillment,
		FulfilledAt:          0,
		FulfillmentNote:      "",
		ConfirmDeadline:      0,
		ConfirmWindowSeconds: int64(confirmWindow),
		// The refund clock only protects a buyer against a silent seller on a
		// gated escrow; an ungated one keeps today's two-party behaviour.
		RefundAfter: gateTime(p.RequireFulfillment, now+int64(refundWindow)),
	}

	// Block height + BlockTime() alone can collide: BlockTime() returns the
	// same value for every tx within one block, so two escrows created by
	// the same buyer in the same block previously produced identical IDs
	// and the second Escrows.Set silently overwrote the first. A monotonic
	// on-chain sequence can't collide regardless of how many escrows land
	// in the same block.
	seq, err := k.EscrowSeq.Next(sdkCtx)
	if err != nil {
		return "", k.abortCreateEscrow(sdkCtx, buyerAddr, coins, err)
	}
	escrowID := fmt.Sprintf("%s-%d-%d-%d", escrow.Buyer, sdkCtx.BlockHeight(), sdkCtx.BlockTime().UnixNano(), seq)
	escrow.Id = escrowID

	if err := k.Escrows.Set(sdkCtx, escrowID, escrow); err != nil {
		return "", k.abortCreateEscrow(sdkCtx, buyerAddr, coins, err)
	}

	events := sdk.Events{sdk.NewEvent(
		"escrow_created",
		sdk.NewAttribute("escrow_id", escrowID),
		sdk.NewAttribute("buyer", escrow.Buyer),
		sdk.NewAttribute("seller", escrow.Seller),
		sdk.NewAttribute("amount", escrow.Amount),
		sdk.NewAttribute("denom", escrow.Denom),
	)}
	if p.ListingID != "" {
		events = append(events, sdk.NewEvent(
			"escrow_bound_to_listing",
			sdk.NewAttribute("escrow_id", escrowID),
			sdk.NewAttribute("listing_id", p.ListingID),
			sdk.NewAttribute("sku", listing.Sku),
			sdk.NewAttribute("kind", kindLabel(listing.Kind)),
		))
	}
	sdkCtx.EventManager().EmitEvents(events)

	return escrowID, nil
}

// MarkFulfilled is the seller recording that the goods arrived or the job was
// done. Until this lands on a gated escrow, the chain will not pay out.
func (k Keeper) MarkFulfilled(sdkCtx sdk.Context, escrowID, seller, note string) (types.Escrow, error) {
	escrow, err := k.Escrows.Get(sdkCtx, escrowID)
	if err != nil {
		return types.Escrow{}, cosmossdkerrors.Wrap(types.ErrEscrowNotFound, fmt.Sprintf("escrow %s not found", escrowID))
	}

	sellerAddr, err := sdk.AccAddressFromBech32(seller)
	if err != nil {
		return types.Escrow{}, cosmossdkerrors.Wrap(types.ErrInvalidRequest, "invalid seller address")
	}
	owner, err := sdk.AccAddressFromBech32(escrow.Seller)
	if err != nil || !owner.Equals(sellerAddr) {
		return types.Escrow{}, cosmossdkerrors.Wrap(types.ErrUnauthorized, "only the escrow's seller can record delivery")
	}

	if escrow.Status != types.StatusHeld {
		return types.Escrow{}, cosmossdkerrors.Wrap(types.ErrInvalidStatus, "escrow not in held state")
	}

	if escrow.FulfilledAt > 0 {
		return types.Escrow{}, cosmossdkerrors.Wrapf(types.ErrAlreadyResolved, "delivery for escrow %s was already recorded", escrowID)
	}

	note = trimNote(note)
	now := sdkCtx.BlockTime().Unix()
	window := escrow.ConfirmWindowSeconds
	if window <= 0 {
		window = types.DefaultConfirmWindowSeconds
	}

	escrow.FulfilledAt = now
	escrow.FulfillmentNote = note
	escrow.ConfirmDeadline = now + window

	if err := k.Escrows.Set(sdkCtx, escrowID, escrow); err != nil {
		return types.Escrow{}, err
	}

	sdkCtx.EventManager().EmitEvents(sdk.Events{
		sdk.NewEvent(
			"escrow_fulfilled",
			sdk.NewAttribute("escrow_id", escrowID),
			sdk.NewAttribute("listing_id", escrow.ListingId),
			sdk.NewAttribute("seller", escrow.Seller),
			sdk.NewAttribute("note", note),
			sdk.NewAttribute("confirm_deadline", fmt.Sprintf("%d", escrow.ConfirmDeadline)),
		),
	})

	return escrow, nil
}

// ReleaseFunds releases escrow funds to seller after optional dispute window
func (k Keeper) ReleaseFunds(sdkCtx sdk.Context, escrowID string, releaseBy string) error {
	escrow, err := k.Escrows.Get(sdkCtx, escrowID)
	if err != nil {
		return cosmossdkerrors.Wrap(types.ErrEscrowNotFound, fmt.Sprintf("escrow %s not found", escrowID))
	}

	buyerAddr, err := sdk.AccAddressFromBech32(releaseBy)
	if err != nil {
		return cosmossdkerrors.Wrap(types.ErrInvalidRequest, "invalid release_by address")
	}
	owner, err := sdk.AccAddressFromBech32(escrow.Buyer)
	if err != nil || !owner.Equals(buyerAddr) {
		return cosmossdkerrors.Wrap(types.ErrUnauthorized, "only the escrow's buyer can release funds")
	}

	if escrow.Status != types.StatusHeld && escrow.Status != types.StatusDisputed {
		return cosmossdkerrors.Wrap(types.ErrInvalidStatus, "escrow not in releasable state")
	}

	// The rule this module exists for: the buyer's money stays in custody until
	// the seller has put delivery (goods) or completion (service) on the record.
	// A buyer who still wants to pay early is not blocked by the chain — they
	// sign a release *after* the note exists, so the receipt always shows what
	// was fulfilled.
	if escrow.RequireFulfillment && escrow.FulfilledAt == 0 {
		return cosmossdkerrors.Wrapf(types.ErrNotFulfilled, "escrow %s: record delivery or completion before payment can be released", escrowID)
	}

	// If there was a dispute, check if dispute window has passed
	if escrow.Status == types.StatusDisputed {
		if escrow.ReleaseTime > 0 && sdkCtx.BlockTime().Unix() < escrow.ReleaseTime {
			return cosmossdkerrors.Wrap(types.ErrDisputePeriodPassed, "dispute resolution period not yet elapsed")
		}
	}

	return k.settle(sdkCtx, escrowID, escrow, escrow.Seller, types.StatusReleased, "escrow_released")
}

// CollectAfterWindow is the seller's path when the buyer goes quiet: once the
// confirmation window on a recorded delivery has elapsed with no dispute, the
// seller can take the payment. Status "held" is itself the evidence no dispute
// was ever opened — OpenDispute moves a held escrow to "disputed" and nothing
// returns it, so a disputed escrow can never reach this branch.
func (k Keeper) CollectAfterWindow(sdkCtx sdk.Context, escrowID, seller string) error {
	escrow, err := k.Escrows.Get(sdkCtx, escrowID)
	if err != nil {
		return cosmossdkerrors.Wrap(types.ErrEscrowNotFound, fmt.Sprintf("escrow %s not found", escrowID))
	}

	sellerAddr, err := sdk.AccAddressFromBech32(seller)
	if err != nil {
		return cosmossdkerrors.Wrap(types.ErrInvalidRequest, "invalid seller address")
	}
	owner, err := sdk.AccAddressFromBech32(escrow.Seller)
	if err != nil || !owner.Equals(sellerAddr) {
		return cosmossdkerrors.Wrap(types.ErrUnauthorized, "only the escrow's seller can collect after the window")
	}

	if escrow.Status != types.StatusHeld {
		return cosmossdkerrors.Wrap(types.ErrInvalidStatus, "escrow not in held state")
	}

	if !escrow.RequireFulfillment {
		return cosmossdkerrors.Wrap(types.ErrInvalidStatus, "escrow is not fulfillment-gated; only the buyer can release it")
	}

	if escrow.FulfilledAt == 0 {
		return cosmossdkerrors.Wrap(types.ErrNotFulfilled, "record delivery or completion before collecting")
	}

	if escrow.ConfirmDeadline <= 0 || sdkCtx.BlockTime().Unix() < escrow.ConfirmDeadline {
		return cosmossdkerrors.Wrapf(types.ErrWindowPassed, "buyer may still dispute until %d", escrow.ConfirmDeadline)
	}

	return k.settle(sdkCtx, escrowID, escrow, escrow.Seller, types.StatusReleased, "escrow_released")
}

// RefundBuyer refunds escrow funds back to buyer. requestedBy must be the
// escrow's seller — the counterparty who is giving up their claim to the
// held funds by agreeing to the refund.
func (k Keeper) RefundBuyer(sdkCtx sdk.Context, escrowID string, requestedBy string) error {
	escrow, err := k.Escrows.Get(sdkCtx, escrowID)
	if err != nil {
		return cosmossdkerrors.Wrap(types.ErrEscrowNotFound, fmt.Sprintf("escrow %s not found", escrowID))
	}

	sellerAddr, err := sdk.AccAddressFromBech32(requestedBy)
	if err != nil {
		return cosmossdkerrors.Wrap(types.ErrInvalidRequest, "invalid requested_by address")
	}
	owner, err := sdk.AccAddressFromBech32(escrow.Seller)
	if err != nil || !owner.Equals(sellerAddr) {
		return cosmossdkerrors.Wrap(types.ErrUnauthorized, "only the escrow's seller can approve a refund")
	}

	// Allow refund in any state except released/refunded
	if escrow.Status == types.StatusReleased || escrow.Status == types.StatusRefunded {
		return cosmossdkerrors.Wrap(types.ErrAlreadyResolved, "escrow already resolved")
	}

	return k.settle(sdkCtx, escrowID, escrow, escrow.Buyer, types.StatusRefunded, "escrow_refunded")
}

// ClaimRefund returns the funds to the buyer without the seller's agreement,
// and only when the seller let the whole delivery window pass without recording
// fulfilment. That closes the gap a gated escrow would otherwise open: "the
// chain holds the money until the seller says it was delivered" is only fair if
// a seller who says nothing forever cannot hold the money forever either.
func (k Keeper) ClaimRefund(sdkCtx sdk.Context, escrowID, buyer string) error {
	escrow, err := k.Escrows.Get(sdkCtx, escrowID)
	if err != nil {
		return cosmossdkerrors.Wrap(types.ErrEscrowNotFound, fmt.Sprintf("escrow %s not found", escrowID))
	}

	buyerAddr, err := sdk.AccAddressFromBech32(buyer)
	if err != nil {
		return cosmossdkerrors.Wrap(types.ErrInvalidRequest, "invalid buyer address")
	}
	owner, err := sdk.AccAddressFromBech32(escrow.Buyer)
	if err != nil || !owner.Equals(buyerAddr) {
		return cosmossdkerrors.Wrap(types.ErrUnauthorized, "only the escrow's buyer can claim a refund")
	}

	if escrow.Status != types.StatusHeld {
		return cosmossdkerrors.Wrap(types.ErrInvalidStatus, "escrow not in held state")
	}

	if !escrow.RequireFulfillment {
		return cosmossdkerrors.Wrap(types.ErrInvalidStatus, "escrow is not fulfillment-gated; ask the seller to refund")
	}

	if escrow.FulfilledAt > 0 {
		return cosmossdkerrors.Wrap(types.ErrAlreadyResolved, "delivery was recorded; dispute it or release the payment")
	}

	if escrow.RefundAfter <= 0 || sdkCtx.BlockTime().Unix() < escrow.RefundAfter {
		return cosmossdkerrors.Wrapf(types.ErrDeliveryWindowOpen, "the seller may still deliver until %d", escrow.RefundAfter)
	}

	return k.settle(sdkCtx, escrowID, escrow, escrow.Buyer, types.StatusRefunded, "escrow_refunded")
}

// OpenDispute opens a dispute on an escrow, starting the dispute window
func (k Keeper) OpenDispute(sdkCtx sdk.Context, escrowID string, opener string) error {
	escrow, err := k.Escrows.Get(sdkCtx, escrowID)
	if err != nil {
		return cosmossdkerrors.Wrap(types.ErrEscrowNotFound, fmt.Sprintf("escrow %s not found", escrowID))
	}

	openerAddr, err := sdk.AccAddressFromBech32(opener)
	if err != nil {
		return cosmossdkerrors.Wrap(types.ErrInvalidRequest, "invalid opener address")
	}
	owner, err := sdk.AccAddressFromBech32(escrow.Buyer)
	if err != nil || !owner.Equals(openerAddr) {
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
			sdk.NewAttribute("listing_id", escrow.ListingId),
			sdk.NewAttribute("opener", opener),
			sdk.NewAttribute("resolution_time", fmt.Sprintf("%d", escrow.ReleaseTime)),
		),
	})

	return nil
}

// settle moves the held funds to one party and closes the escrow. The status is
// written first and rolled back if the bank send fails, because a resolved
// escrow whose money never moved would be the one failure mode this module must
// never produce.
func (k Keeper) settle(sdkCtx sdk.Context, escrowID string, escrow types.Escrow, recipient, newStatus, eventType string) error {
	previous := escrow.Status

	escrow.Status = newStatus
	escrow.ReleaseTime = sdkCtx.BlockTime().Unix()
	escrow.LockedFunds = "0"
	if err := k.Escrows.Set(sdkCtx, escrowID, escrow); err != nil {
		return err
	}

	amountInt, ok := math.NewIntFromString(escrow.Amount)
	if !ok {
		escrow.Status = previous
		_ = k.Escrows.Set(sdkCtx, escrowID, escrow)
		return cosmossdkerrors.Wrap(types.ErrInvalidAmount, "stored escrow amount is not an integer")
	}

	recipientAddr, err := sdk.AccAddressFromBech32(recipient)
	if err != nil {
		escrow.Status = previous
		_ = k.Escrows.Set(sdkCtx, escrowID, escrow)
		return err
	}

	coins := sdk.NewCoins(sdk.NewCoin(escrow.Denom, amountInt))
	if err := k.bankKeeper.SendCoinsFromModuleToAccount(sdkCtx, types.ModuleName, recipientAddr, coins); err != nil {
		escrow.Status = previous
		escrow.ReleaseTime = 0
		escrow.LockedFunds = escrow.Amount
		_ = k.Escrows.Set(sdkCtx, escrowID, escrow)
		return err
	}

	sdkCtx.EventManager().EmitEvents(sdk.Events{
		sdk.NewEvent(
			eventType,
			sdk.NewAttribute("escrow_id", escrowID),
			sdk.NewAttribute("listing_id", escrow.ListingId),
			sdk.NewAttribute("recipient", recipient),
			sdk.NewAttribute("amount", escrow.Amount),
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

// resolveWindow applies a module default and ceiling to a caller-supplied
// duration so neither the storefront nor a hand-built tx can set an unbounded
// "the buyer may not dispute for 400 days" window.
func resolveWindow(requested, fallback, maximum uint64, field string) (uint64, error) {
	if requested == 0 {
		return fallback, nil
	}
	if requested > maximum {
		return 0, cosmossdkerrors.Wrapf(types.ErrInvalidRequest, "%s exceeds %d seconds", field, maximum)
	}
	return requested, nil
}

// gateTime keeps the refund clock at 0 for escrows that are not
// fulfillment-gated, so an ungated escrow reads as "no deadline applies"
// instead of inviting a buyer to claim a refund they are not entitled to.
func gateTime(gated bool, t int64) int64 {
	if !gated {
		return 0
	}
	return t
}

func trimNote(note string) string {
	note = strings.TrimSpace(note)
	if len(note) > types.MaxFulfillmentNoteLen {
		return note[:types.MaxFulfillmentNoteLen]
	}
	return note
}

// abortCreateEscrow is the only safe response to a storage failure after the
// buyer's money already moved: put it back, then report the original error. A
// module account holding funds with no escrow record would be an unreturnable
// deposit.
func (k Keeper) abortCreateEscrow(sdkCtx sdk.Context, buyer sdk.AccAddress, coins sdk.Coins, cause error) error {
	if err := k.bankKeeper.SendCoinsFromModuleToAccount(sdkCtx, types.ModuleName, buyer, coins); err != nil {
		return cosmossdkerrors.Wrapf(types.ErrInsufficientBalance, "escrow could not be stored and the funds could not be returned to the buyer: %s", cause.Error())
	}
	return cause
}

func (k Keeper) InitGenesis(ctx context.Context, genState types.GenesisState) error {
	for _, escrow := range genState.Escrows {
		if err := k.Escrows.Set(ctx, escrow.Id, escrow); err != nil {
			return err
		}
	}
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	for _, listing := range genState.Listings {
		if err := k.Listings.Set(sdkCtx, listing.Id, listing); err != nil {
			return err
		}
		if listing.Sku != "" {
			if err := k.ListingsBySku.Set(sdkCtx, listing.Sku, listing.Id); err != nil {
				return err
			}
		}
	}
	// Codes already in the store must never be handed out again, so the sequence
	// starts above the highest one present rather than at zero.
	return k.seedListingSequence(sdkCtx, genState.Listings)
}

func (k Keeper) ExportGenesis(ctx context.Context) (types.GenesisState, error) {
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	escrows, err := k.GetAllEscrows(sdkCtx)
	if err != nil {
		return types.GenesisState{}, err
	}
	listings, err := k.GetAllListings(sdkCtx)
	if err != nil {
		return types.GenesisState{}, err
	}
	return types.GenesisState{Escrows: escrows, Listings: listings}, nil
}
