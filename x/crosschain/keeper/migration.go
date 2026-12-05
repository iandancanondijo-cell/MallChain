package keeper

import (
	"bytes"
	"fmt"
	"sort"

	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	ibctransfertypes "github.com/cosmos/ibc-go/v10/modules/apps/transfer/types"
	clienttypes "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	channeltypes "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"

	"marketplace/x/crosschain/types"
)

type migrationTransferUpdate struct {
	id       uint64
	transfer types.BridgeTransfer
}

type migrationMetadataUpdate struct {
	id     uint64
	meta   types.TransferMeta
	remove bool
}

// MigrateV1ToV2 upgrades the state written by the legacy bridge without
// inferring delivery from local bookkeeping. Pending IBC records are rebuilt
// from their authoritative BridgeTransfer, live channel/connection binding,
// ICS-20 denomination trace, and exact packet commitment. Legacy local records
// remain pending local custody: pooled module balances cannot prove which
// record owns which coins, so this migration never refunds them speculatively.
//
// Finalized legacy records are normalized ("timed_out" becomes "timeout"),
// stale metadata is removed, and informational chain balances are rebuilt from
// completed BridgeTransfer records using destination/denomination keys. All
// validation finishes before the first write so an ambiguous record aborts the
// upgrade without partially migrating state. Writes are staged in a cache and
// committed only after every transfer, metadata, and state update succeeds.
func (k Keeper) MigrateV1ToV2(ctx sdk.Context) error {
	cacheCtx, write := ctx.CacheContext()
	if err := k.migrateV1ToV2(cacheCtx); err != nil {
		return err
	}
	write()
	return nil
}

