package keeper_test

import (
	"strings"
	"testing"
	"time"

	"cosmossdk.io/math"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"marketplace/x/marketplace/keeper"
	mp "marketplace/x/marketplace/types"
)

const day = 24 * time.Hour

func fundEscrow(t *testing.T, k keeper.Keeper, ctx sdk.Context, bank *mockBankKeeper, buyer, seller, amount string) string {
	t.Helper()
	bank.balances[buyer] = append(bank.balances[buyer], sdk.NewCoin("stake", mathInt(amount)))
	escrowID, err := k.CreateEscrow(ctx, keeper.CreateEscrowParams{
		Buyer: buyer, Seller: seller, Amount: amount, Denom: "stake", Description: "order",
	})
	require.NoError(t, err)
	return escrowID
}

// A purchase of a catalog item is gated by construction: the buyer's money is
// locked at checkout and the chain will not move it on the buyer's say-so until
// the seller has put delivery or completion on the record.
func TestListingPurchaseCannotBePaidBeforeDelivery(t *testing.T) {
	k, bank, ctx := newTestKeeper(t)
	bank.balances[buyerA] = sdk.NewCoins(sdk.NewCoin("stake", math.NewInt(5000)))

	listing := register(t, k, ctx, sellerA, mp.ListingKind_LISTING_KIND_PRODUCT, "tech", "Laptop stand")
	escrowID, err := k.CreateEscrow(ctx, keeper.CreateEscrowParams{
		Buyer: buyerA, Seller: sellerA, Amount: "1500", Denom: "stake", ListingID: listing.Id,
	})
	require.NoError(t, err)

	escrow, err := k.GetEscrow(ctx, escrowID)
	require.NoError(t, err)
	assert.Equal(t, listing.Id, escrow.ListingId)
	assert.True(t, escrow.RequireFulfillment, "binding a payment to a listing always gates it")
	assert.Equal(t, int64(0), escrow.FulfilledAt)
	assert.Equal(t, "1500", escrow.LockedFunds)

	// The money has already left the buyer and is held by the module.
	assert.Equal(t, sdk.NewCoins(sdk.NewCoin("stake", math.NewInt(3500))), bank.balances[buyerA])
	assert.Equal(t, sdk.NewCoins(sdk.NewCoin("stake", math.NewInt(1500))), bank.balances["module_"+mp.ModuleName])
	assert.True(t, bank.balances[sellerA].IsZero())

	// The buyer cannot release it yet — this is the whole point of the rule.
	err = k.ReleaseFunds(ctx, escrowID, buyerA)
	assert.ErrorIs(t, err, mp.ErrNotFulfilled)

	// Neither can the seller take it.
	err = k.CollectAfterWindow(ctx, escrowID, sellerA)
	assert.ErrorIs(t, err, mp.ErrNotFulfilled)

	// Only the seller can record delivery, and only once.
	_, err = k.MarkFulfilled(ctx, escrowID, buyerA, "left at the door")
	assert.ErrorIs(t, err, mp.ErrUnauthorized)

	fulfilled, err := k.MarkFulfilled(ctx, escrowID, sellerA, "Left at the door, photo uploaded")
	require.NoError(t, err)
	assert.Equal(t, ctx.BlockTime().Unix(), fulfilled.FulfilledAt)
	assert.Equal(t, "Left at the door, photo uploaded", fulfilled.FulfillmentNote)
	assert.Equal(t, ctx.BlockTime().Unix()+mp.DefaultConfirmWindowSeconds, fulfilled.ConfirmDeadline)

	_, err = k.MarkFulfilled(ctx, escrowID, sellerA, "again")
	assert.ErrorIs(t, err, mp.ErrAlreadyResolved)

	// Now the buyer's release works.
	require.NoError(t, k.ReleaseFunds(ctx, escrowID, buyerA))
	closed, err := k.GetEscrow(ctx, escrowID)
	require.NoError(t, err)
	assert.Equal(t, mp.StatusReleased, closed.Status)
	assert.Equal(t, "0", closed.LockedFunds)
	assert.Equal(t, sdk.NewCoins(sdk.NewCoin("stake", math.NewInt(1500))), bank.balances[sellerA])
}

