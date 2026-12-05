package keeper

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"cosmossdk.io/collections"
	errorsmod "cosmossdk.io/errors"
	sdk "github.com/cosmos/cosmos-sdk/types"

	"marketplace/x/mlcoin/types"
)

// Activity position ledger.
//
// Why this exists: until now the chain could answer "how many coins exist"
// (EmissionState) and "how busy was the last window" (ActivityMetrics), but not
// "where is the chain positioned per kind of activity" — i.e. how much has each
// of buy / sell / transfer / convert / mint / burn / fee / stake actually moved,
// created and destroyed. Emissions therefore had no on-chain activity position
// to be derived from: EmittedTotal silently resets every month, BurnedTotal is
// lifetime, and the two untracked supply paths (authority MsgMintMallcoin,
// DistributeFees) never touched either. Every figure the economics screens show
// had to be reassembled off-chain, which is exactly how the two sides drifted
// apart.
//
// The ledger gives each activity category one record with three windows of the
// same counters — lifetime, current emission month, current day — rolled in
// lockstep with the emission schedule (same month index as
// EmissionState.CurrentMonth). Summed across categories the counters are the
// chain's supply position by activity, so minted/burned/volume figures can be
// read from the chain instead of being inferred from a monthly counter.
//
// Storage note: this uses collections.NewJSONValueCodec, the same pattern as
// ModuleIntervals, so no protobuf message is involved and an operator can read
// a record straight out of the KV store
// (/store/mlcoin/key/activityPosition/value/<category> over :26657 abci_query —
// the value decodes from base64 as plain JSON).

// Position counters group. Every field is a pure additive counter for one
// activity category; nothing here is a balance.
type PositionCounters struct {
	// Count is how many times the activity settled in the window.
	Count uint64 `json:"count"`
	// Mlcn is the token volume the activity moved, in BASE units (1e6 per MLCNS)
	// — the same denomination WalletBalance is kept in.
	Mlcn uint64 `json:"mlcn"`
	// Minted is how many base units the activity created (gross, before the
	// auto-burn MintToWallet applies).
	Minted uint64 `json:"minted"`
	// Burned is how many base units the activity destroyed.
	Burned uint64 `json:"burned"`
	// KesIn / KesOut are fiat cents the activity took in and paid out. They are
	// what makes "the pool can never be drawn empty" measurable on-chain.
	KesIn uint64 `json:"kes_in"`
	// KesOut is the settled outflow in cents.
	KesOut uint64 `json:"kes_out"`
	// Fees is how many base units the activity accrued as fees (1% of volume at
	// the msg layer). Recorded without dividing by 100 so the ledger stays
	// additive; AccumulateFees remains the authority on what is payable.
	Fees uint64 `json:"fees"` // FeesPaid is x/bank "mlcoin" coins actually distributed to stakers and the
	// treasury by DistributeFees. It is deliberately a separate field from
	// Fees: the accrual is internal MLCNS, the payout is bank-denominated
	// coins, and mixing them would make the two ledgers indistinguishable —
	// which is exactly the confusion this ledger exists to remove.
	FeesPaid uint64 `json:"fees_paid"`
	// BankMinted counts x/bank "mlcoin" coins created by MsgMintMallcoin.
	// Those are a DIFFERENT denomination from this module's internal MLCNS
	// ledger: an authority mint never touches WalletBalance or EmissionState,
	// which is why it used to be invisible to every supply figure. Keeping it
	// in its own field lets the parity report tell "the chain minted bank
	// coins" apart from "the chain emitted MLCNS" instead of letting one
	// inflate the other.
	BankMinted uint64 `json:"bank_minted"`
}