func (k Keeper) migrateV1ToV2(ctx sdk.Context) error {
	state, err := k.GetBridgeState(ctx)
	if err != nil {
		return fmt.Errorf("load crosschain state for migration: %w", err)
	}

	records := make(map[uint64]types.BridgeTransfer)
	transferUpdates := make([]migrationTransferUpdate, 0)
	var maxTransferID uint64
	if err := k.BridgeTransfers.Walk(ctx, nil, func(id uint64, transfer types.BridgeTransfer) (bool, error) {
		normalized, changed, err := normalizeLegacyBridgeTransfer(id, transfer)
		if err != nil {
			return false, err
		}
		records[id] = normalized
		if id > maxTransferID {
			maxTransferID = id
		}
		if changed {
			transferUpdates = append(transferUpdates, migrationTransferUpdate{id: id, transfer: normalized})
		}
		return false, nil
	}); err != nil {
		return fmt.Errorf("scan crosschain transfers for migration: %w", err)
	}

	if state.NextTransferId == 0 {
		if len(records) != 0 {
			return fmt.Errorf("crosschain migration found transfers with next_transfer_id unset")
		}
		state.NextTransferId = 1
	}
	if maxTransferID >= state.NextTransferId {
		return fmt.Errorf("crosschain migration found transfer id %d not below next_transfer_id %d", maxTransferID, state.NextTransferId)
	}

	// Every legacy pending-state entry must still have an authoritative record.
	// The pending slice is then rebuilt deterministically from those records so
	// no pending transfer can be dropped by stale denormalized state.
	oldPendingIDs := make(map[uint64]struct{}, len(state.PendingTransfers))
	for _, pending := range state.PendingTransfers {
		if pending == nil {
			return fmt.Errorf("crosschain migration found nil pending state")
		}
		if _, found := records[pending.Id]; !found {
			return fmt.Errorf("crosschain migration found pending state %d without a transfer record", pending.Id)
		}
		if _, duplicate := oldPendingIDs[pending.Id]; duplicate {
			return fmt.Errorf("crosschain migration found duplicate pending state %d", pending.Id)
		}
		oldPendingIDs[pending.Id] = struct{}{}
	}

	pendingIDs := make([]uint64, 0)
	for id, transfer := range records {
		if transfer.Status == BridgeTransferStatus_PENDING {
			pendingIDs = append(pendingIDs, id)
		}
	}
	if uint64(len(pendingIDs)) > types.MaxPendingTransfers {
		return fmt.Errorf("crosschain migration found %d pending transfers, maximum is %d", len(pendingIDs), types.MaxPendingTransfers)
	}
	sort.Slice(pendingIDs, func(i, j int) bool { return pendingIDs[i] < pendingIDs[j] })
	state.PendingTransfers = make([]*types.BridgeTransfer, 0, len(pendingIDs))
	for _, id := range pendingIDs {
		transfer := records[id]
		state.PendingTransfers = append(state.PendingTransfers, &transfer)
	}

	// Completed history may intentionally be pruned, so finalized records do not
	// have to appear here. Entries that remain must match their authoritative
	// record in every field except the normalized legacy status.
	completedIDs := make(map[uint64]struct{}, len(state.CompletedTransfers))
	normalizedCompleted := make([]*types.BridgeTransfer, 0, len(state.CompletedTransfers))
	for _, completed := range state.CompletedTransfers {
		if completed == nil {
			return fmt.Errorf("crosschain migration found nil completed state")
		}
		record, found := records[completed.Id]
		if !found {
			return fmt.Errorf("crosschain migration found completed state %d without a transfer record", completed.Id)
		}
		if record.Status == BridgeTransferStatus_PENDING {
			return fmt.Errorf("crosschain migration found pending transfer %d in completed state", completed.Id)
		}
		if !legacyBridgeTransfersEqualIgnoringStatus(*completed, record) {
			return fmt.Errorf("crosschain migration found completed state %d inconsistent with its transfer record", completed.Id)
		}
		if _, duplicate := completedIDs[completed.Id]; duplicate {
			return fmt.Errorf("crosschain migration found duplicate completed state %d", completed.Id)
		}
		completedIDs[completed.Id] = struct{}{}
		transfer := record
		normalizedCompleted = append(normalizedCompleted, &transfer)
	}
	state.CompletedTransfers = normalizedCompleted
	state.ChainBalances = make(map[string]uint64)
	for _, transfer := range records {
		if transfer.Status != BridgeTransferStatus_COMPLETED {
			continue
		}
		key := transfer.DestinationChain + "/" + transfer.AssetDenom
		delta := ^uint64(0)
		if transfer.Amount.Amount.IsUint64() {
			delta = transfer.Amount.Amount.Uint64()
		}
		total, _ := saturatingAddUint64(state.ChainBalances[key], delta)
		state.ChainBalances[key] = total
	}

	metadataUpdates := make([]migrationMetadataUpdate, 0)
	metadataIDs := make(map[uint64]struct{})
	if err := k.TransferMeta.Walk(ctx, nil, func(id uint64, meta types.TransferMeta) (bool, error) {
		if _, duplicate := metadataIDs[id]; duplicate {
			return false, fmt.Errorf("crosschain migration found duplicate metadata %d", id)
		}
		metadataIDs[id] = struct{}{}
		record, found := records[id]
		if !found {
			return false, fmt.Errorf("crosschain migration found metadata %d without a transfer record", id)
		}
		if record.Status != BridgeTransferStatus_PENDING {
			metadataUpdates = append(metadataUpdates, migrationMetadataUpdate{id: id, remove: true})
			return false, nil
		}

		migrated, err := k.migrateLegacyTransferMetadata(ctx, id, record, meta)
		if err != nil {
			return false, err
		}
		if migrated != meta {
			metadataUpdates = append(metadataUpdates, migrationMetadataUpdate{id: id, meta: migrated})
		}
		return false, nil
	}); err != nil {
		return fmt.Errorf("scan crosschain metadata for migration: %w", err)
	}
	for _, id := range pendingIDs {
		if _, found := metadataIDs[id]; !found {
			return fmt.Errorf("crosschain migration found pending transfer %d without custody metadata", id)
		}
	}

	for _, update := range transferUpdates {
		if err := k.BridgeTransfers.Set(ctx, update.id, update.transfer); err != nil {
			return fmt.Errorf("write migrated transfer %d: %w", update.id, err)
		}
	}
	for _, update := range metadataUpdates {
		if update.remove {
			if err := k.TransferMeta.Remove(ctx, update.id); err != nil {
				return fmt.Errorf("remove stale metadata %d: %w", update.id, err)
			}
			continue
		}
		if err := k.TransferMeta.Set(ctx, update.id, update.meta); err != nil {
			return fmt.Errorf("write migrated metadata %d: %w", update.id, err)
		}
	}
	if err := k.BridgeState.Set(ctx, state); err != nil {
		return fmt.Errorf("write migrated crosschain state: %w", err)
	}

	ctx.Logger().Info("migrated crosschain custody state to v2",
		"transfers", len(records),
		"pending", len(pendingIDs),
		"metadata_updates", len(metadataUpdates),
		"transfer_updates", len(transferUpdates),
	)
	return nil
}

