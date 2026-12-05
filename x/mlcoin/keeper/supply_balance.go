package keeper

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"cosmossdk.io/collections"
	abci "github.com/cometbft/cometbft/abci/types"
	sdk "github.com/cosmos/cosmos-sdk/types"

	"marketplace/x/mlcoin/types"
)

// Supply balance checker.
//
// The position ledger (activity_position.go) records what each activity DID.
// EmissionState records what the supply counters NOW are. Neither of them says
// whether the two agree, which is the question behind "make sure everything is
// balanced without one side losing or the other gaining much": if value moved
// without an activity behind it, some path is updating one component and not
// the others.
//
// The check is a delta over an anchored baseline rather than an absolute
// identity, and that matters: Circulating starts at the genesis allocation
// (160,000,000 MLCNS = 1.6e14 base units) with no activity behind it, so an
// absolute "circulating == minted - burned" test can never pass on a real
// chain and would report a huge false imbalance forever. Baseline captures the
// circulating figure at the height this ledger starts recording (the first
// settlement after deployment), and everything after is compared as movement:
//
//	actual   = Circulating(now) - Circulating(baseline)
//	expected = sum(minted) - sum(burned) - sum(mlcn destroyed by sells)
//
// Anything left over is Unexplained, and is by construction a bug introduced
// since the baseline rather than a historical artefact.
//
// Why sells are subtracted: MsgSellMallcoin moves MLCNS out of the seller's
// wallet AND out of Circulating without burning it (no BurnedTotal entry, no
// recipient wallet). It is the one tracked activity that destroys supply
// silently. This checker does not pretend that is fine — it accounts for it
// explicitly and reports the volume, so the design question ("should a sell
// burn, or should the platform hold the sold coins as a treasury balance?") can
// be decided from a number instead of a suspicion.

// SupplyBaseline is the anchor point the balance check is measured from.
type SupplyBaseline struct {
	Height      int64  `json:"height"`
	Time        int64  `json:"time"`
	Circulating uint64 `json:"circulating"`
	TotalSupply uint64 `json:"total_supply"`
	// Captured distinguishes "an anchor exists" from the zero value, because a
	// chain can legitimately anchor at block height 0 with a zero timestamp.
	// Without it the checker reads a real genesis-height anchor as "no baseline
	// yet" and calls every balance unverifiable.
	Captured bool `json:"captured"`
	// LedgerPopulatedAt records that the baseline was taken the first time an
	// activity was recorded, so the two windows line up. If a baseline is ever
	// taken before any activity, the delta comparison still holds because the
	// ledger's counters were zero at that height too.
	LedgerPopulatedAt bool `json:"ledger_populated_at"`
}

// SupplyBalance is the result of one balance check.
type SupplyBalance struct {
	Baseline SupplyBaseline `json:"baseline"`

	// Components of the expected movement, all lifetime sums over the ledger.
	Minted uint64 `json:"minted"`
	Burned uint64 `json:"burned"`
	// Sold is the MLCNS MsgSellMallcoin destroyed: circulated supply that
	// left with no burn record and no recipient.
	Sold            uint64 `json:"sold"`
	Settlements     uint64 `json:"settlements"`
	ExpectedDelta   int64  `json:"expected_delta"`
	ActualDelta     int64  `json:"actual_delta"`
	Unexplained     int64  `json:"unexplained"`
	UnexplainedBps uint64 `json:"unexplained_bps"`

	// Fiat side: what the chain took in versus paid back out.
	KesIn   uint64 `json:"kes_in"`
	KesOut  uint64 `json:"kes_out"`
	FiatNet int64  `json:"fiat_net"`

	// Fee side, in both denominations: internal MLCNS accrued at the msg layer
	// versus x/bank coins actually distributed.
	FeesAccrued uint64 `json:"fees_accrued"`
	FeesPaid    uint64 `json:"fees_paid"`
	BankMinted  uint64 `json:"bank_minted"`

	Circulating uint64 `json:"circulating"`
	TotalSupply uint64 `json:"total_supply"`
	Headroom    uint64 `json:"headroom"`

	MonthIdx uint64 `json:"month_index"`

	// Healthy is the verdict. Findings always carries the specific reasons, so
	// a caller never has to reverse-engineer the flags from the numbers.
	Healthy  bool     `json:"healthy"`
	Findings []string `json:"findings"`
}

