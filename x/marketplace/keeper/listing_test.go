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

// mkAddr pads/truncates a label to a 20-byte account key so each fixture
// address reads as what it is in the test.
func mkAddr(label string) string {
	b := []byte(label)
	for len(b) < 20 {
		b = append(b, '_')
	}
	return sdk.AccAddress(b[:20]).String()
}

var (
	sellerA = mkAddr("seller_alpha")
	sellerB = mkAddr("seller_beta")
	buyerA  = mkAddr("buyer_alpha")
)

func register(t *testing.T, k keeper.Keeper, ctx sdk.Context, seller string, kind mp.ListingKind, category, title string) mp.Listing {
	t.Helper()
	listing, err := k.RegisterListing(ctx, seller, kind, category, title, "")
	require.NoError(t, err)
	return listing
}

func TestRegisterListingMintsBothCodes(t *testing.T) {
	k, _, ctx := newTestKeeper(t)

	product := register(t, k, ctx, sellerA, mp.ListingKind_LISTING_KIND_PRODUCT, "food", "500g bag of Nyeri coffee")

	assert.True(t, strings.HasPrefix(product.Id, "MLCL-"), "listing id carries the chain prefix: %s", product.Id)
	assert.True(t, strings.HasPrefix(product.Sku, "MLCP-FOO-"), "a product sku names the kind and the category: %s", product.Sku)
	assert.Equal(t, mp.ListingState_LISTING_STATE_ACTIVE, product.State)
	assert.Equal(t, sellerA, product.Seller)
	assert.Equal(t, ctx.BlockTime().Unix(), product.CreatedAt)

	service := register(t, k, ctx, sellerB, mp.ListingKind_LISTING_KIND_SERVICE, "cleaning", "Two-room deep clean")
	assert.True(t, strings.HasPrefix(service.Sku, "MLCS-CLE-"), "a service code says service, not product: %s", service.Sku)

	// The two codes for one listing must describe the same item, which is the
	// only way a receipt can cross-check them.
	productSeq, ok := mp.SplitListingSeq(product.Id)
	require.True(t, ok)
	productSkuSeq, ok := mp.SplitListingSeq(product.Sku)
	require.True(t, ok)
	assert.Equal(t, productSeq, productSkuSeq, "id and sku carry the same sequence")

	assert.NotEqual(t, product.Id, service.Id)
	assert.NotEqual(t, product.Sku, service.Sku)
}

func TestListingCodesAreUniqueAcrossSellers(t *testing.T) {
	k, _, ctx := newTestKeeper(t)

	seen := map[string]int{}
	// Identical title, identical category, three different sellers, and repeats
	// within one seller: every one of these used to be able to collide in the
	// catalog, because the code was text the seller typed.
	for i := 0; i < 40; i++ {
		for _, seller := range []string{sellerA, sellerB, mkAddr("seller_gamma")} {
			listing := register(t, k, ctx, seller, mp.ListingKind_LISTING_KIND_PRODUCT, "electronics", "Same exact product")
			require.NoError(t, k.Listings.Set(ctx, listing.Id, listing))
			seen[listing.Sku]++
		}
	}

	for sku, count := range seen {
		require.Equal(t, 1, count, "sku %s was handed out twice", sku)
	}
	assert.Len(t, seen, 120)
}

func TestRetiredListingKeepsItsCode(t *testing.T) {
	k, _, ctx := newTestKeeper(t)

	first := register(t, k, ctx, sellerA, mp.ListingKind_LISTING_KIND_SERVICE, "tutoring", "Maths tuition")
	_, err := k.RetireListing(ctx, sellerA, first.Id)
	require.NoError(t, err)

	second := register(t, k, ctx, sellerA, mp.ListingKind_LISTING_KIND_SERVICE, "tutoring", "Maths tuition")
	assert.NotEqual(t, first.Id, second.Id, "a retired code is never reissued")
	assert.NotEqual(t, first.Sku, second.Sku)

	// A buyer holding the old receipt can still resolve what they bought.
	resolved, err := k.GetListing(ctx, first.Id)
	require.NoError(t, err)
	assert.Equal(t, mp.ListingState_LISTING_STATE_RETIRED, resolved.State)
	assert.Greater(t, resolved.RetiredAt, int64(0))
}