// ActivityPosition is one category's position: the same counters over the
// ledger's whole life, over the current emission month, and over the current
// day. MonthIndex/DayIndex identify which window the period counters belong to,
// so a reader can tell a genuinely quiet period from a stale record.
type ActivityPosition struct {
	Category string             `json:"category"`
	Lifetime PositionCounters   `json:"lifetime"`
	Month    PositionCounters   `json:"month"`
	Day      PositionCounters   `json:"day"`
	MonthIdx uint64             `json:"month_index"`
	DayIdx   uint64             `json:"day_index"`
	First    PositionAnchor     `json:"first"`
	Last     PositionAnchor     `json:"last"`
	Windows  PositionWindowRoll `json:"window_roll"`
}

// PositionAnchor pins a window to a block so a figure can be re-checked.
type PositionAnchor struct {
	Height int64 `json:"height"`
	Time   int64 `json:"time"`
}

// PositionWindowRoll counts how many times the month/day windows have rolled
// for this category — the difference between "the bar is low" and "the bar was
// just reset".
type PositionWindowRoll struct {
	MonthResets uint64 `json:"month_resets"`
	DayResets   uint64 `json:"day_resets"`
}

// ActivityDelta is one settlement's worth of movement. Callers fill in only the
// fields the activity actually did; zero fields cost nothing.
type ActivityDelta struct {
	Category string
	Count    uint64
	Mlcn     uint64
	Minted   uint64
	Burned   uint64
	KesIn    uint64
	KesOut   uint64
	Fees     uint64
	// FeesPaid and BankMinted mirror the same-named PositionCounters fields so
	// the two x/bank-denominated paths (fee distribution, authority mint) can
	// report themselves without contaminating the internal MLCNS sums.
	FeesPaid   uint64
	BankMinted uint64
}

// Activity categories the ledger knows about. The canonical strings live in
// x/mlcoin/types (position_events.go) because a mint that originates in
// x/mallpoints has to name itself the same way the ledger stores it; these are
// aliases so the keeper's own call sites read naturally. Normalising through
// normalizePositionCategory stops the same flow being split across "buy" and
// "purchase" rows.
const (
	PositionBuy      = types.PositionBuy
	PositionSell     = types.PositionSell
	PositionTransfer = types.PositionTransfer
	PositionMint     = types.PositionMint
	PositionConvert  = types.PositionConvert
	PositionBurn     = types.PositionBurn
	PositionFee      = types.PositionFee
	PositionStake    = types.PositionStake
	PositionUnstake  = types.PositionUnstake
	PositionReward   = types.PositionReward
	PositionOther    = types.PositionOther
)

// normalizePositionCategory maps the txType strings the existing msg handlers
// already pass ("buy", "sell", "transfer", "mint", "conversion", "stake",
// "unstake", "burn") onto the ledger's category set. Unknown values land in
// "other" rather than creating a one-off row per typo.
func normalizePositionCategory(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case PositionBuy:
		return PositionBuy
	case PositionSell:
		return PositionSell
	case PositionTransfer:
		return PositionTransfer
	case PositionMint:
		return PositionMint
	// "conversion" is what x/mallpoints and AccumulateFees call it; the ledger
	// calls it convert so the convert row matches its own category name.
	case PositionConvert, "conversion", "convert_mallpoints":
		return PositionConvert
	case PositionBurn:
		return PositionBurn
	case PositionFee, "fees", "distribution":
		return PositionFee
	case PositionStake:
		return PositionStake
	case PositionUnstake:
		return PositionUnstake
	case PositionReward, "rewards", "reward_mint":
		return PositionReward
	case "":
		return PositionOther
	default:
		return PositionOther
	}
}