func TestServiceEscrowUsesCompletionLanguage(t *testing.T) {
	k, bank, ctx := newTestKeeper(t)
	bank.balances[buyerA] = sdk.NewCoins(sdk.NewCoin("stake", math.NewInt(5000)))

	listing := register(t, k, ctx, sellerA, mp.ListingKind_LISTING_KIND_SERVICE, "plumbing", "Fix a burst pipe")
	escrowID, err := k.CreateEscrow(ctx, keeper.CreateEscrowParams{
		Buyer: buyerA, Seller: sellerA, Amount: "800", Denom: "stake", ListingID: listing.Id,
	})
	require.NoError(t, err)

	_, err = k.MarkFulfilled(ctx, escrowID, sellerA, "Pipe replaced, parts included, tested for 10 minutes")
	require.NoError(t, err)

	// The listing kind is what tells the storefront to read "job completed"
	// rather than "delivered"; the custody rule is identical.
	resolved, err := k.GetListing(ctx, listing.Id)
	require.NoError(t, err)
	assert.Equal(t, mp.ListingKind_LISTING_KIND_SERVICE, resolved.Kind)

	require.NoError(t, k.ReleaseFunds(ctx, escrowID, buyerA))
}

// Silence from the buyer is not silence forever: once the confirmation window
// on a recorded delivery has passed with no dispute, the seller gets paid.
func TestSellerCollectsAfterTheConfirmationWindow(t *testing.T) {
	k, bank, ctx := newTestKeeper(t)
	escrowID := fundEscrow(t, k, ctx, bank, buyerA, sellerA, "900")

	// This escrow has no listing, so it keeps the two-party rule: the buyer's
	// signature alone moves the money, and the seller can never self-release.
	assert.ErrorIs(t, k.CollectAfterWindow(ctx, escrowID, sellerA), mp.ErrInvalidStatus)

	// Gated escrow for the rest of the test.
	bank.balances[buyerA] = sdk.NewCoins(sdk.NewCoin("stake", math.NewInt(1000)))
	listing := register(t, k, ctx, sellerA, mp.ListingKind_LISTING_KIND_PRODUCT, "fashion", "Pair of boots")
	gated, err := k.CreateEscrow(ctx, keeper.CreateEscrowParams{
		Buyer: buyerA, Seller: sellerA, Amount: "1000", Denom: "stake", ListingID: listing.Id,
		ConfirmWindowSeconds: 3 * 24 * 60 * 60,
	})
	require.NoError(t, err)

	_, err = k.MarkFulfilled(ctx, gated, sellerA, "Courier delivered, signed for")
	require.NoError(t, err)

	early := ctx.WithBlockTime(ctx.BlockTime().Add(2 * day))
	err = k.CollectAfterWindow(early, gated, sellerA)
	assert.ErrorIs(t, err, mp.ErrWindowPassed)

	after := ctx.WithBlockTime(ctx.BlockTime().Add(4 * day))
	require.NoError(t, k.CollectAfterWindow(after, gated, sellerA))
	closed, err := k.GetEscrow(after, gated)
	require.NoError(t, err)
	assert.Equal(t, mp.StatusReleased, closed.Status)
	assert.Equal(t, sdk.NewCoins(sdk.NewCoin("stake", math.NewInt(1000))), bank.balances[sellerA])
}

// A dispute stops the clock in the seller's favour.
func TestDisputeBlocksCollection(t *testing.T) {
	k, bank, ctx := newTestKeeper(t)
	bank.balances[buyerA] = sdk.NewCoins(sdk.NewCoin("stake", math.NewInt(1000)))

	listing := register(t, k, ctx, sellerA, mp.ListingKind_LISTING_KIND_PRODUCT, "home", "Rug beater")
	escrowID, err := k.CreateEscrow(ctx, keeper.CreateEscrowParams{
		Buyer: buyerA, Seller: sellerA, Amount: "1000", Denom: "stake", ListingID: listing.Id,
		ConfirmWindowSeconds: 1 * 24 * 60 * 60,
		DisputeWindowSeconds: 5 * 24 * 60 * 60,
	})
	require.NoError(t, err)

	muchLater := ctx.WithBlockTime(ctx.BlockTime().Add(30 * day))
	_, err = k.MarkFulfilled(muchLater, escrowID, sellerA, "delivered")
	require.NoError(t, err)
	// The buyer says it never arrived, after the delivery was recorded.
	require.NoError(t, k.OpenDispute(muchLater, escrowID, buyerA))

	// Past the confirmation window, but the escrow is no longer "held".
	past := muchLater.WithBlockTime(muchLater.BlockTime().Add(2 * day))
	err = k.CollectAfterWindow(past, escrowID, sellerA)
	assert.ErrorIs(t, err, mp.ErrInvalidStatus)

	// The buyer still can't pay it out before the dispute period elapses.
	assert.ErrorIs(t, k.ReleaseFunds(past, escrowID, buyerA), mp.ErrDisputePeriodPassed)
	// ...and can once it has.
	resolved := past.WithBlockTime(muchLater.BlockTime().Add(6 * day))
	require.NoError(t, k.ReleaseFunds(resolved, escrowID, buyerA))
}

