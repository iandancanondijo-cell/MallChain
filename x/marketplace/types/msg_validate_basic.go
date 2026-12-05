package types

import (
	"cosmossdk.io/errors"
	"cosmossdk.io/math"
	sdk "github.com/cosmos/cosmos-sdk/types"
)

// maxEscrowDescriptionLen bounds description so a single MsgCreateEscrow
// can't bloat chain state with an arbitrarily large string — there was
// previously no limit at all.
const maxEscrowDescriptionLen = 2000

// This SDK's ante handler doesn't auto-invoke a HasValidateBasic message
// (that decorator was dropped from the default chain in newer cosmos-sdk
// versions), so these are called explicitly at the top of each msg_server
// handler (keeper/msg_server.go) — matching how every other module in this
// codebase (badge, edu, mallpoints, ...) validates inline rather than
// relying on it being invoked automatically.

func (msg *MsgRegisterListing) ValidateBasic() error {
	if _, err := sdk.AccAddressFromBech32(msg.Seller); err != nil {
		return errors.Wrap(ErrInvalidRequest, "invalid seller address")
	}
	if KindLetter(msg.Kind) == "" {
		return errors.Wrap(ErrInvalidRequest, "listing kind must be product or service")
	}
	if len(msg.Category) == 0 || len(msg.Category) > MaxListingCategoryLen {
		return errors.Wrapf(ErrInvalidRequest, "category must be 1-%d characters", MaxListingCategoryLen)
	}
	if len(msg.Title) == 0 || len(msg.Title) > MaxListingTitleLen {
		return errors.Wrapf(ErrInvalidRequest, "title must be 1-%d characters", MaxListingTitleLen)
	}
	return ValidateContentHash(msg.ContentHash)
}

func (msg *MsgUpdateListing) ValidateBasic() error {
	if _, err := sdk.AccAddressFromBech32(msg.Updater); err != nil {
		return errors.Wrap(ErrInvalidRequest, "invalid updater address")
	}
	if msg.ListingId == "" {
		return errors.Wrap(ErrInvalidRequest, "listing_id cannot be empty")
	}
	if len(msg.Title) > MaxListingTitleLen {
		return errors.Wrapf(ErrInvalidRequest, "title exceeds %d characters", MaxListingTitleLen)
	}
	return ValidateContentHash(msg.ContentHash)
}

func (msg *MsgRetireListing) ValidateBasic() error {
	if _, err := sdk.AccAddressFromBech32(msg.Signer); err != nil {
		return errors.Wrap(ErrInvalidRequest, "invalid signer address")
	}
	if msg.ListingId == "" {
		return errors.Wrap(ErrInvalidRequest, "listing_id cannot be empty")
	}
	return nil
}

func (msg *MsgCreateEscrow) ValidateBasic() error {
	buyerAddr, err := sdk.AccAddressFromBech32(msg.Buyer)
	if err != nil {
		return errors.Wrap(ErrInvalidRequest, "invalid buyer address")
	}
	sellerAddr, err := sdk.AccAddressFromBech32(msg.Seller)
	if err != nil {
		return errors.Wrap(ErrInvalidRequest, "invalid seller address")
	}
	if buyerAddr.Equals(sellerAddr) {
		return errors.Wrap(ErrInvalidRequest, "buyer and seller cannot be the same address")
	}
	if err := sdk.ValidateDenom(msg.Denom); err != nil {
		return errors.Wrap(ErrInvalidRequest, "invalid denom")
	}
	amount, ok := math.NewIntFromString(msg.Amount)
	if !ok {
		return errors.Wrap(ErrInvalidRequest, "invalid amount format")
	}
	if !amount.IsPositive() {
		return errors.Wrap(ErrInvalidRequest, "amount must be positive")
	}
	if len(msg.Description) > maxEscrowDescriptionLen {
		return errors.Wrapf(ErrInvalidRequest, "description exceeds %d characters", maxEscrowDescriptionLen)
	}
	// A listing id, when present, must be one the chain could have minted.
	// Checking the shape here keeps a typo'd code from being accepted at the
	// gate only to fail as "not found" inside the keeper.
	if msg.ListingId != "" && !LooksLikeListingCode(msg.ListingId) {
		return errors.Wrap(ErrInvalidRequest, "listing_id is not a chain-minted listing code")
	}
	if msg.ConfirmWindowSeconds > MaxConfirmWindowSeconds {
		return errors.Wrapf(ErrInvalidRequest, "confirm_window_seconds exceeds %d", MaxConfirmWindowSeconds)
	}
	if msg.RefundWindowSeconds > MaxRefundWindowSeconds {
		return errors.Wrapf(ErrInvalidRequest, "refund_window_seconds exceeds %d", MaxRefundWindowSeconds)
	}
	return nil
}