func TestGetListingResolvesEitherCode(t *testing.T) {
	k, _, ctx := newTestKeeper(t)
	listing := register(t, k, ctx, sellerA, mp.ListingKind_LISTING_KIND_PRODUCT, "home", "Broom")

	byID, err := k.GetListing(ctx, listing.Id)
	require.NoError(t, err)
	bySku, err := k.GetListing(ctx, listing.Sku)
	require.NoError(t, err)
	assert.Equal(t, byID.Id, bySku.Id)

	// Lowercase is what a person pastes from a chat message.
	lower, err := k.GetListing(ctx, strings.ToLower(listing.Sku))
	require.NoError(t, err)
	assert.Equal(t, listing.Id, lower.Id)

	_, err = k.GetListing(ctx, mp.ListingID(999999))
	assert.ErrorIs(t, err, mp.ErrListingNotFound)
}

func TestUpdateListingKeepsCodesAndOwner(t *testing.T) {
	k, _, ctx := newTestKeeper(t)
	listing := register(t, k, ctx, sellerA, mp.ListingKind_LISTING_KIND_PRODUCT, "tech", "Old title")

	updated, err := k.UpdateListing(ctx, sellerA, listing.Id, "New title", strings.Repeat("ab", mp.ContentHashLen/2))
	require.NoError(t, err)
	assert.Equal(t, listing.Id, updated.Id)
	assert.Equal(t, listing.Sku, updated.Sku, "a code never changes, or a quoted order stops meaning anything")
	assert.Equal(t, "New title", updated.Title)
	assert.Equal(t, strings.Repeat("ab", mp.ContentHashLen/2), updated.ContentHash)

	// Category is not offered by MsgUpdateListing at all: the sku states it.
	assert.Equal(t, "tech", updated.Category)

	_, err = k.UpdateListing(ctx, sellerB, listing.Id, "Hijacked", "")
	assert.ErrorIs(t, err, mp.ErrUnauthorized)

	_, err = k.RetireListing(ctx, sellerB, listing.Id)
	assert.ErrorIs(t, err, mp.ErrUnauthorized)
}

func TestRegisterListingRejectsBadInput(t *testing.T) {
	k, _, ctx := newTestKeeper(t)

	_, err := k.RegisterListing(ctx, "not-bech32", mp.ListingKind_LISTING_KIND_PRODUCT, "food", "x", "")
	require.Error(t, err)

	_, err = k.RegisterListing(ctx, sellerA, mp.ListingKind_LISTING_KIND_UNSPECIFIED, "food", "x", "")
	require.Error(t, err, "an unspecified kind cannot be coded: there is no kind letter")

	_, err = k.RegisterListing(ctx, sellerA, mp.ListingKind_LISTING_KIND_PRODUCT, "food", "   ", "")
	require.Error(t, err, "an empty title would mint a code for nothing")

	_, err = k.RegisterListing(ctx, sellerA, mp.ListingKind_LISTING_KIND_PRODUCT, "food", "x", "deadbeef")
	require.Error(t, err, "a content anchor that isn't a full digest is not an anchor")
}

