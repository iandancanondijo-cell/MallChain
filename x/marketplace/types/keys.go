package types

import (
	cosmossdkerrors "cosmossdk.io/errors"
)

const (
	ModuleName = "marketplace"

	StoreKey = "marketplace"

	EscrowStateKey      = "escrow/state/"
	EscrowReleasePrefix = "escrow/release/"
	EscrowDisputePrefix = "escrow/dispute/"
	EscrowSeqKey        = 2

	ListingStateKey = "listing/state/"
	ListingSkuKey   = "listing/sku/"
	ListingSeqKey   = 3

	// Escrow status
	StatusPending  = "pending"
	StatusHeld     = "held"
	StatusReleased = "released"
	StatusDisputed = "disputed"
	StatusRefunded = "refunded"

	// A listing code is minted from a monotonic chain sequence, so the
	// numeric part never repeats and a retired listing keeps its code
	// reserved forever. Every code in the family carries the kind in its
	// leading segment, so nothing here can be mistaken for another:
	//
	//	Listing ID  MLCL-000042-7Q           primary key, kind-agnostic
	//	Product     MLCP-FOO-000042-XK       kind letter + category
	//	Service     MLCS-CLE-000007-QR       code, same sequence as the ID
	//
	// "MLCL" rather than a bare "MLC" because the backend's order numbers are
	// MLC-261112-XXXXXXXX (models/MarketplaceOrder.js) and both strings appear
	// on a receipt; sharing a prefix would make "which code is this?" unanswerable.
	ListingIDPrefix = "MLCL"
	SKUPrefix       = "MLC"
	CodeSeparator   = "-"

	// DefaultConfirmWindowSeconds is how long a buyer gets to dispute a
	// delivery the seller has recorded before the seller may collect. Used
	// when a tx leaves confirm_window_seconds at 0.
	DefaultConfirmWindowSeconds = 7 * 24 * 60 * 60
	// MaxConfirmWindowSeconds bounds it so a buyer cannot be locked out of
	// disputing for an unbounded period by their own checkout defaults.
	MaxConfirmWindowSeconds = 30 * 24 * 60 * 60

	// DefaultRefundWindowSeconds is how long a seller has to record delivery
	// before the buyer may reclaim the funds without the seller's agreement.
	DefaultRefundWindowSeconds = 30 * 24 * 60 * 60
	MaxRefundWindowSeconds     = 180 * 24 * 60 * 60

	MaxFulfillmentNoteLen = 500
	MaxListingTitleLen    = 140
	MaxListingCategoryLen = 40
	ContentHashLen        = 64
)

var (
	ErrEscrowNotFound      = cosmossdkerrors.Register(ModuleName, 1, "escrow not found")
	ErrInvalidAmount       = cosmossdkerrors.Register(ModuleName, 2, "invalid amount")
	ErrInvalidStatus       = cosmossdkerrors.Register(ModuleName, 3, "invalid status transition")
	ErrUnauthorized        = cosmossdkerrors.Register(ModuleName, 4, "unauthorized")
	ErrAlreadyResolved     = cosmossdkerrors.Register(ModuleName, 5, "escrow already resolved")
	ErrDisputePeriodPassed = cosmossdkerrors.Register(ModuleName, 6, "dispute period has passed")
	ErrInsufficientBalance = cosmossdkerrors.Register(ModuleName, 7, "insufficient balance")
	ErrInvalidRequest      = cosmossdkerrors.Register(ModuleName, 8, "invalid request")
	ErrListingNotFound     = cosmossdkerrors.Register(ModuleName, 9, "listing not found")
	// ErrNotFulfilled is what a buyer hits if they try to pay the seller
	// before delivery (goods) or completion (service) is on the record. It is
	// deliberately a separate code from ErrInvalidStatus: the escrow *is* in a
	// live state, the evidence simply is not there yet, and the storefront has
	// to be able to tell those two apart without parsing a message string.
	ErrNotFulfilled = cosmossdkerrors.Register(ModuleName, 10, "delivery or service completion not recorded")
	// ErrCodeTaken guards the one property the whole registry exists for: a
	// code the chain issued is never handed out twice.
	ErrCodeTaken = cosmossdkerrors.Register(ModuleName, 11, "listing code already exists")
	// ErrListingNotActive rejects a payment bound to a retired listing.
	ErrListingNotActive = cosmossdkerrors.Register(ModuleName, 12, "listing is not active")
	ErrWindowPassed     = cosmossdkerrors.Register(ModuleName, 13, "waiting period has not elapsed")
	ErrDeliveryWindowOpen = cosmossdkerrors.Register(ModuleName, 14, "seller has until the refund window to deliver")
)

// Escrow and Listing are defined in tx.pb.go, generated from
// proto/marketplace/marketplace/v1/tx.proto.
