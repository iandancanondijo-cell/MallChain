package types

import (
	"fmt"
	"strconv"
	"strings"

	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	ibctransfertypes "github.com/cosmos/ibc-go/v10/modules/apps/transfer/types"
)

// MaxPendingTransfers is the maximum number of pending bridge transfers
// allowed in genesis or at any time. Prevents unbounded memory growth in the
// BridgeState.PendingTransfers slice, which is loaded in full on every
// InitGenesis and held in application state.
const MaxPendingTransfers = 10_000

const (
	maxSupportedChains       = 256
	maxTransferTimeoutBlocks = uint64(1_000_000)
)

// DefaultGenesisState returns the default genesis state for the crosschain module.
func DefaultGenesisState() *GenesisState {
	return &GenesisState{
		Params: Params{},
		BridgeState: BridgeState{
			NextTransferId:   1,
			PendingTransfers: []*BridgeTransfer{},
		},
	}
}

// Validate checks parameters and all cross-linked genesis collections. It is
// deliberately independent of live IBC state because genesis modules are
// initialized in dependency order; routes are revalidated against live IBC
// state immediately before every outbound transfer.
func (g GenesisState) Validate() error {
	if err := g.Params.Validate(); err != nil {
		return err
	}
	if g.BridgeState.NextTransferId == 0 {
		return fmt.Errorf("next_transfer_id must be greater than 0")
	}
	if uint64(len(g.BridgeState.PendingTransfers)) > MaxPendingTransfers {
		return fmt.Errorf("pending transfers count (%d) exceeds maximum allowed (%d)",
			len(g.BridgeState.PendingTransfers), MaxPendingTransfers)
	}

	supported := make(map[string]struct{}, len(g.Params.SupportedChains))
	for _, chain := range g.Params.SupportedChains {
		supported[chain] = struct{}{}
	}

	records := make(map[uint64]BridgeTransfer, len(g.BridgeTransfers))
	for _, entry := range g.BridgeTransfers {
		if entry.Id == 0 {
			return fmt.Errorf("bridge transfer id must be greater than 0")
		}
		if entry.Id != entry.Transfer.Id {
			return fmt.Errorf("bridge transfer entry key %d does not match transfer id %d", entry.Id, entry.Transfer.Id)
		}
		if _, found := records[entry.Id]; found {
			return fmt.Errorf("duplicate bridge transfer id: %d", entry.Id)
		}
		if err := validateGenesisTransfer(entry.Transfer, supported); err != nil {
			return fmt.Errorf("bridge transfer %d: %w", entry.Id, err)
		}
		if entry.Transfer.Id >= g.BridgeState.NextTransferId {
			return fmt.Errorf("bridge transfer id %d is not below next_transfer_id %d", entry.Transfer.Id, g.BridgeState.NextTransferId)
		}
		records[entry.Id] = entry.Transfer
	}

	stateIDs := make(map[uint64]struct{}, len(g.BridgeState.PendingTransfers)+len(g.BridgeState.CompletedTransfers))
	for _, transfer := range g.BridgeState.PendingTransfers {
		if transfer == nil {
			return fmt.Errorf("pending transfer entry is nil")
		}
		if err := validateGenesisTransfer(*transfer, supported); err != nil {
			return fmt.Errorf("pending transfer %d: %w", transfer.Id, err)
		}
		if transfer.Status != "pending" {
			return fmt.Errorf("pending transfer %d has non-pending status %q", transfer.Id, transfer.Status)
		}
		if err := recordStateTransfer(records, stateIDs, *transfer); err != nil {
			return err
		}
	}
	for _, transfer := range g.BridgeState.CompletedTransfers {
		if transfer == nil {
			return fmt.Errorf("completed transfer entry is nil")
		}
		if err := validateGenesisTransfer(*transfer, supported); err != nil {
			return fmt.Errorf("completed transfer %d: %w", transfer.Id, err)
		}
		if transfer.Status == "pending" {
			return fmt.Errorf("completed transfer %d still has pending status", transfer.Id)
		}
		if err := recordStateTransfer(records, stateIDs, *transfer); err != nil {
			return err
		}
	}
	for id := range records {
		if _, found := stateIDs[id]; !found {
			return fmt.Errorf("bridge transfer %d is absent from pending and completed state", id)
		}
	}

	routeKeys := make(map[string]struct{}, len(g.ChainRoutes))
	for _, entry := range g.ChainRoutes {
		if _, found := routeKeys[entry.Key]; found {
			return fmt.Errorf("duplicate chain route key: %q", entry.Key)
		}
		routeKeys[entry.Key] = struct{}{}
		if _, found := supported[entry.Key]; !found {
			return fmt.Errorf("chain route %q is not a supported destination", entry.Key)
		}
		if entry.ChainId == "" || entry.ChannelId == "" || entry.ConnectionId == "" ||
			entry.ClientId == "" || entry.CounterpartyPortId == "" || entry.CounterpartyChannelId == "" {
			return fmt.Errorf("chain route %q has incomplete IBC binding fields", entry.Key)
		}
		if entry.PortId != DefaultPortID || entry.CounterpartyPortId != DefaultPortID {
			return fmt.Errorf("chain route %q must use the %q ICS-20 port on both sides", entry.Key, DefaultPortID)
		}
	}

	metaIDs := make(map[uint64]struct{}, len(g.TransferMeta))
	for _, entry := range g.TransferMeta {
		if entry.Id == 0 {
			return fmt.Errorf("transfer metadata id must be greater than 0")
		}
		if _, found := metaIDs[entry.Id]; found {
			return fmt.Errorf("duplicate transfer metadata id: %d", entry.Id)
		}
		metaIDs[entry.Id] = struct{}{}
		transfer, found := records[entry.Id]
		if !found {
			return fmt.Errorf("transfer metadata %d has no bridge transfer", entry.Id)
		}
		if transfer.Status != "pending" {
			return fmt.Errorf("transfer metadata %d belongs to non-pending transfer", entry.Id)
		}
		if err := validateGenesisTransferMeta(entry, transfer); err != nil {
			return fmt.Errorf("transfer metadata %d: %w", entry.Id, err)
		}
	}

	for key := range g.BridgeState.ChainBalances {
		matched := false
		for chain := range supported {
			prefix := chain + "/"
			if !strings.HasPrefix(key, prefix) {
				continue
			}
			denom := strings.TrimPrefix(key, prefix)
			if denom == "" {
				return fmt.Errorf("chain balance key %q has an empty denomination", key)
			}
			if err := sdk.ValidateDenom(denom); err != nil {
				return fmt.Errorf("chain balance key %q has invalid denomination: %w", key, err)
			}
			matched = true
			break
		}
		if !matched {
			return fmt.Errorf("chain balance key %q has no supported destination prefix", key)
		}
	}

	return nil
}

