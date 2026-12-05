package types_test

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"marketplace/x/marketplace/types"
)

func TestListingIDFormat(t *testing.T) {
	id := types.ListingID(42)
	assert.Equal(t, "MLCL-000042-"+id[len(id)-2:], id)
	assert.True(t, strings.HasPrefix(id, "MLCL-000042-"))
	assert.Len(t, id, len("MLCL-000042-XX"))

	// Sequence 1 is not "000001" of a different numbering scheme: the code is
	// the sequence, so a range query and a quoted code agree.
	seq, ok := types.SplitListingSeq(id)
	require.True(t, ok)
	assert.Equal(t, uint64(42), seq)
}

func TestListingSKUEncodesKindAndCategory(t *testing.T) {
	product, err := types.ListingSKU(types.ListingKind_LISTING_KIND_PRODUCT, "food", 42)
	require.NoError(t, err)
	assert.Equal(t, "MLCP-FOO-000042-"+product[len(product)-2:], product)

	service, err := types.ListingSKU(types.ListingKind_LISTING_KIND_SERVICE, "cleaning", 42)
	require.NoError(t, err)
	assert.Equal(t, "MLCS-CLE-000042-"+service[len(service)-2:], service)

	// Same sequence, same listing: the two codes must always be recognisable
	// as describing one item.
	assert.Equal(t, "000042", product[9:15])
	assert.Equal(t, "000042", service[9:15])

	_, err = types.ListingSKU(types.ListingKind_LISTING_KIND_UNSPECIFIED, "food", 42)
	require.Error(t, err, "there is no honest code for an item we don't know the kind of")
}

func TestCategoryCodeIsStableAndBounded(t *testing.T) {
	cases := map[string]string{
		"food":         "FOO",
		"Home & Garden": "HOM",
		"  tech  ":     "TEC",
		"a":            "AXX",
		"":             "GEN",
		"!!!":          "GEN",
		"fresh-produce": "FRE",
	}
	for in, want := range cases {
		assert.Equal(t, want, types.CategoryCode(in), "category %q", in)
		// Idempotent: minting from an already-compressed code reproduces it,
		// which is what lets LooksLikeListingCode re-derive a sku for checking.
		assert.Equal(t, want, types.CategoryCode(types.CategoryCode(in)))
	}
}

func TestCheckCharactersCatchCopyErrors(t *testing.T) {
	id := types.ListingID(1234)
	require.True(t, types.LooksLikeListingCode(id))

	// A single mistyped digit in the sequence.
	broken := strings.Replace(id, "1", "2", 1)
	if broken != id {
		assert.False(t, types.LooksLikeListingCode(broken), "%s is a wrong copy of %s", broken, id)
	}

	// A swapped pair, which a plain sum-based check would let through.
	tail := id[:len(id)-2] + reverse(id[len(id)-2:])
	if tail != id {
		assert.False(t, types.LooksLikeListingCode(tail))
	}

	sku, err := types.ListingSKU(types.ListingKind_LISTING_KIND_SERVICE, "plumbing", 7)
	require.NoError(t, err)
	assert.True(t, types.LooksLikeListingCode(sku))
	// Flip the final check character: the code is still the right shape and the
	// right sequence, so only the check catches it.
	badCheck := sku[:len(sku)-1]
	if sku[len(sku)-1] == 'A' {
		badCheck += "B"
	} else {
		badCheck += "A"
	}
	assert.False(t, types.LooksLikeListingCode(badCheck), "%s has a corrupted check character", badCheck)
	assert.False(t, types.LooksLikeListingCode("seller-chosen-text"), "a seller cannot self-assign a code")
	assert.False(t, types.LooksLikeListingCode(""))
	assert.False(t, types.LooksLikeListingCode("MLCX-FOO-000007-QQ"), "an unknown kind letter")
}

func TestKindLetter(t *testing.T) {
	assert.Equal(t, "P", types.KindLetter(types.ListingKind_LISTING_KIND_PRODUCT))
	assert.Equal(t, "S", types.KindLetter(types.ListingKind_LISTING_KIND_SERVICE))
	assert.Equal(t, "", types.KindLetter(types.ListingKind_LISTING_KIND_UNSPECIFIED))
}

func TestCodesDoNotCollideAcrossCategories(t *testing.T) {
	// One sequence value per listing, alternating kind and category, including
	// categories that compress to the same three letters ("" and "!!!" both read
	// GEN). Uniqueness rides on the sequence, so the mint order is what matters.
	categories := []string{"food", "tech", "cleaning", "", "!!!"}
	seen := map[string]bool{}
	for seq := uint64(1); seq <= 500; seq++ {
		kind := types.ListingKind_LISTING_KIND_PRODUCT
		if seq%2 == 0 {
			kind = types.ListingKind_LISTING_KIND_SERVICE
		}

		id := types.ListingID(seq)
		require.False(t, seen[id], "id %s minted twice", id)
		seen[id] = true

		sku, err := types.ListingSKU(kind, categories[seq%uint64(len(categories))], seq)
		require.NoError(t, err)
		require.False(t, seen[sku], "sku %s minted twice", sku)
		seen[sku] = true
		require.True(t, types.LooksLikeListingCode(sku))
	}
}

