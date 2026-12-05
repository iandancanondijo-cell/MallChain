package types

const (
	EventTypeTransfer     = "mlcoin_transfer"
	EventTypeStake        = "mlcoin_stake"
	EventTypeUnstake      = "mlcoin_unstake"
	EventTypeMint         = "mlcoin_mint"
	EventTypeBurn         = "mlcoin_burn"
	EventTypeDynamicPrice = "mlcoin_dynamic_pricing"
	EventTypeEmission     = "mlcoin_emission_update"
	EventTypeConversion   = "mlcoin_conversion_window"
	EventTypeParamsUpdate = "mlcoin_params_updated"
	// EventTypeActivityPosition is emitted every time the per-activity position
	// ledger (keeper/activity_position.go) records a settlement, with the
	// category's LIFETIME totals attached so an indexer can rebuild the whole
	// supply position from events alone.
	EventTypeActivityPosition = "mlcoin_activity_position"
	// EventTypeSupplyBalance is emitted by the periodic supply balance check
	// (keeper/supply_balance.go). It carries the whole comparison between the
	// activity ledger and the supply counters, so an operator or the backend
	// learns about an untracked value movement from an event rather than from
	// a user noticing their side of the economy disagrees with the other.
	EventTypeSupplyBalance = "mlcoin_supply_balance"

	AttributeKeyFrom        = "from"
	AttributeKeyTo          = "to"
	AttributeKeyAddress     = "address"
	AttributeKeyTxID        = "tx_id"
	AttributeKeyStakeID     = "stake_id"
	AttributeKeyAmount      = "amount"
	AttributeKeyFee         = "fee"
	AttributeKeyBurnedTotal = "burned_total"
)
