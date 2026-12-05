package keeper

import (
	"fmt"
	"strings"

	cosmossdkerrors "cosmossdk.io/errors"
	sdk "github.com/cosmos/cosmos-sdk/types"

	"marketplace/x/marketplace/types"
)

// RegisterListing mints the chain's identifiers for a product or service.
//
// Neither the caller nor any off-chain database supplies the code: it comes from
// a monotonic on-chain sequence, so two sellers registering the same product on
// the same day still get different codes, and a code that was issued five years
// ago can never be issued again. That is what makes the code worth trusting — an
// order, a receipt and a support ticket can all point at one string and mean the
// same item.
func (k Keeper) RegisterListing(sdkCtx sdk.Context, seller string, kind types.ListingKind, category, title, contentHash string) (types.Listing, error) {
	sellerAddr, err := sdk.AccAddressFromBech32(seller)
	if err != nil {
		return types.Listing{}, cosmossdkerrors.Wrap(types.ErrInvalidRequest, "invalid seller address")
	}
	if types.KindLetter(kind) == "" {
		return types.Listing{}, cosmossdkerrors.Wrap(types.ErrInvalidRequest, "listing kind must be product or service")
	}

	category = strings.TrimSpace(category)
	title = strings.TrimSpace(title)
	if title == "" {
		return types.Listing{}, cosmossdkerrors.Wrap(types.ErrInvalidRequest, "listing title cannot be empty")
	}
	if len(title) > types.MaxListingTitleLen {
		return types.Listing{}, cosmossdkerrors.Wrapf(types.ErrInvalidRequest, "title exceeds %d characters", types.MaxListingTitleLen)
	}
	if len(category) > types.MaxListingCategoryLen {
		return types.Listing{}, cosmossdkerrors.Wrapf(types.ErrInvalidRequest, "category exceeds %d characters", types.MaxListingCategoryLen)
	}
	// Enforced here as well as in ValidateBasic: a content anchor that is not a
	// real digest would be stored and quoted back to buyers as proof of what
	// was listed.
	if err := types.ValidateContentHash(strings.ToLower(strings.TrimSpace(contentHash))); err != nil {
		return types.Listing{}, err
	}

	seq, err := k.ListingSeq.Next(sdkCtx)
	if err != nil {
		return types.Listing{}, err
	}
	// Codes are 1-based. A raw sequence starts at 0, and MLCL-000000-.. would read
	// as "no listing"; minting seq+1 also keeps 0 free as the empty-store marker
	// used by seedListingSequence.
	mint := seq + 1

	id := types.ListingID(mint)
	sku, err := types.ListingSKU(kind, category, mint)
	if err != nil {
		return types.Listing{}, cosmossdkerrors.Wrap(types.ErrInvalidRequest, err.Error())
	}

	// Belt and braces: the sequence cannot repeat, but a code collision must
	// fail the tx rather than overwrite an existing listing.
	if exists, err := k.Listings.Has(sdkCtx, id); err == nil && exists {
		return types.Listing{}, cosmossdkerrors.Wrapf(types.ErrCodeTaken, "listing id %s", id)
	}
	if exists, err := k.ListingsBySku.Has(sdkCtx, sku); err == nil && exists {
		return types.Listing{}, cosmossdkerrors.Wrapf(types.ErrCodeTaken, "listing sku %s", sku)
	}

	now := sdkCtx.BlockTime().Unix()
	listing := types.Listing{
		Id:           id,
		Sku:          sku,
		Kind:         kind,
		Category:     category,
		Seller:       sellerAddr.String(),
		Title:        title,
		ContentHash:  strings.ToLower(strings.TrimSpace(contentHash)),
		State:        types.ListingState_LISTING_STATE_ACTIVE,
		CreatedAt:    now,
		UpdatedAt:    now,
	}

	if err := k.Listings.Set(sdkCtx, id, listing); err != nil {
		return types.Listing{}, err
	}
	if err := k.ListingsBySku.Set(sdkCtx, sku, id); err != nil {
		// Leave no half-registered code behind: a sku that resolves to a
		// listing the chain never stored would be worse than rejecting.
		_ = k.Listings.Remove(sdkCtx, id)
		return types.Listing{}, err
	}

	sdkCtx.EventManager().EmitEvents(sdk.Events{
		sdk.NewEvent(
			"listing_registered",
			sdk.NewAttribute("listing_id", id),
			sdk.NewAttribute("sku", sku),
			sdk.NewAttribute("kind", kindLabel(kind)),
			sdk.NewAttribute("category", category),
			sdk.NewAttribute("seller", listing.Seller),
		),
	})

	return listing, nil
}