func TestSameSequenceKindAndCategoryStillMintsDistinctCodes(t *testing.T) {
	// The two codes of one listing share a sequence but never collide, and the
	// kind letter is what separates a product from a service at the same seq.
	product, err := types.ListingSKU(types.ListingKind_LISTING_KIND_PRODUCT, "food", 7)
	require.NoError(t, err)
	service, err := types.ListingSKU(types.ListingKind_LISTING_KIND_SERVICE, "food", 7)
	require.NoError(t, err)

	assert.NotEqual(t, product, service)
	for _, code := range []string{product, service, types.ListingID(7)} {
		seq, ok := types.SplitListingSeq(code)
		require.True(t, ok, "%s carries its sequence back out", code)
		assert.Equal(t, uint64(7), seq)
	}
}

func reverse(s string) string {
	r := []rune(s)
	for i, j := 0, len(r)-1; i < j; i, j = i+1, j-1 {
		r[i], r[j] = r[j], r[i]
	}
	return string(r)
}

func TestValidateBasicNewMessages(t *testing.T) {
	require.NoError(t, (&types.MsgRegisterListing{
		Seller: sellerAddr, Kind: types.ListingKind_LISTING_KIND_PRODUCT, Category: "food", Title: "Maize 1kg",
	}).ValidateBasic())
	require.Error(t, (&types.MsgRegisterListing{
		Seller: "nope", Kind: types.ListingKind_LISTING_KIND_PRODUCT, Category: "food", Title: "Maize",
	}).ValidateBasic())
	require.Error(t, (&types.MsgRegisterListing{
		Seller: sellerAddr, Kind: types.ListingKind_LISTING_KIND_UNSPECIFIED, Category: "food", Title: "Maize",
	}).ValidateBasic())
	require.Error(t, (&types.MsgRegisterListing{
		Seller: sellerAddr, Kind: types.ListingKind_LISTING_KIND_PRODUCT, Category: strings.Repeat("c", 41), Title: "Maize",
	}).ValidateBasic(), "an unbounded category string would grow chain state without limit")
	require.Error(t, (&types.MsgRegisterListing{
		Seller: sellerAddr, Kind: types.ListingKind_LISTING_KIND_PRODUCT, Category: "food", Title: strings.Repeat("t", types.MaxListingTitleLen+1),
	}).ValidateBasic())
	require.Error(t, (&types.MsgRegisterListing{
		Seller: sellerAddr, Kind: types.ListingKind_LISTING_KIND_PRODUCT, Category: "food", Title: "Maize", ContentHash: "abc",
	}).ValidateBasic())
	require.NoError(t, (&types.MsgRegisterListing{
		Seller: sellerAddr, Kind: types.ListingKind_LISTING_KIND_SERVICE, Category: "food", Title: "Maize",
		ContentHash: strings.Repeat("0a", types.ContentHashLen/2),
	}).ValidateBasic())

	require.NoError(t, (&types.MsgMarkFulfilled{EscrowId: "e1", Seller: sellerAddr, Note: "left at door"}).ValidateBasic())
	require.Error(t, (&types.MsgMarkFulfilled{EscrowId: "", Seller: sellerAddr}).ValidateBasic())
	require.Error(t, (&types.MsgMarkFulfilled{EscrowId: "e1", Seller: "nope"}).ValidateBasic())
	require.Error(t, (&types.MsgMarkFulfilled{
		EscrowId: "e1", Seller: sellerAddr, Note: strings.Repeat("n", types.MaxFulfillmentNoteLen+1),
	}).ValidateBasic())

	require.NoError(t, (&types.MsgCollectAfterWindow{EscrowId: "e1", Seller: sellerAddr}).ValidateBasic())
	require.Error(t, (&types.MsgCollectAfterWindow{EscrowId: "e1", Seller: "nope"}).ValidateBasic())

	require.NoError(t, (&types.MsgClaimRefund{EscrowId: "e1", Buyer: buyerAddr}).ValidateBasic())
	require.Error(t, (&types.MsgClaimRefund{EscrowId: "e1", Buyer: "nope"}).ValidateBasic())

	require.NoError(t, (&types.MsgRetireListing{Signer: sellerAddr, ListingId: types.ListingID(1)}).ValidateBasic())
	require.Error(t, (&types.MsgRetireListing{Signer: sellerAddr, ListingId: ""}).ValidateBasic())

	require.NoError(t, (&types.MsgUpdateListing{
		Updater: sellerAddr, ListingId: types.ListingID(1), ContentHash: strings.Repeat("ff", types.ContentHashLen/2),
	}).ValidateBasic())
	require.Error(t, (&types.MsgUpdateListing{Updater: sellerAddr, ListingId: types.ListingID(1), ContentHash: "zz"}).ValidateBasic())
}

func TestMsgCreateEscrowValidatesNewFields(t *testing.T) {
	base := func() types.MsgCreateEscrow {
		return types.MsgCreateEscrow{Buyer: buyerAddr, Seller: sellerAddr, Amount: "1000", Denom: "stake"}
	}
	basic := base()
	require.NoError(t, basic.ValidateBasic())

	msg := base()
	msg.ConfirmWindowSeconds = types.MaxConfirmWindowSeconds + 1
	require.Error(t, msg.ValidateBasic())

	msg = base()
	msg.RefundWindowSeconds = types.MaxRefundWindowSeconds + 1
	require.Error(t, msg.ValidateBasic())

	// A well-formed code passes shape validation; existence is the keeper's call.
	msg = base()
	msg.ListingId = types.ListingID(9)
	require.NoError(t, msg.ValidateBasic())

	msg = base()
	msg.ListingId = "MY-SKU-1"
	require.Error(t, msg.ValidateBasic(), "a seller's own label is not a chain code")

	assert.False(t, types.LooksLikeListingCode(types.ListingID(0)), "sequence 0 was never issued")
}
