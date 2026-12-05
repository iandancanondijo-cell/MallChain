package types

import "cosmossdk.io/collections"

const (
	// ModuleName defines the module name
	ModuleName = "mlcoin"

	// StoreKey defines the primary module store key
	StoreKey = ModuleName

	// GovModuleName duplicates the gov module's name to avoid a dependency with x/gov.
	// It should be synced with the gov module's name if it is ever changed.
	// See: https://github.com/cosmos/cosmos-sdk/blob/v0.52.0-beta.2/x/gov/types/keys.go#L9
	GovModuleName = "gov"
)

// TreasurySnapshotKey is unused (kept to avoid churn) — TreasurySnapshotsKey
// below is the real collection prefix, keyed by block height so history can
// be stored, not just a single "latest" value.
var TreasurySnapshotKey = []byte("treasury_snapshot")

// TreasurySnapshotsKey is the prefix for the treasury snapshot history map.
var TreasurySnapshotsKey = collections.NewPrefix("treasurySnapshot/value/")

// ParamsKey is the prefix to retrieve all Params
var ParamsKey = collections.NewPrefix("p_mlcoin_params")

var (
	EmissionStateKey    = collections.NewPrefix("emissionState/value/")
	TransactionKey      = collections.NewPrefix("transaction/value/")
	TransactionCountKey = collections.NewPrefix("transaction/count/")
	MarketPriceKey      = collections.NewPrefix("marketPrice/value/")
	KesBalanceKey       = collections.NewPrefix("kesBalance/value/")
	TradeHistoryKey     = collections.NewPrefix("tradeHistory/value/")
	CurrencyRateKey     = collections.NewPrefix("currencyRate/value/")
	ActivityMetricsKey  = collections.NewPrefix("activityMetrics/value/")
	FeesAccumulatedKey  = collections.NewPrefix("feesAccumulated/value/")
	AllowanceKey        = collections.NewPrefix("allowance/value/")

	// ActivityPositionsKey holds the per-activity position ledger
	// (keeper/activity_position.go), keyed by category. JSON-encoded values, so
	// the store is readable over abci_query without a proto decoder.
	ActivityPositionsKey = collections.NewPrefix("activityPosition/value/")

	// ConversionWindowStatesKey holds mlcoin's published conversion-window
	// verdict (keeper/conversion_window.go), written by the conversion
	// EndBlocker tick and read by x/mallpoints before it gates a conversion.
	ConversionWindowStatesKey = collections.NewPrefix("conversionWindow/value/")

	// SupplyBaselinesKey holds the anchor point the supply balance check is
	// measured from (keeper/supply_balance.go). One record, JSON-encoded.
	SupplyBaselinesKey = collections.NewPrefix("supplyBaseline/value/")

	// Staking storage keys
	StakingInfoKey     = collections.NewPrefix("staking/info/")
	StakingSequenceKey = collections.NewPrefix("staking/sequence/")
)