// RecordActivityPosition adds one settlement's deltas to the category's
// position, rolling the month/day windows first when the period has advanced.
//
// It is deliberately additive-only: nothing here debits another category,
// because the point of the ledger is to be an objective record of what each
// activity did, not a claim about what it should have done. The balance check
// lives in PositionAudit.
func (k Keeper) RecordActivityPosition(ctx context.Context, delta ActivityDelta) error {
	category := normalizePositionCategory(delta.Category)

	position, found, err := k.loadPosition(ctx, category)
	if err != nil {
		return err
	}

	monthIdx, dayIdx, err := k.periodIndices(ctx)
	if err != nil {
		return err
	}

	sdkCtx := sdk.UnwrapSDKContext(ctx)
	anchor := PositionAnchor{Height: sdkCtx.BlockHeight(), Time: sdkCtx.BlockTime().Unix()}

	if !found {
		position = ActivityPosition{
			Category: category,
			MonthIdx: monthIdx,
			DayIdx:   dayIdx,
			First:    anchor,
			Windows:  PositionWindowRoll{},
		}
	}

	// Roll the period windows before adding, so a settlement never lands in a
	// window that has already closed.
	if position.MonthIdx != monthIdx {
		position.Month = PositionCounters{}
		position.MonthIdx = monthIdx
		position.Windows.MonthResets++
	}
	if position.DayIdx != dayIdx {
		position.Day = PositionCounters{}
		position.DayIdx = dayIdx
		position.Windows.DayResets++
	}

	// Count is how many settlements this delta represents. Callers recording a
	// component of a settlement they have already counted (a buy's KES leg, a
	// fee accrual) pass 0, so a multi-part trade never inflates the count.
	count := delta.Count

	added := PositionCounters{
		Count:      count,
		Mlcn:       delta.Mlcn,
		Minted:     delta.Minted,
		Burned:     delta.Burned,
		KesIn:      delta.KesIn,
		KesOut:     delta.KesOut,
		Fees:       delta.Fees,
		FeesPaid:   delta.FeesPaid,
		BankMinted: delta.BankMinted,
	}

	for _, group := range []struct {
		dst *PositionCounters
	}{
		{&position.Lifetime},
		{&position.Month},
		{&position.Day},
	} {
		next, err := addCounters(*group.dst, added)
		if err != nil {
			return errorsmod.Wrapf(err, "position overflow in %s/%s", category, "counters")
		}
		*group.dst = next
	}

	position.Last = anchor
	if err := k.ActivityPositions.Set(ctx, category, position); err != nil {
		return err
	}

	sdkCtx.EventManager().EmitEvent(sdk.NewEvent(
		types.EventTypeActivityPosition,
		sdk.NewAttribute(sdk.AttributeKeyModule, types.ModuleName),
		sdk.NewAttribute("category", category),
		sdk.NewAttribute("count", fmt.Sprintf("%d", position.Lifetime.Count)),
		sdk.NewAttribute("mlcn", fmt.Sprintf("%d", position.Lifetime.Mlcn)),
		sdk.NewAttribute("minted", fmt.Sprintf("%d", position.Lifetime.Minted)),
		sdk.NewAttribute("burned", fmt.Sprintf("%d", position.Lifetime.Burned)),
		sdk.NewAttribute("kes_in", fmt.Sprintf("%d", position.Lifetime.KesIn)),
		sdk.NewAttribute("kes_out", fmt.Sprintf("%d", position.Lifetime.KesOut)),
		sdk.NewAttribute("fees", fmt.Sprintf("%d", position.Lifetime.Fees)),
		sdk.NewAttribute("fees_paid", fmt.Sprintf("%d", position.Lifetime.FeesPaid)),
		sdk.NewAttribute("bank_minted", fmt.Sprintf("%d", position.Lifetime.BankMinted)),
		sdk.NewAttribute("month_index", fmt.Sprintf("%d", position.MonthIdx)),
		sdk.NewAttribute("day_index", fmt.Sprintf("%d", position.DayIdx)),
	))

	return nil
}

// GetActivityPosition returns one category's position. Missing categories read
// as a zero position with the current period indices rather than an error, so
// a reader can show "sell: nothing settled yet" instead of failing.
func (k Keeper) GetActivityPosition(ctx context.Context, category string) (ActivityPosition, error) {
	position, _, err := k.loadPosition(ctx, normalizePositionCategory(category))
	return position, err
}