// The other half of the rule: a seller who never delivers cannot hold the money
// open forever either.
func TestBuyerReclaimsWhenTheSellerNeverDelivers(t *testing.T) {
	k, bank, ctx := newTestKeeper(t)
	bank.balances[buyerA] = sdk.NewCoins(sdk.NewCoin("stake", math.NewInt(1200)))

	listing := register(t, k, ctx, sellerA, mp.ListingKind_LISTING_KIND_SERVICE, "moving", "Help moving flat")
	escrowID, err := k.CreateEscrow(ctx, keeper.CreateEscrowParams{
		Buyer: buyerA, Seller: sellerA, Amount: "1200", Denom: "stake", ListingID: listing.Id,
		RefundWindowSeconds: 10 * 24 * 60 * 60,
	})
	require.NoError(t, err)

	escrow, err := k.GetEscrow(ctx, escrowID)
	require.NoError(t, err)
	assert.Equal(t, ctx.BlockTime().Unix()+10*86400, escrow.RefundAfter)

	// The seller could still show up, so the buyer cannot bail yet.
	tooEarly := ctx.WithBlockTime(ctx.BlockTime().Add(9 * day))
	assert.ErrorIs(t, k.ClaimRefund(tooEarly, escrowID, buyerA), mp.ErrDeliveryWindowOpen)

	// Someone else signing for the buyer changes nothing.
	assert.ErrorIs(t, k.ClaimRefund(tooEarly, escrowID, sellerA), mp.ErrUnauthorized)

	afterWindow := ctx.WithBlockTime(ctx.BlockTime().Add(11 * day))
	require.NoError(t, k.ClaimRefund(afterWindow, escrowID, buyerA))
	closed, err := k.GetEscrow(afterWindow, escrowID)
	require.NoError(t, err)
	assert.Equal(t, mp.StatusRefunded, closed.Status)
	assert.Equal(t, sdk.NewCoins(sdk.NewCoin("stake", math.NewInt(1200))), bank.balances[buyerA])
	assert.True(t, bank.balances["module_"+mp.ModuleName].IsZero())
}

func TestClaimRefundRefusesAfterDeliveryAndOnUngatedEscrows(t *testing.T) {
	k, bank, ctx := newTestKeeper(t)
	bank.balances[buyerA] = sdk.NewCoins(sdk.NewCoin("stake", math.NewInt(2000)))

	listing := register(t, k, ctx, sellerA, mp.ListingKind_LISTING_KIND_PRODUCT, "food", "Honey 1kg")
	gated, err := k.CreateEscrow(ctx, keeper.CreateEscrowParams{
		Buyer: buyerA, Seller: sellerA, Amount: "1000", Denom: "stake", ListingID: listing.Id,
		RefundWindowSeconds: 1 * 86400,
	})
	require.NoError(t, err)
	_, err = k.MarkFulfilled(ctx, gated, sellerA, "delivered by rider")
	require.NoError(t, err)

	later := ctx.WithBlockTime(ctx.BlockTime().Add(30 * day))
	// The delivery is on the record, so the buyer's remedy is a dispute, not an
	// automatic refund.
	assert.ErrorIs(t, k.ClaimRefund(later, gated, buyerA), mp.ErrAlreadyResolved)

	// An ungated escrow (no listing) has no deadline to claim against.
	ungated := fundEscrow(t, k, ctx, bank, buyerA, sellerB, "500")
	assert.ErrorIs(t, k.ClaimRefund(later, ungated, buyerA), mp.ErrInvalidStatus)
}

