package types

// ActivityWindowVersionWindowed marks the x/mlcoin activity counters as
// windowed, i.e. rolled over every BlocksPerDay blocks by the keeper's
// dynamic-pricing tick rather than accumulating for the whole lifetime of the
// chain.
//
// ModuleIntervals is stored with a JSON value codec, so state written before
// this field existed decodes to the zero value. The pricing tick uses that as
// a one-time signal to discard the stale lifetime counters and start a clean
// window — see keeper.updateDynamicPricing.
const ActivityWindowVersionWindowed uint64 = 1

// ModuleIntervals holds block-based timing configuration for mlcoin.
type ModuleIntervals struct {
	DynamicPricingBlocks uint64 `json:"dynamic_pricing_blocks"`
	EmissionTickBlocks   uint64 `json:"emission_tick_blocks"`
	ConversionTickBlocks uint64 `json:"conversion_tick_blocks"`
	StakingLockBlocks    uint64 `json:"staking_lock_blocks"`
	BlocksPerDay         uint64 `json:"blocks_per_day"`
	BlocksPerMonth       uint64 `json:"blocks_per_month"`
	RewardDivisor        uint64 `json:"reward_divisor"`
	FeeRateBps           uint64 `json:"fee_rate_bps"`
	FeeSplitPercent      uint64 `json:"fee_split_percent"`

	// ActivityWindowVersion records which accounting model the persisted
	// ActivityMetrics counters belong to. 0 means pre-window (lifetime
	// cumulative) state.
	ActivityWindowVersion uint64 `json:"activity_window_version"`

	// Conversion calendar. These three mirror x/mallpoints' own
	// ModuleIntervals fields of the same name; they exist here because mlcoin
	// runs the EndBlocker calendar tick and therefore has to publish a verdict
	// on the window (keeper/conversion_window.go) that x/mallpoints can read
	// instead of re-deriving the dates a second time. Keeping two copies in
	// sync is only safe while the defaults match, which is why
	// EffectiveConversionDays resolves an unset copy to these values rather
	// than to "day 0, never".
	BadgeConversionDay    uint64 `json:"badge_conversion_day"`
	NonBadgeConversionMon uint64 `json:"non_badge_conversion_mon"`
	NonBadgeConversionDay uint64 `json:"non_badge_conversion_day"`
}

// Conversion-calendar defaults. They are deliberately identical to
// x/mallpoints/types (BadgeConversionDay 15, NonBadgeConversionDay 27,
// NonBadgeConversionMon 12) so the published verdict and the enforced gate
// start from the same schedule.
const (
	DefaultBadgeConversionDay    uint64 = 15
	DefaultNonBadgeConversionMon uint64 = 12
	DefaultNonBadgeConversionDay uint64 = 27
)

// EffectiveConversionDays returns the conversion calendar to evaluate against.
//
// A zero here is never a real configuration: there is no day 0 of a month and
// no month 0 of a year, so 0 can only mean "this field was never written".
// ModuleIntervals is a JSON record that predates these fields, so a stored
// value written before they existed decodes all three as 0, and treating that
// as "permanently closed" would make mlcoin's published verdict disagree with
// the gate x/mallpoints actually enforces from its own record. Each field
// therefore falls back to the shipped default independently, so a calendar that
// configures only the badge day still reports the real all-users date instead
// of a day that cannot exist.
func (i ModuleIntervals) EffectiveConversionDays() (badgeDay, nonBadgeMonth, nonBadgeDay uint64) {
	badgeDay, nonBadgeMonth, nonBadgeDay = i.BadgeConversionDay, i.NonBadgeConversionMon, i.NonBadgeConversionDay
	if badgeDay == 0 {
		badgeDay = DefaultBadgeConversionDay
	}
	if nonBadgeMonth == 0 {
		nonBadgeMonth = DefaultNonBadgeConversionMon
	}
	if nonBadgeDay == 0 {
		nonBadgeDay = DefaultNonBadgeConversionDay
	}
	return badgeDay, nonBadgeMonth, nonBadgeDay
}

func DefaultModuleIntervals() ModuleIntervals {
	return ModuleIntervals{
		DynamicPricingBlocks:  100,
		EmissionTickBlocks:    12000,
		ConversionTickBlocks:  12000,
		StakingLockBlocks:     1555200,
		BlocksPerDay:          17280,
		BlocksPerMonth:        129600,
		RewardDivisor:         18250,
		FeeRateBps:            100,
		FeeSplitPercent:       50,
		ActivityWindowVersion: ActivityWindowVersionWindowed,

		BadgeConversionDay:    DefaultBadgeConversionDay,
		NonBadgeConversionMon: DefaultNonBadgeConversionMon,
		NonBadgeConversionDay: DefaultNonBadgeConversionDay,
	}
}

func (i ModuleIntervals) Validate() error {
	if i.DynamicPricingBlocks == 0 || i.EmissionTickBlocks == 0 || i.StakingLockBlocks == 0 {
		return ErrInvalidSupply
	}
	// A conversion calendar configured outside its real range would silently
	// never match, which reads to users as "the window is permanently closed".
	// Reject it at params-validation time instead.
	if i.BadgeConversionDay > 31 {
		return ErrInvalidSupply
	}
	if i.NonBadgeConversionMon > 12 {
		return ErrInvalidSupply
	}
	if i.NonBadgeConversionDay > 31 {
		return ErrInvalidSupply
	}
	return nil
}