func (msg *MsgMarkFulfilled) ValidateBasic() error {
	if msg.EscrowId == "" {
		return errors.Wrap(ErrInvalidRequest, "escrow_id cannot be empty")
	}
	if _, err := sdk.AccAddressFromBech32(msg.Seller); err != nil {
		return errors.Wrap(ErrInvalidRequest, "invalid seller address")
	}
	if len(msg.Note) > MaxFulfillmentNoteLen {
		return errors.Wrapf(ErrInvalidRequest, "note exceeds %d characters", MaxFulfillmentNoteLen)
	}
	return nil
}

func (msg *MsgReleaseFunds) ValidateBasic() error {
	if msg.EscrowId == "" {
		return errors.Wrap(ErrInvalidRequest, "escrow_id cannot be empty")
	}
	if _, err := sdk.AccAddressFromBech32(msg.ReleaseBy); err != nil {
		return errors.Wrap(ErrInvalidRequest, "invalid release_by address")
	}
	return nil
}

func (msg *MsgCollectAfterWindow) ValidateBasic() error {
	if msg.EscrowId == "" {
		return errors.Wrap(ErrInvalidRequest, "escrow_id cannot be empty")
	}
	if _, err := sdk.AccAddressFromBech32(msg.Seller); err != nil {
		return errors.Wrap(ErrInvalidRequest, "invalid seller address")
	}
	return nil
}

func (msg *MsgRefundBuyer) ValidateBasic() error {
	if msg.EscrowId == "" {
		return errors.Wrap(ErrInvalidRequest, "escrow_id cannot be empty")
	}
	if _, err := sdk.AccAddressFromBech32(msg.RequestedBy); err != nil {
		return errors.Wrap(ErrInvalidRequest, "invalid requested_by address")
	}
	return nil
}

func (msg *MsgClaimRefund) ValidateBasic() error {
	if msg.EscrowId == "" {
		return errors.Wrap(ErrInvalidRequest, "escrow_id cannot be empty")
	}
	if _, err := sdk.AccAddressFromBech32(msg.Buyer); err != nil {
		return errors.Wrap(ErrInvalidRequest, "invalid buyer address")
	}
	return nil
}

func (msg *MsgOpenDispute) ValidateBasic() error {
	if msg.EscrowId == "" {
		return errors.Wrap(ErrInvalidRequest, "escrow_id cannot be empty")
	}
	if _, err := sdk.AccAddressFromBech32(msg.Opener); err != nil {
		return errors.Wrap(ErrInvalidRequest, "invalid opener address")
	}
	return nil
}

// ValidateContentHash accepts an empty anchor (a seller who has nothing to
// commit to yet) and otherwise requires the lowercase hex form of a 32-byte
// digest, so the stored value is always something a client can re-compute and
// compare rather than an arbitrary string dressed up as a hash.
func ValidateContentHash(hash string) error {
	if hash == "" {
		return nil
	}
	if len(hash) != ContentHashLen {
		return errors.Wrapf(ErrInvalidRequest, "content_hash must be %d hex characters", ContentHashLen)
	}
	for _, r := range hash {
		isHex := (r >= '0' && r <= '9') || (r >= 'a' && r <= 'f') || (r >= 'A' && r <= 'F')
		if !isHex {
			return errors.Wrap(ErrInvalidRequest, "content_hash must be hexadecimal")
		}
	}
	return nil
}