// UpdateListing re-anchors a listing's catalog copy. The codes never change and
// the category is fixed: the sku states what kind of thing the item is, so
// moving a listing between categories would make its own code a lie. A seller
// who genuinely changes category retires the listing and registers a new one.
func (k Keeper) UpdateListing(sdkCtx sdk.Context, updater, listingID, title, contentHash string) (types.Listing, error) {
	listing, err := k.requireOwnedListing(sdkCtx, updater, listingID)
	if err != nil {
		return types.Listing{}, err
	}

	title = strings.TrimSpace(title)
	if title == "" {
		title = listing.Title
	}
	if len(title) > types.MaxListingTitleLen {
		return types.Listing{}, cosmossdkerrors.Wrapf(types.ErrInvalidRequest, "title exceeds %d characters", types.MaxListingTitleLen)
	}

	if len(title) > types.MaxListingTitleLen {
		return types.Listing{}, cosmossdkerrors.Wrapf(types.ErrInvalidRequest, "title exceeds %d characters", types.MaxListingTitleLen)
	}
	newHash := strings.ToLower(strings.TrimSpace(contentHash))
	if err := types.ValidateContentHash(newHash); err != nil {
		return types.Listing{}, err
	}

	listing.Title = title
	listing.ContentHash = newHash
	listing.UpdatedAt = sdkCtx.BlockTime().Unix()

	if err := k.Listings.Set(sdkCtx, listing.Id, listing); err != nil {
		return types.Listing{}, err
	}

	sdkCtx.EventManager().EmitEvents(sdk.Events{
		sdk.NewEvent(
			"listing_updated",
			sdk.NewAttribute("listing_id", listing.Id),
			sdk.NewAttribute("sku", listing.Sku),
			sdk.NewAttribute("content_hash", listing.ContentHash),
		),
	})

	return listing, nil
}

// RetireListing withdraws a listing from sale. The code stays reserved — a
// buyer holding an old receipt must always be able to resolve what they bought.
func (k Keeper) RetireListing(sdkCtx sdk.Context, signer, listingID string) (types.Listing, error) {
	listing, err := k.requireOwnedListing(sdkCtx, signer, listingID)
	if err != nil {
		return types.Listing{}, err
	}

	if listing.State == types.ListingState_LISTING_STATE_RETIRED {
		return types.Listing{}, cosmossdkerrors.Wrapf(types.ErrAlreadyResolved, "listing %s is already retired", listing.Id)
	}

	listing.State = types.ListingState_LISTING_STATE_RETIRED
	listing.RetiredAt = sdkCtx.BlockTime().Unix()
	listing.UpdatedAt = listing.RetiredAt

	if err := k.Listings.Set(sdkCtx, listing.Id, listing); err != nil {
		return types.Listing{}, err
	}

	sdkCtx.EventManager().EmitEvents(sdk.Events{
		sdk.NewEvent(
			"listing_retired",
			sdk.NewAttribute("listing_id", listing.Id),
			sdk.NewAttribute("sku", listing.Sku),
			sdk.NewAttribute("seller", listing.Seller),
		),
	})

	return listing, nil
}

func (k Keeper) requireOwnedListing(sdkCtx sdk.Context, signer, listingID string) (types.Listing, error) {
	addr, err := sdk.AccAddressFromBech32(signer)
	if err != nil {
		return types.Listing{}, cosmossdkerrors.Wrap(types.ErrInvalidRequest, "invalid signer address")
	}
	listing, err := k.Listings.Get(sdkCtx, listingID)
	if err != nil {
		return types.Listing{}, cosmossdkerrors.Wrapf(types.ErrListingNotFound, "listing %s", listingID)
	}
	// Compare normalised addresses, not raw strings, so a differently-cased or
	// bech32-variant spelling of the same key is still recognised as the owner.
	owner, err := sdk.AccAddressFromBech32(listing.Seller)
	if err != nil || !owner.Equals(addr) {
		return types.Listing{}, cosmossdkerrors.Wrap(types.ErrUnauthorized, "only the listing's seller can change it")
	}
	return listing, nil
}

// GetListing resolves a listing by either of its codes, so a buyer can paste
// whichever one they were shown.
func (k Keeper) GetListing(sdkCtx sdk.Context, code string) (types.Listing, error) {
	code = strings.ToUpper(strings.TrimSpace(code))
	if code == "" {
		return types.Listing{}, cosmossdkerrors.Wrap(types.ErrInvalidRequest, "listing code cannot be empty")
	}

	if listing, err := k.Listings.Get(sdkCtx, code); err == nil {
		return listing, nil
	}

	id, err := k.ListingsBySku.Get(sdkCtx, code)
	if err != nil {
		return types.Listing{}, cosmossdkerrors.Wrapf(types.ErrListingNotFound, "listing %s", code)
	}
	return k.Listings.Get(sdkCtx, id)
}

// GetAllListings backs the browse query; state is small enough to walk, and the
// handler pages the result rather than pretending to index it.

func (k Keeper) GetAllListings(sdkCtx sdk.Context) ([]types.Listing, error) {
	var listings []types.Listing
	err := k.Listings.Walk(sdkCtx, nil, func(_ string, listing types.Listing) (bool, error) {
		listings = append(listings, listing)
		return false, nil
	})
	return listings, err
}

// seedListingSequence is how genesis (or a state import) keeps the chain from
// ever handing out a code twice: the sequence is pushed past the highest code
// already in the store rather than starting from zero.
func (k Keeper) seedListingSequence(sdkCtx sdk.Context, listings []types.Listing) error {
	var highest uint64
	for _, listing := range listings {
		seq, ok := types.SplitListingSeq(listing.Id)
		if !ok {
			// A hand-written genesis code that doesn't carry a sequence is a
			// malformed record, not something to paper over.
			return cosmossdkerrors.Wrapf(types.ErrInvalidRequest, "unparseable listing id %s", listing.Id)
		}
		if seq > highest {
			highest = seq
		}
	}
	if highest == 0 {
		return nil
	}
	return k.ListingSeq.Set(sdkCtx, highest)
}

func kindLabel(kind types.ListingKind) string {
	switch kind {
	case types.ListingKind_LISTING_KIND_PRODUCT:
		return "product"
	case types.ListingKind_LISTING_KIND_SERVICE:
		return "service"
	default:
		return fmt.Sprintf("kind-%d", int32(kind))
	}
}