// ListActivityPositions returns every recorded category, so the economics
// screens can render the whole position table from one read.
func (k Keeper) ListActivityPositions(ctx context.Context) ([]ActivityPosition, error) {
	var out []ActivityPosition
	iter, err := k.ActivityPositions.Iterate(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer iter.Close()
	for ; iter.Valid(); iter.Next() {
		position, err := iter.Value()
		if err != nil {
			return nil, err
		}
		out = append(out, position)
	}
	return out, nil
}

func (k Keeper) loadPosition(ctx context.Context, category string) (ActivityPosition, bool, error) {
	position, err := k.ActivityPositions.Get(ctx, category)
	if err != nil {
		if errors.Is(err, collections.ErrNotFound) {
			return ActivityPosition{Category: category}, false, nil
		}
		return ActivityPosition{}, false, err
	}
	return position, true, nil
}

// periodIndices returns the emission-month and day indices the position windows
// are keyed on.
//
// Both are absolute calendar figures (year*12+month, and days-since-epoch), not
// EmissionState.CurrentMonth, and the difference matters more than it looks.
// CurrentMonth counts months since the emission schedule's own anchor, which is
// captured the first time updateEmissionSchedule runs (EmissionMonthAnchor) —
// so before that first tick it is still whatever genesis wrote, and keying the
// window to it attributes every settlement to the same month. The absolute
// month advances at exactly the same instants as the schedule does after the
// anchor exists (the schedule derives monthsSinceGenesis from it), so the
// ledger's window still rolls in lockstep with EmittedTotal's reset while
// remaining correct for the blocks before the first tick ever ran.
//
// EmissionState.CurrentDay is NOT used either: nothing in the module maintained
// it (genesis sets 1 and the schedule only keeps CurrentMonth), so keying the
// day window to it would freeze every daily figure on day 1. Maintaining
// CurrentDay is handled in updateEmissionSchedule; the ledger does not depend
// on a field it cannot trust.
func (k Keeper) periodIndices(ctx context.Context) (monthIdx uint64, dayIdx uint64, err error) {
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	t := sdkCtx.BlockTime()

	return uint64(t.Year()*12 + int(t.Month())), uint64(t.Unix() / 86400), nil
}


// addCounters sums two counter groups with an overflow guard on every field.
func addCounters(a, b PositionCounters) (PositionCounters, error) {
	out := PositionCounters{}
	pairs := []struct {
		dst  *uint64
		x, y uint64
		name string
	}{
		{&out.Count, a.Count, b.Count, "count"},
		{&out.Mlcn, a.Mlcn, b.Mlcn, "mlcn"},
		{&out.Minted, a.Minted, b.Minted, "minted"},
		{&out.Burned, a.Burned, b.Burned, "burned"},
		{&out.KesIn, a.KesIn, b.KesIn, "kes_in"},
		{&out.KesOut, a.KesOut, b.KesOut, "kes_out"},
		{&out.Fees, a.Fees, b.Fees, "fees"},
		{&out.FeesPaid, a.FeesPaid, b.FeesPaid, "fees_paid"},
		{&out.BankMinted, a.BankMinted, b.BankMinted, "bank_minted"},
	}
	for _, pair := range pairs {
		sum, err := safeAdd(pair.x, pair.y)
		if err != nil {
			return PositionCounters{}, errorsmod.Wrapf(err, "position %s overflow", pair.name)
		}
		*pair.dst = sum
	}
	return out, nil
}

// SupplyPosition is the chain's overall supply position derived from the
// activity ledger, alongside the figures EmissionState publishes directly, so
// the two can be compared rather than assumed equal.
type SupplyPosition struct {
	// Minted / Burned are lifetime sums over every activity category.
	Minted uint64 `json:"minted"`
	Burned uint64 `json:"burned"`
	// NetIssued is Minted - Burned, floored at zero by the caller if the two
	// disagree (that difference is the drift, see NetUnexplained).
	NetIssued uint64 `json:"net_issued"`
	// KesIn / KesOut are lifetime fiat cents taken in and paid out.
	KesIn  uint64 `json:"kes_in"`
	KesOut uint64 `json:"kes_out"`
	Fees   uint64 `json:"fees"`
	Volume uint64 `json:"volume"`
	Events uint64 `json:"events"`
	// BankFeesPaid / BankMinted are the x/bank "mlcoin" denomination figures —
	// fee distributions and authority mints. They are reported separately from
	// Minted/Burned on purpose: adding them in would make internal MLCNS
	// emissions and bank coins indistinguishable, which is the confusion this
	// ledger is meant to remove rather than reproduce.
	BankFeesPaid uint64 `json:"bank_fees_paid"`
	BankMinted   uint64 `json:"bank_minted"`

	// EmittedTotalMonth / BurnedTotalLifetime come straight from EmissionState.
	EmittedTotalMonth   uint64 `json:"emitted_total_month"`
	BurnedTotalLifetime uint64 `json:"burned_total_lifetime"`
	Circulating         uint64 `json:"circulating"`
	TotalSupply         uint64 `json:"total_supply"`
	MonthIdx            uint64 `json:"month_index"`
	DayIdx              uint64 `json:"day_index"`
	PhaseIndex          uint64 `json:"phase_index"`
	// EmissionCurrentMonth / EmissionCurrentDay are EmissionState's own
	// counters, carried alongside the ledger's absolute indices so a reader can
	// see both at once. They differ whenever the emission schedule's anchor was
	// captured after activity began, which is exactly the case where keying the
	// ledger to CurrentMonth would have mislabelled every window.
	EmissionCurrentMonth uint64 `json:"emission_current_month"`
	EmissionCurrentDay   uint64 `json:"emission_current_day"`
	MonthlyCap          uint64 `json:"monthly_cap"`
	DailyCap            uint64 `json:"daily_cap"`
	MintedThisMonth     uint64 `json:"minted_this_month"`
	// CategoryMonth / CategoryDay expose the per-category period figures so a
	// caller can see emissions by activity without re-deriving them.
	Categories []SupplyPositionCategory `json:"categories"`
}

// SupplyPositionCategory is one category's contribution to the totals.
type SupplyPositionCategory struct {
	Category string           `json:"category"`
	Lifetime PositionCounters `json:"lifetime"`
	Month    PositionCounters `json:"month"`
	Day      PositionCounters `json:"day"`
}

// GetSupplyPosition folds the activity ledger into the single view the
// economics screens need: emissions read from on-chain activity position, with
// EmissionState's own counters carried alongside for comparison.
func (k Keeper) GetSupplyPosition(ctx context.Context) (SupplyPosition, error) {
	positions, err := k.ListActivityPositions(ctx)
	if err != nil {
		return SupplyPosition{}, err
	}

	view := SupplyPosition{}
	var mintedThisMonth uint64
	for _, position := range positions {
		lifetime := position.Lifetime
		view.Events += lifetime.Count
		view.Volume += lifetime.Mlcn
		view.Minted += lifetime.Minted
		view.Burned += lifetime.Burned
		view.KesIn += lifetime.KesIn
		view.KesOut += lifetime.KesOut
		view.Fees += lifetime.Fees
		view.BankFeesPaid += lifetime.FeesPaid
		view.BankMinted += lifetime.BankMinted
		mintedThisMonth += position.Month.Minted
		view.Categories = append(view.Categories, SupplyPositionCategory{
			Category: position.Category,
			Lifetime: lifetime,
			Month:    position.Month,
			Day:      position.Day,
		})
	}
	view.MintedThisMonth = mintedThisMonth

	monthIdx, dayIdx, err := k.periodIndices(ctx)
	if err != nil {
		return SupplyPosition{}, err
	}
	view.MonthIdx = monthIdx
	view.DayIdx = dayIdx

	emission, err := k.EmissionState.Get(ctx)
	if err == nil {
		view.EmittedTotalMonth = emission.EmittedTotal
		view.BurnedTotalLifetime = emission.BurnedTotal
		view.Circulating = emission.Circulating
		view.TotalSupply = emission.TotalSupply
		view.MonthlyCap = emission.MonthlyCap
		view.DailyCap = emission.DailyLimit
		view.EmissionCurrentMonth = emission.CurrentMonth
		view.EmissionCurrentDay = emission.CurrentDay
		if emission.CurrentMonth > 0 {
			view.PhaseIndex = (emission.CurrentMonth - 1) / types.PhaseMonths
		}
		return view, nil
	}
	if errors.Is(err, collections.ErrNotFound) {
		// A chain with no emission state has no supply figures to compare
		// against; the activity totals are still a valid position.
		return view, nil
	}
	return SupplyPosition{}, err
}

// SupplyDrift is the balance check between what the activity ledger says
// happened and what the supply counters say the result is. Non-zero drift means
// some code path created or destroyed value without recording it — the "one
// side gains while the other loses" failure mode.
type SupplyDrift struct {
	// EmittedVsMinted: EmissionState.EmittedTotal is a MONTH counter, the
	// ledger's month minted sum is per-category within that same month, so this
	// is the in-month difference. Zero is expected; anything else means a mint
	// updated one of the two and not the other.
	EmittedVsMinted int64 `json:"emitted_vs_minted_month"`
	// BurnedVsLifetime compares lifetime burned (EmissionState) with the
	// ledger's lifetime burned sum. SellMallcoin reduces Circulating without
	// touching BurnedTotal, so this is expected to be positive on a chain with
	// sells — the drift is reported, not silently corrected.
	BurnedVsLifetime int64 `json:"burned_vs_lifetime"`
	// CirculatingUnexplained is Circulating minus (minted - burned). Value that
	// left or entered circulation without an activity behind it.
	CirculatingUnexplained int64 `json:"circulating_unexplained"`
	// FiatUncommitted is KesIn minus KesOut: the fiat the chain has taken in and
	// not yet paid back out.
	FiatUncommitted int64 `json:"fiat_uncommitted"`
	// SupplyHeadroom is TotalSupply minus Circulating.
	SupplyHeadroom uint64 `json:"supply_headroom"`
	// MonthCapUsedPct is this month's minted share of the monthly cap, already
	// scaled to basis points so a caller cannot divide by zero by accident.
	MonthCapUsedBps uint64 `json:"month_cap_used_bps"`
	// LedgerPopulated is false until the first recorded activity, which makes
	// "drift zero because everything balances" distinguishable from "drift zero
	// because the ledger has not been deployed yet".
	LedgerPopulated bool `json:"ledger_populated"`
}

// GetSupplyDrift computes SupplyDrift from the current position and emission
// state. Pure read; safe to call from a query or the EndBlocker.
func (k Keeper) GetSupplyDrift(ctx context.Context) (SupplyDrift, error) {
	view, err := k.GetSupplyPosition(ctx)
	if err != nil {
		return SupplyDrift{}, err
	}

	drift := SupplyDrift{
		LedgerPopulated: view.Events > 0,
	}

	drift.EmittedVsMinted = int64(view.EmittedTotalMonth) - int64(view.MintedThisMonth)
	drift.BurnedVsLifetime = int64(view.BurnedTotalLifetime) - int64(view.Burned)
	drift.CirculatingUnexplained = int64(view.Circulating) - int64(view.Minted) + int64(view.Burned)
	drift.FiatUncommitted = int64(view.KesIn) - int64(view.KesOut)
	if view.TotalSupply >= view.Circulating {
		drift.SupplyHeadroom = view.TotalSupply - view.Circulating
	}
	if view.MonthlyCap > 0 {
		drift.MonthCapUsedBps = view.MintedThisMonth * 10000 / view.MonthlyCap
	}

	return drift, nil
}