// Validate checks governance-supplied parameters before they are persisted.
func (p Params) Validate() error {
	if len(p.SupportedChains) > maxSupportedChains {
		return fmt.Errorf("supported_chains exceeds maximum allowed (%d)", maxSupportedChains)
	}
	seen := make(map[string]struct{}, len(p.SupportedChains))
	for _, chain := range p.SupportedChains {
		if chain == "" || strings.TrimSpace(chain) != chain || strings.Contains(chain, "/") {
			return fmt.Errorf("supported chain %q must be non-empty, trimmed, and contain no slash", chain)
		}
		if _, found := seen[chain]; found {
			return fmt.Errorf("duplicate supported chain: %q", chain)
		}
		seen[chain] = struct{}{}
	}
	if len(p.SupportedChains) > 0 {
		if p.AdminAddress == "" {
			return fmt.Errorf("admin_address is required when supported chains are enabled")
		}
		if _, err := sdk.AccAddressFromBech32(p.AdminAddress); err != nil {
			return fmt.Errorf("invalid admin_address: %w", err)
		}
	}
	if p.MaxTransferAmount != 0 && p.MinTransferAmount > p.MaxTransferAmount {
		return fmt.Errorf("min_transfer_amount (%d) exceeds max_transfer_amount (%d)", p.MinTransferAmount, p.MaxTransferAmount)
	}
	if p.TransferTimeoutBlocks > maxTransferTimeoutBlocks {
		return fmt.Errorf("transfer_timeout_blocks (%d) exceeds maximum allowed (%d)", p.TransferTimeoutBlocks, maxTransferTimeoutBlocks)
	}
	return nil
}