// GetOrCreateSupplyBaseline returns the anchor, capturing it on first use.
func (k Keeper) GetOrCreateSupplyBaseline(ctx context.Context) (SupplyBaseline, error) {
	baseline, err := k.SupplyBaselines.Get(ctx)
	if err == nil {
		return baseline, nil
	}
	if !errors.Is(err, collections.ErrNotFound) {
		return SupplyBaseline{}, err
	}

	emission, err := k.EmissionState.Get(ctx)
	if err != nil {
		if errors.Is(err, collections.ErrNotFound) {
			// No emission state means there is no supply figure to anchor to.
			// Not an error for the caller: the checker reports it as a finding.
			return SupplyBaseline{}, nil
		}
		return SupplyBaseline{}, err
	}

	sdkCtx := sdk.UnwrapSDKContext(ctx)
	baseline = SupplyBaseline{
		Height:      sdkCtx.BlockHeight(),
		Time:        sdkCtx.BlockTime().Unix(),
		Circulating: emission.Circulating,
		TotalSupply: emission.TotalSupply,
		Captured:    true,
	}
	if err := k.SupplyBaselines.Set(ctx, baseline); err != nil {
		return SupplyBaseline{}, err
	}
	return baseline, nil
}

// CheckSupplyBalance performs one balance check. Read-only apart from lazily
// capturing the baseline, so it is safe from queries and from the EndBlocker.
func (k Keeper) CheckSupplyBalance(ctx context.Context) (SupplyBalance, error) {
	positions, err := k.ListActivityPositions(ctx)
	if err != nil {
		return SupplyBalance{}, err
	}

	baseline, err := k.GetOrCreateSupplyBaseline(ctx)
	if err != nil {
		return SupplyBalance{}, err
	}

	report := SupplyBalance{Baseline: baseline}

	var sold uint64
	for _, position := range positions {
		lifetime := position.Lifetime
		report.Settlements += lifetime.Count
		report.Minted += lifetime.Minted
		report.Burned += lifetime.Burned
		report.KesIn += lifetime.KesIn
		report.KesOut += lifetime.KesOut
		report.FeesAccrued += lifetime.Fees
		report.FeesPaid += lifetime.FeesPaid
		report.BankMinted += lifetime.BankMinted
		if position.Category == PositionSell {
			sold = lifetime.Mlcn
		}
	}
	report.Sold = sold

	report.ExpectedDelta = int64(report.Minted) - int64(report.Burned) - int64(sold)
	report.FiatNet = int64(report.KesIn) - int64(report.KesOut)

	emission, emissionErr := k.EmissionState.Get(ctx)
	if emissionErr == nil {
		report.Circulating = emission.Circulating
		report.TotalSupply = emission.TotalSupply
		if emission.TotalSupply >= emission.Circulating {
			report.Headroom = emission.TotalSupply - emission.Circulating
		}
		if baseline.Captured {
			report.ActualDelta = int64(emission.Circulating) - int64(baseline.Circulating)
			report.Unexplained = report.ActualDelta - report.ExpectedDelta
		}
	}

	monthIdx, _, err := k.periodIndices(ctx)
	if err != nil {
		return SupplyBalance{}, err
	}
	report.MonthIdx = monthIdx

	// A rounding allowance, not a fudge factor: every settlement can truncate
	// at most one base unit (the auto-burn's floor division), so the ledger can
	// legitimately lag the supply counters by at most one unit per recorded
	// settlement. Anything larger is a path that moved value untracked.
	allowance := report.Settlements
	if report.Unexplained < 0 {
		if uint64(-report.Unexplained) > allowance {
			report.UnexplainedBps = bpsOf(report.Unexplained, report.Circulating)
		}
	} else if uint64(report.Unexplained) > allowance {
		report.UnexplainedBps = bpsOf(report.Unexplained, report.Circulating)
	}

	report.Healthy = true
	if uint64Abs(report.Unexplained) > allowance {
		report.Healthy = false
		report.Findings = append(report.Findings, fmt.Sprintf(
			"%d base units (%d.%06d MLCNS) of supply moved with no recorded activity, beyond a %d-unit rounding allowance — a code path is updating EmissionState without recording the activity, or the reverse",
			report.Unexplained,
			int64Abs(report.Unexplained)/int64(mlcnMicroUnitScale),
			int64Abs(report.Unexplained)%int64(mlcnMicroUnitScale),
			allowance,
		))
	}
	if emissionErr != nil {
		report.Healthy = false
		report.Findings = append(report.Findings, "no EmissionState on this chain, so circulating supply cannot be compared with the activity ledger")
	}
	if !baseline.Captured {
		report.Healthy = false
		report.Findings = append(report.Findings, "no supply baseline captured yet; the balance check becomes meaningful from the first recorded activity")
	}
	if report.FiatNet < 0 {
		report.Healthy = false
		report.Findings = append(report.Findings, fmt.Sprintf(
			"the chain has paid out %d cents more KES than it took in — fiat outflow exceeds inflow", -report.FiatNet,
		))
	}
	if report.Circulating > report.TotalSupply {
		report.Healthy = false
		report.Findings = append(report.Findings, fmt.Sprintf(
			"circulating %d exceeds total supply %d", report.Circulating, report.TotalSupply,
		))
	}
	if report.Sold > 0 {
		// Not an imbalance: an explicit statement of the one activity that
		// destroys supply without a burn record, so it never reads as mystery
		// drift.
		report.Findings = append(report.Findings, fmt.Sprintf(
			"%d base units left circulation through sells with no burn record (MsgSellMallcoin design; see supply_balance.go)", report.Sold,
		))
	}

	return report, nil
}