func normalizeLegacyBridgeTransfer(id uint64, transfer types.BridgeTransfer) (types.BridgeTransfer, bool, error) {
	if id == 0 || transfer.Id != id {
		return types.BridgeTransfer{}, false, fmt.Errorf("crosschain migration found transfer key %d with id %d", id, transfer.Id)
	}
	changed := false
	if transfer.Status == "timed_out" {
		transfer.Status = BridgeTransferStatus_TIMEOUT
		changed = true
	}
	switch transfer.Status {
	case BridgeTransferStatus_PENDING, BridgeTransferStatus_COMPLETED, BridgeTransferStatus_FAILED, BridgeTransferStatus_TIMEOUT:
	default:
		return types.BridgeTransfer{}, false, fmt.Errorf("crosschain migration found transfer %d with invalid status %q", id, transfer.Status)
	}
	if _, err := sdk.AccAddressFromBech32(transfer.Sender); err != nil {
		return types.BridgeTransfer{}, false, fmt.Errorf("crosschain migration found transfer %d with invalid sender: %w", id, err)
	}
	if transfer.Recipient == "" {
		return types.BridgeTransfer{}, false, fmt.Errorf("crosschain migration found transfer %d with empty recipient", id)
	}
	if transfer.Amount == nil || !transfer.Amount.IsValid() || !transfer.Amount.IsPositive() {
		return types.BridgeTransfer{}, false, fmt.Errorf("crosschain migration found transfer %d with invalid amount", id)
	}
	if transfer.AssetDenom == "" || transfer.AssetDenom != transfer.Amount.Denom {
		return types.BridgeTransfer{}, false, fmt.Errorf("crosschain migration found transfer %d with inconsistent asset denomination", id)
	}
	if transfer.SourceChain == "" || transfer.DestinationChain == "" {
		return types.BridgeTransfer{}, false, fmt.Errorf("crosschain migration found transfer %d with incomplete chain binding", id)
	}
	return transfer, changed, nil
}

func legacyBridgeTransfersEqualIgnoringStatus(a, b types.BridgeTransfer) bool {
	if a.Id != b.Id || a.Sender != b.Sender || a.Recipient != b.Recipient ||
		a.SourceChain != b.SourceChain || a.DestinationChain != b.DestinationChain ||
		a.AssetDenom != b.AssetDenom || a.Timestamp != b.Timestamp {
		return false
	}
	if a.Amount == nil || b.Amount == nil {
		return a.Amount == nil && b.Amount == nil
	}
	return a.Amount.Denom == b.Amount.Denom && a.Amount.Amount.String() == b.Amount.Amount.String()
}