func TestEscrowMustReferenceARealListingOwnedByTheSeller(t *testing.T) {
	k, bank, ctx := newTestKeeper(t)
	bank.balances[buyerA] = sdk.NewCoins(sdk.NewCoin("stake", math.NewInt(10_000)))

	listing := register(t, k, ctx, sellerA, mp.ListingKind_LISTING_KIND_SERVICE, "plumbing", "Fix a leak")

	// Unknown listing.
	_, err := k.CreateEscrow(ctx, keeper.CreateEscrowParams{
		Buyer: buyerA, Seller: sellerA, Amount: "1000", Denom: "stake", ListingID: mp.ListingID(999999),
	})
	assert.Error(t, err)

	// Somebody else's listing: the code is what makes a purchase look legitimate,
	// so pointing it at a seller who does not own it has to fail.
	_, err = k.CreateEscrow(ctx, keeper.CreateEscrowParams{
		Buyer: buyerA, Seller: sellerB, Amount: "1000", Denom: "stake", ListingID: listing.Id,
	})
	assert.ErrorIs(t, err, mp.ErrUnauthorized)

	// Retired listing.
	if _, err := k.RetireListing(ctx, sellerA, listing.Id); err != nil {
		t.Fatal(err)
	}
	_, err = k.CreateEscrow(ctx, keeper.CreateEscrowParams{
		Buyer: buyerA, Seller: sellerA, Amount: "1000", Denom: "stake", ListingID: listing.Id,
	})
	assert.ErrorIs(t, err, mp.ErrListingNotActive)

	// A buyer who cannot pay must not end up with a stored escrow.
	_, err = k.CreateEscrow(ctx, keeper.CreateEscrowParams{
		Buyer: mkAddr("broke_buyer"), Seller: sellerA, Amount: "1000", Denom: "stake",
	})
	assert.ErrorIs(t, err, mp.ErrInsufficientBalance)
	remaining, err := k.GetAllEscrows(ctx)
	require.NoError(t, err)
	assert.Empty(t, remaining)
}

func TestListingGenesisReseedsTheSequence(t *testing.T) {
	k, _, ctx := newTestKeeper(t)

	first := register(t, k, ctx, sellerA, mp.ListingKind_LISTING_KIND_PRODUCT, "food", "Maize seed")
	exported, err := k.ExportGenesis(ctx)
	require.NoError(t, err)
	require.Len(t, exported.Listings, 1)

	// Re-importing the same state and registering more must continue the
	// sequence rather than restart it at 1 and overwrite the imported listing.
	k2, _, ctx2 := newTestKeeper(t)
	require.NoError(t, k2.InitGenesis(ctx2, exported))
	next, err := k2.RegisterListing(ctx2, sellerA, mp.ListingKind_LISTING_KIND_PRODUCT, "food", "Beans seed", "")
	require.NoError(t, err)
	assert.NotEqual(t, first.Id, next.Id)

	imported, err := k2.GetListing(ctx2, first.Id)
	require.NoError(t, err)
	assert.Equal(t, "Maize seed", imported.Title)
}

func TestListingGenesisValidation(t *testing.T) {
	// Codes come from the chain, so the fixture is built by registering: a
	// hand-written string would drift the moment the format changes and the
	// validator's shape check would be testing nothing.
	k, _, ctx := newTestKeeper(t)
	valid := register(t, k, ctx, sellerA, mp.ListingKind_LISTING_KIND_PRODUCT, "food", "Maize")

	require.NoError(t, mp.GenesisState{Listings: []mp.Listing{valid}}.Validate())

	duplicate := mp.GenesisState{Listings: []mp.Listing{valid, valid}}
	err := duplicate.Validate()
	require.Error(t, err)
	assert.Contains(t, err.Error(), "repeats listing id")

	require.Error(t, mp.GenesisState{Listings: []mp.Listing{{Id: "made-up-code", Seller: sellerA, Title: "x"}}}.Validate())
	require.Error(t, mp.GenesisState{Listings: []mp.Listing{{Id: valid.Id, Seller: sellerA}}}.Validate(), "a listing with no title is not a listing")
	require.Error(t, mp.GenesisState{
		Listings: []mp.Listing{valid},
		Escrows:  []mp.Escrow{{Id: "e1", Buyer: buyerA, Seller: sellerA, ListingId: mp.ListingID(99)}},
	}.Validate(), "an escrow bound to a listing that isn't in the same state is inconsistent")
}

