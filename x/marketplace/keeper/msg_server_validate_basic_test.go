package keeper_test

import (
	"testing"

	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/require"

	"marketplace/x/marketplace/keeper"
	mp "marketplace/x/marketplace/types"
)

var (
	buyerTestAddr  = sdk.AccAddress([]byte("buyer_test_address__")).String()
	sellerTestAddr = sdk.AccAddress([]byte("seller_test_address_")).String()
)

// Regression coverage: this SDK doesn't auto-invoke a message's
// ValidateBasic (the ante-handler decorator that used to do that was
// dropped from newer default chains) — so ValidateBasic methods existing
// on the message types means nothing unless something actually calls them.
// These prove msg_server.go does.

func TestMsgServerCreateEscrow_RejectsMalformedDenomWithoutPanicking(t *testing.T) {
	k, _, ctx := newTestKeeper(t)
	srv := keeper.NewMsgServerImpl(k)

	resp, err := srv.CreateEscrow(ctx, &mp.MsgCreateEscrow{
		Buyer: buyerTestAddr, Seller: sellerTestAddr, Amount: "1000", Denom: "!!!invalid!!!",
	})
	require.Error(t, err)
	require.Nil(t, resp)
}

func TestMsgServerCreateEscrow_RejectsSameBuyerAndSeller(t *testing.T) {
	k, _, ctx := newTestKeeper(t)
	srv := keeper.NewMsgServerImpl(k)

	resp, err := srv.CreateEscrow(ctx, &mp.MsgCreateEscrow{
		Buyer: buyerTestAddr, Seller: buyerTestAddr, Amount: "1000", Denom: "uatom",
	})
	require.Error(t, err)
	require.Nil(t, resp)
}

func TestMsgServerReleaseFunds_RejectsEmptyEscrowID(t *testing.T) {
	k, _, ctx := newTestKeeper(t)
	srv := keeper.NewMsgServerImpl(k)

	resp, err := srv.ReleaseFunds(ctx, &mp.MsgReleaseFunds{EscrowId: "", ReleaseBy: buyerTestAddr})
	require.Error(t, err)
	require.Nil(t, resp)
}

func TestMsgServerOpenDispute_RejectsInvalidOpenerAddress(t *testing.T) {
	k, _, ctx := newTestKeeper(t)
	srv := keeper.NewMsgServerImpl(k)

	resp, err := srv.OpenDispute(ctx, &mp.MsgOpenDispute{EscrowId: "e1", Opener: "not-bech32"})
	require.Error(t, err)
	require.Nil(t, resp)
}

// The new messages get the same proof: a malformed one is refused at the gate,
// before any state is read or any funds move.

func TestMsgServerRegisterListing_RejectsUnmintableRequest(t *testing.T) {
	k, _, ctx := newTestKeeper(t)
	srv := keeper.NewMsgServerImpl(k)

	resp, err := srv.RegisterListing(ctx, &mp.MsgRegisterListing{
		Seller: buyerTestAddr, Kind: mp.ListingKind_LISTING_KIND_PRODUCT, Category: "food", Title: "Maize",
		ContentHash: "not-a-digest",
	})
	require.Error(t, err)
	require.Nil(t, resp, "a half-anchored listing must not be minted at all")

	// No kind means no kind letter, which means no sku.
	resp2, err := srv.RegisterListing(ctx, &mp.MsgRegisterListing{
		Seller: buyerTestAddr, Kind: mp.ListingKind_LISTING_KIND_UNSPECIFIED, Category: "food", Title: "Maize",
	})
	require.Error(t, err)
	require.Nil(t, resp2)

	ok, err := srv.RegisterListing(ctx, &mp.MsgRegisterListing{
		Seller: buyerTestAddr, Kind: mp.ListingKind_LISTING_KIND_SERVICE, Category: "plumbing", Title: "Fix a leak",
	})
	require.NoError(t, err)
	require.NotEmpty(t, ok.ListingId)
	require.NotEmpty(t, ok.Sku)
}

func TestMsgServerListingMutations_RejectBadAddresses(t *testing.T) {
	k, _, ctx := newTestKeeper(t)
	srv := keeper.NewMsgServerImpl(k)

	_, err := srv.UpdateListing(ctx, &mp.MsgUpdateListing{Updater: "nope", ListingId: mp.ListingID(1)})
	require.Error(t, err)
	_, err = srv.UpdateListing(ctx, &mp.MsgUpdateListing{Updater: buyerTestAddr, ListingId: ""})
	require.Error(t, err)
	_, err = srv.RetireListing(ctx, &mp.MsgRetireListing{Signer: "nope", ListingId: mp.ListingID(1)})
	require.Error(t, err)
}

func TestMsgServerFulfillmentMessages_Validate(t *testing.T) {
	k, _, ctx := newTestKeeper(t)
	srv := keeper.NewMsgServerImpl(k)

	_, err := srv.MarkFulfilled(ctx, &mp.MsgMarkFulfilled{EscrowId: "", Seller: sellerTestAddr})
	require.Error(t, err)
	_, err = srv.MarkFulfilled(ctx, &mp.MsgMarkFulfilled{EscrowId: "e1", Seller: "nope"})
	require.Error(t, err)
	_, err = srv.MarkFulfilled(ctx, &mp.MsgMarkFulfilled{
		EscrowId: "e1", Seller: sellerTestAddr, Note: string(make([]byte, mp.MaxFulfillmentNoteLen+1)),
	})
	require.Error(t, err, "a note longer than the keeper would store must be rejected, not silently truncated at the boundary")

	_, err = srv.CollectAfterWindow(ctx, &mp.MsgCollectAfterWindow{EscrowId: "e1", Seller: "nope"})
	require.Error(t, err)
	_, err = srv.ClaimRefund(ctx, &mp.MsgClaimRefund{EscrowId: "e1", Buyer: "nope"})
	require.Error(t, err)
}

func TestMsgServerCreateEscrow_RejectsUnknownWindowAndBadListingCode(t *testing.T) {
	k, _, ctx := newTestKeeper(t)
	srv := keeper.NewMsgServerImpl(k)

	_, err := srv.CreateEscrow(ctx, &mp.MsgCreateEscrow{
		Buyer: buyerTestAddr, Seller: sellerTestAddr, Amount: "10", Denom: "stake",
		ConfirmWindowSeconds: mp.MaxConfirmWindowSeconds + 1,
	})
	require.Error(t, err)

	// A typo'd code is refused at validation rather than reaching the keeper.
	_, err = srv.CreateEscrow(ctx, &mp.MsgCreateEscrow{
		Buyer: buyerTestAddr, Seller: sellerTestAddr, Amount: "10", Denom: "stake",
		ListingId: mp.ListingID(1),
	})
	require.Error(t, err)
}
