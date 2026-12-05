package keeper

import (
	"context"
	"fmt"
	"sync/atomic"

	"cosmossdk.io/collections"
	"cosmossdk.io/core/address"
	corestore "cosmossdk.io/core/store"
	"github.com/cosmos/cosmos-sdk/codec"

	"marketplace/x/mlcoin/types"
)

type Keeper struct {
	storeService corestore.KVStoreService
	cdc          codec.Codec
	addressCodec address.Codec
	// Address capable of executing a MsgUpdateParams message.
	// Typically, this should be the x/gov module account.
	authority []byte

	// external keepers
	authKeeper types.AuthKeeper
	bankKeeper types.BankKeeper

	Schema        collections.Schema
	Params        collections.Item[types.Params]
	Intervals     collections.Item[types.ModuleIntervals]
	WalletBalance collections.Map[string, types.WalletBalance]
	// Accounts collection removed; use the standard AuthKeeper for account/state
	EmissionState    collections.Item[types.EmissionState]
	Transactions     collections.Map[string, types.Transaction]
	TransactionCount collections.Sequence
	// ActivityPositions is the per-activity position ledger
	// (activity_position.go): one record per category holding lifetime /
	// current-month / current-day counters for volume, minted, burned, KES in
	// and KES out. JSON value codec, same pattern as Intervals, so the store is
	// readable without a proto decoder and no genesis migration is required —
	// it simply starts empty and accumulates from the height it is deployed at.
	ActivityPositions collections.Map[string, ActivityPosition]
	// ConversionWindowStates is mlcoin's published verdict on whether the
	// Mallpoints -> Mallcoin conversion window is open, written by the
	// conversion tick in end_blocker.go and read by x/mallpoints through the
	// MlcoinKeeper interface. JSON codec, same reason as ActivityPositions:
	// no proto message, no migration, readable straight out of the KV store.
	ConversionWindowStates collections.Item[ConversionWindowState]
	// SupplyBaselines anchors the supply balance check
	// (supply_balance.go): circulating supply at the height this ledger began
	// recording. The check is a delta over this anchor rather than an absolute
	// identity because circulating supply starts at the genesis allocation,
	// which no activity could ever have produced.
	SupplyBaselines collections.Item[SupplyBaseline]
	MarketPrice     collections.Item[types.MarketPrice]
	KesBalance      collections.Map[string, types.KesBalance]
	TradeHistory    collections.Map[string, types.Trade]
	CurrencyRates   collections.Map[string, types.CurrencyRate]
	ActivityMetrics collections.Item[types.ActivityMetrics]
	FeesAccumulated collections.Item[types.FeesAccumulated]
	// PricingActivityCursor records the activity watermark seen at the previous
	// pricing tick. It prevents cumulative window activity from raising prices
	// on later empty ticks. JSON state lives in the existing mlcoin store and
	// therefore needs no store migration.
	PricingActivityCursor collections.Item[PricingActivityCursor]
	Allowances            collections.Map[string, uint64]
	// internal minting guard (atomic flag to avoid mutexes in on-chain code)
	internalMinting int32

	// staking records
	StakingRecords  collections.Map[string, types.StakingInfo]
	StakingSequence collections.Sequence

	// TreasurySnapshots is keyed by block height so entries are naturally
	// ordered chronologically; RecordTreasurySnapshot (end_blocker.go) prunes
	// old entries so this stays bounded.
	TreasurySnapshots collections.Map[int64, types.TreasurySnapshot]

	// EmissionMonthAnchor caches the absolute calendar month (year*12+month)
	// observed the first time updateEmissionSchedule runs, so the halving
	// schedule can be indexed by months-since-that-point instead of feeding
	// GetMonthlyEmission a raw absolute calendar month (which produced a
	// phase shift far past 64 bits and zeroed the emission rate forever).
	EmissionMonthAnchor collections.Item[uint64]
}