func validateGenesisTransfer(transfer BridgeTransfer, supported map[string]struct{}) error {
	if transfer.Id == 0 {
		return fmt.Errorf("id must be greater than 0")
	}
	if _, err := sdk.AccAddressFromBech32(transfer.Sender); err != nil {
		return fmt.Errorf("invalid sender: %w", err)
	}
	if strings.TrimSpace(transfer.Recipient) == "" {
		return fmt.Errorf("recipient must not be empty")
	}
	if transfer.Amount == nil || !transfer.Amount.IsValid() || !transfer.Amount.IsPositive() {
		return fmt.Errorf("amount must be a valid positive coin")
	}
	if transfer.AssetDenom == "" || transfer.AssetDenom != transfer.Amount.Denom {
		return fmt.Errorf("asset_denom must match amount denomination")
	}
	if transfer.SourceChain == "" {
		return fmt.Errorf("source_chain must not be empty")
	}
	if _, found := supported[transfer.DestinationChain]; !found {
		return fmt.Errorf("destination_chain %q is not supported", transfer.DestinationChain)
	}
	switch transfer.Status {
	case "pending", "completed", "failed", "timeout":
	default:
		return fmt.Errorf("invalid status %q", transfer.Status)
	}
	return nil
}

func recordStateTransfer(records map[uint64]BridgeTransfer, stateIDs map[uint64]struct{}, transfer BridgeTransfer) error {
	if _, found := stateIDs[transfer.Id]; found {
		return fmt.Errorf("duplicate transfer id across pending/completed state: %d", transfer.Id)
	}
	record, found := records[transfer.Id]
	if !found {
		return fmt.Errorf("state transfer %d has no bridge transfer record", transfer.Id)
	}
	if !bridgeTransfersEqual(record, transfer) {
		return fmt.Errorf("state transfer %d does not match its bridge transfer record", transfer.Id)
	}
	stateIDs[transfer.Id] = struct{}{}
	return nil
}

func bridgeTransfersEqual(a, b BridgeTransfer) bool {
	if a.Id != b.Id || a.Sender != b.Sender || a.Recipient != b.Recipient ||
		a.SourceChain != b.SourceChain || a.DestinationChain != b.DestinationChain ||
		a.AssetDenom != b.AssetDenom || a.Status != b.Status || a.Timestamp != b.Timestamp {
		return false
	}
	if a.Amount == nil || b.Amount == nil {
		return a.Amount == nil && b.Amount == nil
	}
	return a.Amount.Denom == b.Amount.Denom && a.Amount.Amount.String() == b.Amount.Amount.String()
}

func validateGenesisTransferMeta(entry TransferMetaEntry, transfer BridgeTransfer) error {
	switch entry.Custody {
	case "", TransferCustodyLocal:
		// Legacy records are preserved but cannot be finalized by IBC callbacks.
		return nil
	case TransferCustodyIBC:
	default:
		return fmt.Errorf("unknown custody %q", entry.Custody)
	}

	if entry.IbcSequence == 0 {
		return fmt.Errorf("IBC custody requires a nonzero packet sequence")
	}
	if entry.TimeoutBlocks == 0 || entry.TimeoutBlocks > maxTransferTimeoutBlocks {
		return fmt.Errorf("IBC custody timeout_blocks must be between 1 and %d", maxTransferTimeoutBlocks)
	}
	if entry.TimeoutTimestamp == 0 {
		return fmt.Errorf("IBC custody requires a nonzero timeout timestamp")
	}
	if entry.PortId != DefaultPortID || entry.DestinationPortId != DefaultPortID ||
		entry.ChannelId == "" || entry.DestinationChannelId == "" ||
		entry.ConnectionId == "" || entry.ClientId == "" {
		return fmt.Errorf("IBC custody has incomplete route binding")
	}
	if entry.Sender != authtypes.NewModuleAddress(ModuleName).String() {
		return fmt.Errorf("IBC custody sender must be the crosschain module account")
	}
	if entry.Receiver != transfer.Recipient {
		return fmt.Errorf("IBC custody receiver does not match transfer")
	}
	packetDenom := ibctransfertypes.ExtractDenomFromPath(entry.Denom)
	if err := packetDenom.Validate(); err != nil || packetDenom.Path() != entry.Denom || packetDenom.IBCDenom() != transfer.AssetDenom {
		return fmt.Errorf("IBC custody packet denomination does not match transfer asset")
	}
	amount, err := strconv.ParseUint(entry.Amount, 10, 64)
	if err != nil || amount == 0 || transfer.Amount == nil || entry.Amount != transfer.Amount.Amount.String() {
		return fmt.Errorf("IBC custody amount does not match transfer")
	}
	memoID, ok := ParseBridgeMemo(entry.Memo)
	if !ok || memoID != entry.Id {
		return fmt.Errorf("IBC custody memo does not match transfer id")
	}
	return nil
}
