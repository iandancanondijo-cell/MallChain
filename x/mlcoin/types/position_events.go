package types

import (
	"fmt"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

// Position activity categories.
//
// These are canonical names for the rows of mlcoin's per-activity position
// ledger (x/mlcoin/keeper/activity_position.go), and they live in types rather
// than keeper because a mint that originates in another module has to name
// itself the same way the ledger stores it. x/mallpoints' conversion passes
// PositionConvert through MintToWalletAs; if each module invented its own
// string for the same flow, the ledger would split one activity across two rows
// and the balance check would silently under-count it.
const (
	PositionBuy      = "buy"
	PositionSell     = "sell"
	PositionTransfer = "transfer"
	PositionMint     = "mint"
	PositionConvert  = "convert"
	PositionBurn     = "burn"
	PositionFee      = "fee"
	PositionStake    = "stake"
	PositionUnstake  = "unstake"
	PositionReward   = "reward"
	PositionOther    = "other"
)

// EventTypeWindowDivergence is emitted whenever the conversion-window verdict
// that x/mlcoin publishes and the verdict x/mallpoints enforces from its own
// ModuleIntervals copy disagree.
//
// Why it lives in x/mlcoin/types rather than next to the keeper helper: both
// modules need to describe the same divergence, and mallpoints must not import
// mlcoin's keeper package (that direction is allowed for the dep-injected
// keeper reference but not for Go imports, and a helper that only builds an
// event belongs in types anyway). Keeping the attribute names here means an
// indexer has one shape to match on regardless of which module noticed.
const EventTypeWindowDivergence = "mlcoin_conversion_window_divergence"

// Attribute keys carried by a divergence event.
const (
	AttributeKeyHasBadge     = "has_badge"
	AttributeKeyLocalOpen    = "local_open"
	AttributeKeyMlcoinOpen   = "mlcoin_open"
	AttributeKeyMlcoinReason = "mlcoin_reason"
)

// NewWindowDivergenceEvent builds the event. It returns an sdk.Event rather
// than emitting one so the caller — whichever module noticed the disagreement —
// uses its own event manager and the event is attributed to the right tx.
func NewWindowDivergenceEvent(
	holder string,
	hasBadge bool,
	localOpen bool,
	mlcoinOpen bool,
	mlcoinPublished bool,
	mlcoinReason string,
) sdk.Event {
	return sdk.NewEvent(
		EventTypeWindowDivergence,
		sdk.NewAttribute(sdk.AttributeKeyModule, ModuleName),
		sdk.NewAttribute(AttributeKeyAddress, holder),
		sdk.NewAttribute(AttributeKeyHasBadge, fmt.Sprintf("%t", hasBadge)),
		sdk.NewAttribute(AttributeKeyLocalOpen, fmt.Sprintf("%t", localOpen)),
		sdk.NewAttribute(AttributeKeyMlcoinOpen, fmt.Sprintf("%t", mlcoinOpen)),
		// published=false means mlcoin had no verdict at all, which is a
		// different problem from mlcoin publishing the wrong one: it means the
		// EndBlocker tick is not running.
		sdk.NewAttribute("mlcoin_published", fmt.Sprintf("%t", mlcoinPublished)),
		sdk.NewAttribute(AttributeKeyMlcoinReason, mlcoinReason),
	)
}