// If the bank refuses to move the money, the escrow must not read as settled:
// a record saying "released" with the funds still in the module is the one
// outcome worse than an error.
func TestSettleRollsBackWhenTheBankRefuses(t *testing.T) {
	k, bank, ctx := newTestKeeper(t)
	bank.balances[buyerA] = sdk.NewCoins(sdk.NewCoin("stake", math.NewInt(700)))

	escrowID, err := k.CreateEscrow(ctx, keeper.CreateEscrowParams{
		Buyer: buyerA, Seller: sellerA, Amount: "700", Denom: "stake", RequireFulfillment: true,
	})
	require.NoError(t, err)
	_, err = k.MarkFulfilled(ctx, escrowID, sellerA, "collected in person")
	require.NoError(t, err)

	// Drain the module so the payout cannot succeed.
	bank.balances["module_"+mp.ModuleName] = sdk.NewCoins()
	bank.refuseModulePayout = true

	err = k.ReleaseFunds(ctx, escrowID, buyerA)
	require.Error(t, err)

	escrow, err := k.GetEscrow(ctx, escrowID)
	require.NoError(t, err)
	assert.Equal(t, mp.StatusHeld, escrow.Status, "a failed payout leaves the escrow payable, not marked paid")
	assert.Equal(t, "700", escrow.LockedFunds)

	// With the fault cleared, the same release succeeds exactly once.
	bank.refuseModulePayout = false
	bank.balances["module_"+mp.ModuleName] = sdk.NewCoins(sdk.NewCoin("stake", math.NewInt(700)))
	require.NoError(t, k.ReleaseFunds(ctx, escrowID, buyerA))
	require.Error(t, k.ReleaseFunds(ctx, escrowID, buyerA), "a released escrow cannot be paid out twice")
}

func TestCreateEscrowWindowBounds(t *testing.T) {
	k, bank, ctx := newTestKeeper(t)
	bank.balances[buyerA] = sdk.NewCoins(sdk.NewCoin("stake", math.NewInt(1000)))

	_, err := k.CreateEscrow(ctx, keeper.CreateEscrowParams{
		Buyer: buyerA, Seller: sellerA, Amount: "500", Denom: "stake",
		ConfirmWindowSeconds: mp.MaxConfirmWindowSeconds + 1,
	})
	assert.Error(t, err, "an unbounded confirmation window would strand the buyer")

	_, err = k.CreateEscrow(ctx, keeper.CreateEscrowParams{
		Buyer: buyerA, Seller: sellerA, Amount: "500", Denom: "stake",
		RefundWindowSeconds: mp.MaxRefundWindowSeconds + 1,
	})
	assert.ErrorIs(t, err, mp.ErrInvalidRequest)

	// Zero selects the documented defaults rather than "no window".
	id, err := k.CreateEscrow(ctx, keeper.CreateEscrowParams{
		Buyer: buyerA, Seller: sellerA, Amount: "500", Denom: "stake", RequireFulfillment: true,
	})
	require.NoError(t, err)
	escrow, err := k.GetEscrow(ctx, id)
	require.NoError(t, err)
	assert.Equal(t, int64(mp.DefaultConfirmWindowSeconds), escrow.ConfirmWindowSeconds)
	assert.Equal(t, ctx.BlockTime().Unix()+mp.DefaultRefundWindowSeconds, escrow.RefundAfter)
}

func TestMarkFulfilledNoteIsBounded(t *testing.T) {
	k, bank, ctx := newTestKeeper(t)
	escrowID := fundEscrow(t, k, ctx, bank, buyerA, sellerA, "100")

	long := strings.Repeat("x", mp.MaxFulfillmentNoteLen+500)
	escrow, err := k.MarkFulfilled(ctx, escrowID, sellerA, long)
	require.NoError(t, err)
	assert.Len(t, escrow.FulfillmentNote, mp.MaxFulfillmentNoteLen, "chain state cannot grow without bound")
}

// math.NewInt only takes an int64, and these fixtures are written as strings to
// match how amounts arrive from a tx.
func mathInt(amount string) math.Int {
	n, ok := math.NewIntFromString(amount)
	if !ok {
		panic("bad test amount: " + amount)
	}
	return n
}