// bpsOf expresses a signed magnitude as basis points of a reference figure,
// clamped instead of dividing by zero when there is nothing to divide by.
func bpsOf(value int64, reference uint64) uint64 {
	if reference == 0 {
		return 0
	}
	abs := value
	if abs < 0 {
		abs = -abs
	}
	// Guard against overflowing int64 when the value is huge: cap at 100%.
	if abs > int64(reference) {
		return 10000
	}
	return uint64(abs) * 10000 / reference
}

func int64Abs(v int64) int64 {
	if v < 0 {
		return -v
	}
	return v
}

func uint64Abs(v int64) uint64 {
	if v < 0 {
		return uint64(-v)
	}
	return uint64(v)
}

// reportSupplyBalance is the EndBlocker's periodic balance check. It never
// fails a block: an imbalance is information, and halting the chain over an
// accounting disagreement would turn a reportable defect into an outage.
func (k Keeper) reportSupplyBalance(ctx context.Context) error {
	sdkCtx := sdk.UnwrapSDKContext(ctx)

	report, err := k.CheckSupplyBalance(ctx)
	if err != nil {
		return err
	}

	// sdk.EventAttribute is not an exported type in this SDK version (event
	// attributes are cosmossdk.io/core/attribute values), so the findings are
	// appended to the built event instead of to a typed slice.
	event := sdk.NewEvent(
		types.EventTypeSupplyBalance,
		sdk.NewAttribute(sdk.AttributeKeyModule, types.ModuleName),
		sdk.NewAttribute("height", fmt.Sprintf("%d", sdkCtx.BlockHeight())),
		sdk.NewAttribute("healthy", fmt.Sprintf("%t", report.Healthy)),
		sdk.NewAttribute("baseline_height", fmt.Sprintf("%d", report.Baseline.Height)),
		sdk.NewAttribute("baseline_circulating", fmt.Sprintf("%d", report.Baseline.Circulating)),
		sdk.NewAttribute("circulating", fmt.Sprintf("%d", report.Circulating)),
		sdk.NewAttribute("minted", fmt.Sprintf("%d", report.Minted)),
		sdk.NewAttribute("burned", fmt.Sprintf("%d", report.Burned)),
		sdk.NewAttribute("sold", fmt.Sprintf("%d", report.Sold)),
		sdk.NewAttribute("expected_delta", fmt.Sprintf("%d", report.ExpectedDelta)),
		sdk.NewAttribute("actual_delta", fmt.Sprintf("%d", report.ActualDelta)),
		sdk.NewAttribute("unexplained", fmt.Sprintf("%d", report.Unexplained)),
		sdk.NewAttribute("unexplained_bps", fmt.Sprintf("%d", report.UnexplainedBps)),
		sdk.NewAttribute("kes_in", fmt.Sprintf("%d", report.KesIn)),
		sdk.NewAttribute("kes_out", fmt.Sprintf("%d", report.KesOut)),
		sdk.NewAttribute("fiat_net", fmt.Sprintf("%d", report.FiatNet)),
		sdk.NewAttribute("fees_accrued", fmt.Sprintf("%d", report.FeesAccrued)),
		sdk.NewAttribute("fees_paid", fmt.Sprintf("%d", report.FeesPaid)),
		sdk.NewAttribute("bank_minted", fmt.Sprintf("%d", report.BankMinted)),
		sdk.NewAttribute("settlements", fmt.Sprintf("%d", report.Settlements)),
		sdk.NewAttribute("month_index", fmt.Sprintf("%d", report.MonthIdx)),
		sdk.NewAttribute("findings_count", fmt.Sprintf("%d", len(report.Findings))),
	)
	if len(report.Findings) > 0 {
		// One joined attribute rather than N: event.Attributes is a slice of
		// CometBFT's abci.EventAttribute, not of the sdk.Attribute this SDK's
		// NewAttribute returns, so appending per finding would need a second
		// import for no benefit. The findings are already the full text of each
		// reason, so a numbered join stays readable.
		event.Attributes = append(event.Attributes, abci.EventAttribute{
			Key:   "findings",
			Value: strings.Join(report.Findings, " | "),
		})
	}
	sdkCtx.EventManager().EmitEvent(event)

	if !report.Healthy {
		sdkCtx.Logger().Error("supply balance check failed",
			"unexplained", report.Unexplained,
			"unexplained_bps", report.UnexplainedBps,
			"findings", len(report.Findings),
		)
	}

	return nil
}