func TestListingSeqQueryReportsMintedCount(t *testing.T) {
	k, _, ctx := newTestKeeper(t)
	srv := keeper.NewQueryServerImpl(k)

	before, err := srv.ListingSeq(ctx, &mp.QueryListingSeqRequest{})
	require.NoError(t, err)
	require.Equal(t, uint64(0), before.Seq)

	register(t, k, ctx, sellerA, mp.ListingKind_LISTING_KIND_SERVICE, "gardening", "Hedge cutting")
	after, err := srv.ListingSeq(ctx, &mp.QueryListingSeqRequest{})
	require.NoError(t, err)
	assert.Equal(t, uint64(1), after.Seq)
}

func TestListingsQueryFiltersAndPages(t *testing.T) {
	k, _, ctx := newTestKeeper(t)
	srv := keeper.NewQueryServerImpl(k)

	products := register(t, k, ctx, sellerA, mp.ListingKind_LISTING_KIND_PRODUCT, "food", "Rice 25kg")
	services := register(t, k, ctx, sellerA, mp.ListingKind_LISTING_KIND_SERVICE, "moving", "Furniture moving")
	other := register(t, k, ctx, sellerB, mp.ListingKind_LISTING_KIND_PRODUCT, "food", "Rice 10kg")

	bySeller, err := srv.Listings(ctx, &mp.QueryListingsRequest{Seller: sellerA})
	require.NoError(t, err)
	require.Equal(t, uint64(2), bySeller.Total)

	byKind, err := srv.Listings(ctx, &mp.QueryListingsRequest{Kind: mp.ListingKind_LISTING_KIND_SERVICE})
	require.NoError(t, err)
	require.Len(t, byKind.Listings, 1)
	assert.Equal(t, services.Id, byKind.Listings[0].Id)

	all, err := srv.Listings(ctx, &mp.QueryListingsRequest{})
	require.NoError(t, err)
	assert.Equal(t, uint64(3), all.Total)

	page1, err := srv.Listings(ctx, &mp.QueryListingsRequest{Limit: 2})
	require.NoError(t, err)
	require.Len(t, page1.Listings, 2)
	assert.Equal(t, uint64(3), page1.Total, "total counts matches, not the page")

	page2, err := srv.Listings(ctx, &mp.QueryListingsRequest{Limit: 2, Offset: 2})
	require.NoError(t, err)
	require.Len(t, page2.Listings, 1)

	// An offset past the end yields nothing rather than panicking.
	past, err := srv.Listings(ctx, &mp.QueryListingsRequest{Offset: 99})
	require.NoError(t, err)
	assert.Empty(t, past.Listings)

	if _, err := k.RetireListing(ctx, sellerA, products.Id); err != nil {
		t.Fatal(err)
	}
	hidden, err := srv.Listings(ctx, &mp.QueryListingsRequest{Seller: sellerA})
	require.NoError(t, err)
	assert.Equal(t, uint64(1), hidden.Total)

	including, err := srv.Listings(ctx, &mp.QueryListingsRequest{Seller: sellerA, IncludeRetired: true})
	require.NoError(t, err)
	assert.Equal(t, uint64(2), including.Total)

	_, err = srv.Listing(ctx, &mp.QueryListingRequest{Code: other.Id})
	require.NoError(t, err)
	_, err = srv.Listing(ctx, &mp.QueryListingRequest{Code: mp.ListingID(123)})
	assert.Error(t, err, "a query for a code the chain never minted is a not-found, not an empty listing")
}

func TestAdvanceTime(t *testing.T) {
	// Guards the helper the fulfillment tests lean on: block time is what the
	// windows are measured against.
	_, _, ctx := newTestKeeper(t)
	start := ctx.BlockTime()
	later := ctx.WithBlockTime(start.Add(72 * time.Hour))
	assert.Equal(t, int64(72*3600), later.BlockTime().Unix()-start.Unix())
}
