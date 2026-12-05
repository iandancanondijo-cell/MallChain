package types

import (
	"strings"

	cosmossdkerrors "cosmossdk.io/errors"
	sdk "github.com/cosmos/cosmos-sdk/types"
)

// GenesisState defines the marketplace module's genesis state. It is plain
// JSON (not a proto message) since it's only read once at chain init, not
// part of the consensus wire format.
type GenesisState struct {
	Escrows  []Escrow  `json:"escrows,omitempty"`
	Listings []Listing `json:"listings,omitempty"`
}

func DefaultGenesis() GenesisState {
	return GenesisState{}
}

// Validate rejects a genesis file that would hand out a listing code twice, or
// hand out one that isn't shaped like a code the chain mints. Importing state
// with a duplicate code would silently undo the only guarantee the registry
// makes.
func (gs GenesisState) Validate() error {
	seenIDs := make(map[string]struct{}, len(gs.Listings))
	seenSKUs := make(map[string]struct{}, len(gs.Listings))

	for _, listing := range gs.Listings {
		if listing.Id == "" {
			return cosmossdkerrors.Wrap(ErrInvalidRequest, "genesis listing without an id")
		}
		if !LooksLikeListingCode(listing.Id) {
			return cosmossdkerrors.Wrapf(ErrInvalidRequest, "genesis listing id %s is not a chain-minted code", listing.Id)
		}
		if listing.Sku != "" && !LooksLikeListingCode(listing.Sku) {
			return cosmossdkerrors.Wrapf(ErrInvalidRequest, "genesis listing sku %s is not a chain-minted code", listing.Sku)
		}
		if _, err := sdk.AccAddressFromBech32(listing.Seller); err != nil {
			return cosmossdkerrors.Wrapf(ErrInvalidRequest, "genesis listing %s has an invalid seller address", listing.Id)
		}
		if strings.TrimSpace(listing.Title) == "" {
			return cosmossdkerrors.Wrapf(ErrInvalidRequest, "genesis listing %s has no title", listing.Id)
		}
		if len(listing.Title) > MaxListingTitleLen {
			return cosmossdkerrors.Wrapf(ErrInvalidRequest, "genesis listing %s title exceeds %d characters", listing.Id, MaxListingTitleLen)
		}

		if _, taken := seenIDs[listing.Id]; taken {
			return cosmossdkerrors.Wrapf(ErrCodeTaken, "genesis repeats listing id %s", listing.Id)
		}
		seenIDs[listing.Id] = struct{}{}
		if listing.Sku != "" {
			if _, taken := seenSKUs[listing.Sku]; taken {
				return cosmossdkerrors.Wrapf(ErrCodeTaken, "genesis repeats listing sku %s", listing.Sku)
			}
			seenSKUs[listing.Sku] = struct{}{}
		}
	}

	// An escrow may only point at a listing that exists in the same state.
	if len(gs.Listings) > 0 {
		for _, escrow := range gs.Escrows {
			if escrow.ListingId == "" {
				continue
			}
			if _, known := seenIDs[escrow.ListingId]; !known {
				return cosmossdkerrors.Wrapf(ErrListingNotFound, "escrow %s references unknown listing %s", escrow.Id, escrow.ListingId)
			}
		}
	}

	return nil
}