func (k Keeper) migrateLegacyTransferMetadata(ctx sdk.Context, id uint64, transfer types.BridgeTransfer, meta types.TransferMeta) (types.TransferMeta, error) {
	hasPacketFields := meta.IBCSequence != 0 || meta.TimeoutTimestamp != 0 ||
		meta.PortID != "" || meta.ChannelID != "" || meta.ConnectionID != "" || meta.ClientID != "" ||
		meta.DestinationPortID != "" || meta.DestinationChannelID != "" || meta.Sender != "" ||
		meta.Receiver != "" || meta.Amount != "" || meta.Denom != "" || meta.Memo != "" ||
		meta.TimeoutHeightRevisionNumber != 0 || meta.TimeoutHeightRevisionHeight != 0

	if meta.Custody == types.TransferCustodyLocal || (meta.Custody == "" && meta.IBCSequence == 0) {
		if hasPacketFields {
			return types.TransferMeta{}, fmt.Errorf("crosschain migration found local transfer %d with IBC packet fields", id)
		}
		meta.Custody = types.TransferCustodyLocal
		return meta, nil
	}
	if meta.Custody != "" && meta.Custody != types.TransferCustodyIBC {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration found transfer %d with unknown custody %q", id, meta.Custody)
	}
	if meta.IBCSequence == 0 {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration found IBC transfer %d without a packet sequence", id)
	}
	if meta.TimeoutBlocks == 0 || meta.TimeoutBlocks > maxTransferTimeoutBlocks {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration found IBC transfer %d with invalid timeout_blocks %d", id, meta.TimeoutBlocks)
	}
	if meta.TimeoutTimestamp == 0 {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration found IBC transfer %d without a timeout timestamp", id)
	}
	if meta.PortID == "" {
		meta.PortID = types.DefaultPortID
	}
	if meta.PortID != types.DefaultPortID || meta.ChannelID == "" {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration found IBC transfer %d with an unsupported source endpoint", id)
	}

	channel, found := k.ibcChannelKeeper.GetChannel(ctx, meta.PortID, meta.ChannelID)
	if !found {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration found IBC transfer %d on missing channel %s/%s", id, meta.PortID, meta.ChannelID)
	}
	if channel.State != channeltypes.OPEN && channel.State != channeltypes.CLOSED {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration found IBC transfer %d on channel %s in state %s", id, meta.ChannelID, channel.State)
	}
	if channel.Ordering != channeltypes.UNORDERED || channel.Version != ibctransfertypes.V1 {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration found IBC transfer %d on a non-ICS-20-v1 unordered channel", id)
	}
	if len(channel.ConnectionHops) != 1 || channel.ConnectionHops[0] == "" {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration found IBC transfer %d without one connection hop", id)
	}
	connectionID := channel.ConnectionHops[0]
	connection, err := k.ibcChannelKeeper.GetConnection(ctx, connectionID)
	if err != nil {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration found IBC transfer %d with unavailable connection %s: %w", id, connectionID, err)
	}
	if connection.ClientId == "" {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration found IBC transfer %d with an unbound connection client", id)
	}
	clientID := connection.ClientId
	destinationPortID := channel.Counterparty.PortId
	destinationChannelID := channel.Counterparty.ChannelId
	if destinationPortID != types.DefaultPortID || destinationChannelID == "" {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration found IBC transfer %d with an invalid counterparty endpoint", id)
	}

	token, err := k.ibcKeeper.TokenFromCoin(ctx, *transfer.Amount)
	if err != nil {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration could not resolve the packet denomination for transfer %d: %w", id, err)
	}
	if err := token.Denom.Validate(); err != nil {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration resolved an invalid packet denomination for transfer %d: %w", id, err)
	}
	if token.Denom.IBCDenom() != transfer.AssetDenom || token.Amount != transfer.Amount.Amount.String() {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration resolved a different asset for transfer %d", id)
	}

	sender := authtypes.NewModuleAddress(types.ModuleName).String()
	receiver := transfer.Recipient
	amount := transfer.Amount.Amount.String()
	memo := types.FormatBridgeMemo(id)
	canonicalDenom := token.Denom.Path()
	optionalChecks := []struct {
		name string
		got  string
		want string
	}{
		{"connection", meta.ConnectionID, connectionID},
		{"client", meta.ClientID, clientID},
		{"destination port", meta.DestinationPortID, destinationPortID},
		{"destination channel", meta.DestinationChannelID, destinationChannelID},
		{"sender", meta.Sender, sender},
		{"receiver", meta.Receiver, receiver},
		{"amount", meta.Amount, amount},
		{"memo", meta.Memo, memo},
	}
	for _, check := range optionalChecks {
		if check.got != "" && check.got != check.want {
			return types.TransferMeta{}, fmt.Errorf("crosschain migration found transfer %d metadata %s %q, want %q", id, check.name, check.got, check.want)
		}
	}
	if meta.Denom != "" && meta.Denom != canonicalDenom && meta.Denom != transfer.AssetDenom {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration found transfer %d with neither canonical nor legacy packet denomination %q", id, meta.Denom)
	}

	packetData := ibctransfertypes.NewFungibleTokenPacketData(canonicalDenom, amount, sender, receiver, memo)
	packet := channeltypes.NewPacket(
		packetData.GetBytes(),
		meta.IBCSequence,
		meta.PortID,
		meta.ChannelID,
		destinationPortID,
		destinationChannelID,
		clienttypes.NewHeight(meta.TimeoutHeightRevisionNumber, meta.TimeoutHeightRevisionHeight),
		meta.TimeoutTimestamp,
	)
	commitment := k.ibcChannelKeeper.GetPacketCommitment(ctx, packet.SourcePort, packet.SourceChannel, packet.Sequence)
	if len(commitment) == 0 {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration found pending IBC transfer %d without its packet commitment", id)
	}
	if !bytes.Equal(commitment, channeltypes.CommitPacket(packet)) {
		return types.TransferMeta{}, fmt.Errorf("crosschain migration found transfer %d packet commitment does not match its reconstructed packet", id)
	}

	meta.Custody = types.TransferCustodyIBC
	meta.ConnectionID = connectionID
	meta.ClientID = clientID
	meta.DestinationPortID = destinationPortID
	meta.DestinationChannelID = destinationChannelID
	meta.Sender = sender
	meta.Receiver = receiver
	meta.Amount = amount
	meta.Denom = canonicalDenom
	meta.Memo = memo
	return meta, nil
}