func NewKeeper(
	storeService corestore.KVStoreService,
	cdc codec.Codec,
	addressCodec address.Codec,
	authority []byte,

	authKeeper types.AuthKeeper,
	bankKeeper types.BankKeeper,
) Keeper {
	if _, err := addressCodec.BytesToString(authority); err != nil {
		panic(fmt.Sprintf("invalid authority address %s: %s", authority, err))
	}

	sb := collections.NewSchemaBuilder(storeService)

	k := Keeper{
		storeService: storeService,
		cdc:          cdc,
		addressCodec: addressCodec,
		authority:    authority,
		authKeeper:   authKeeper,
		bankKeeper:   bankKeeper,

		Params:        collections.NewItem(sb, types.ParamsKey, "params", codec.CollValue[types.Params](cdc)),
		Intervals:     collections.NewItem(sb, collections.NewPrefix("p_mlcoin_intervals"), "intervals", collections.NewJSONValueCodec[types.ModuleIntervals]()),
		WalletBalance: collections.NewMap(sb, types.WalletBalanceKey, "walletBalance", collections.StringKey, codec.CollValue[types.WalletBalance](cdc)),
		Allowances:    collections.NewMap(sb, types.AllowanceKey, "allowances", collections.StringKey, collections.Uint64Value),
		// Accounts collection removed; account management is handled by AuthKeeper
		EmissionState:    collections.NewItem(sb, types.EmissionStateKey, "emissionState", codec.CollValue[types.EmissionState](cdc)),
		Transactions:     collections.NewMap(sb, types.TransactionKey, "transactions", collections.StringKey, codec.CollValue[types.Transaction](cdc)),
		TransactionCount: collections.NewSequence(sb, types.TransactionCountKey, "transactionCount"),
		MarketPrice:      collections.NewItem(sb, types.MarketPriceKey, "marketPrice", codec.CollValue[types.MarketPrice](cdc)),
		KesBalance:       collections.NewMap(sb, types.KesBalanceKey, "kesBalance", collections.StringKey, codec.CollValue[types.KesBalance](cdc)),
		TradeHistory:     collections.NewMap(sb, types.TradeHistoryKey, "tradeHistory", collections.StringKey, codec.CollValue[types.Trade](cdc)),
		CurrencyRates:    collections.NewMap(sb, types.CurrencyRateKey, "currencyRate", collections.StringKey, codec.CollValue[types.CurrencyRate](cdc)),
		ActivityMetrics:  collections.NewItem(sb, types.ActivityMetricsKey, "activityMetrics", codec.CollValue[types.ActivityMetrics](cdc)),
		FeesAccumulated:  collections.NewItem(sb, types.FeesAccumulatedKey, "feesAccumulated", codec.CollValue[types.FeesAccumulated](cdc)),
		PricingActivityCursor: collections.NewItem(
			sb, collections.NewPrefix("p_mlcoin_pricing_activity_cursor"), "pricingActivityCursor",
			collections.NewJSONValueCodec[PricingActivityCursor](),
		),
		ActivityPositions: collections.NewMap(
			sb, types.ActivityPositionsKey, "activityPositions",
			collections.StringKey,
			collections.NewJSONValueCodec[ActivityPosition](),
		),
		ConversionWindowStates: collections.NewItem(
			sb, types.ConversionWindowStatesKey, "conversionWindowStates",
			collections.NewJSONValueCodec[ConversionWindowState](),
		),
		SupplyBaselines: collections.NewItem(
			sb, types.SupplyBaselinesKey, "supplyBaselines",
			collections.NewJSONValueCodec[SupplyBaseline](),
		),
		internalMinting: 0,
		StakingRecords:  collections.NewMap(sb, types.StakingInfoKey, "staking_records", collections.StringKey, codec.CollValue[types.StakingInfo](cdc)),
		StakingSequence: collections.NewSequence(sb, types.StakingSequenceKey, "staking_sequence"),

		TreasurySnapshots: collections.NewMap(sb, types.TreasurySnapshotsKey, "treasury_snapshots", collections.Int64Key, codec.CollValue[types.TreasurySnapshot](cdc)),

		EmissionMonthAnchor: collections.NewItem(sb, collections.NewPrefix("p_mlcoin_emission_anchor"), "emissionMonthAnchor", collections.Uint64Value),
	}

	schema, err := sb.Build()
	if err != nil {
		panic(err)
	}
	k.Schema = schema

	return k
}

// WithMintingEnabled runs the provided function with internal minting enabled.
// This is a minimal guard so that only code paths that explicitly opt-in
// can call MintToWallet. It is NOT a replacement for a proper RBAC
// persisted in params/genesis; implement that in follow-ups.
func (k *Keeper) WithMintingEnabled(ctx context.Context, fn func() error) error {
	atomic.StoreInt32(&k.internalMinting, 1)
	defer atomic.StoreInt32(&k.internalMinting, 0)

	return fn()
}

// GetConversionRatio returns the governance-authoritative
// Mallpoints (MLPTS) -> Mallcoin (MLCNS) conversion ratio used by
// MsgConvertMallpoints on both sides of the chain/backend boundary.
// This is the single source of truth — the backend REST handlers
// fetch the same value via /mlcoin/v1/params so the client preview
// matches on-chain settlement. Returns safe compiled defaults if
// Params is corrupt or unset.
//
// Formula (implemented identically on Go and JS sides):
//
//	mlcnsAmount = (pointsAmount * mlptsPerMlcns) / scale
//
// where both mlptsPerMlcns and scale are uint64s.
func (k *Keeper) GetConversionRatio(ctx context.Context) (mlptsPerMlcns uint64, scale uint64) {
	p, err := k.Params.Get(ctx)
	if err != nil || p.MlptsPerMlcns == 0 {
		return types.DefaultMlptsPerMlcns, types.MLPTSPerMlcnsScale
	}
	return p.MlptsPerMlcns, types.MLPTSPerMlcnsScale
}

// GetParams returns the module parameters.
func (k *Keeper) GetParams(ctx context.Context) types.Params {
	p, err := k.Params.Get(ctx)
	if err != nil {
		return types.DefaultParams()
	}
	return p
}

// GetConversionRateBounds returns the min and max allowed conversion rates
// (fixed-point, 6 decimals) for dynamic rate validation.
func (k *Keeper) GetConversionRateBounds(ctx context.Context) (minRate uint64, maxRate uint64) {
	p, err := k.Params.Get(ctx)
	if err != nil {
		return types.DefaultMinConversionRate, types.DefaultMaxConversionRate
	}
	minRate = p.MinConversionRate
	maxRate = p.MaxConversionRate
	if minRate == 0 {
		minRate = types.DefaultMinConversionRate
	}
	if maxRate == 0 {
		maxRate = types.DefaultMaxConversionRate
	}
	return minRate, maxRate
}

// GetAuthority returns the module's authority.
func (k Keeper) GetAuthority() []byte {
	return k.authority
}
