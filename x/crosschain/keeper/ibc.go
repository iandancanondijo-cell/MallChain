package keeper

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	ibctransfertypes "github.com/cosmos/ibc-go/v10/modules/apps/transfer/types"
	clienttypes "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	channeltypes "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"

	"marketplace/x/crosschain/types"
)

const (
	defaultTransferTimeoutBlocks = uint64(1000)
	maxTransferTimeoutBlocks     = uint64(1_000_000)
)

func (k Keeper) emitBridgeEvent(ctx sdk.Context, eventType string, attrs ...sdk.Attribute) {
	base := []sdk.Attribute{sdk.NewAttribute(sdk.AttributeKeyModule, types.ModuleName)}
	base = append(base, attrs...)
	ctx.EventManager().EmitEvent(sdk.NewEvent(eventType, base...))
}

func (k Keeper) sendOutboundIBCTransfer(ctx sdk.Context, transfer types.BridgeTransfer, transferID uint64, route types.ChainRoute) error {
	params, err := k.GetParams(ctx)
	if err != nil {
		return err
	}

	timeoutBlocks := params.TransferTimeoutBlocks
	if timeoutBlocks == 0 {
		timeoutBlocks = defaultTransferTimeoutBlocks
	}
	if timeoutBlocks > maxTransferTimeoutBlocks {
		return fmt.Errorf("%w: timeout_blocks exceeds %d", types.ErrInvalidTransfer, maxTransferTimeoutBlocks)
	}
	timeoutTimestamp := uint64(ctx.BlockTime().Add(time.Duration(timeoutBlocks) * 5 * time.Second).UnixNano())
	if timeoutTimestamp == 0 {
		return types.ErrInvalidTransfer
	}
	if transfer.Amount == nil {
		return types.ErrInvalidAmount
	}

	coin := sdk.NewCoin(transfer.AssetDenom, transfer.Amount.Amount)
	token, err := k.ibcKeeper.TokenFromCoin(ctx, coin)
	if err != nil {
		return err
	}
	if token.Denom.IBCDenom() != coin.Denom || token.Amount != coin.Amount.String() {
		return fmt.Errorf("%w: ICS-20 denomination resolution changed the transfer asset", types.ErrInvalidTransfer)
	}
	moduleAddr := authtypes.NewModuleAddress(types.ModuleName)
	memo := types.FormatBridgeMemo(transferID)
	msg := ibctransfertypes.NewMsgTransfer(
		route.PortID,
		route.ChannelID,
		coin,
		moduleAddr.String(),
		transfer.Recipient,
		clienttypes.NewHeight(0, 0),
		timeoutTimestamp,
		memo,
	)

	resp, err := k.ibcKeeper.Transfer(ctx, msg)
	if err != nil {
		return err
	}
	if resp == nil || resp.Sequence == 0 {
		return fmt.Errorf("%w: ICS-20 returned no packet sequence", types.ErrInvalidTransfer)
	}

	meta := types.TransferMeta{
		InitHeight:           uint64(ctx.BlockHeight()),
		IBCSequence:          resp.Sequence,
		TimeoutBlocks:        timeoutBlocks,
		TimeoutTimestamp:     timeoutTimestamp,
		PortID:               route.PortID,
		ChannelID:            route.ChannelID,
		Custody:              types.TransferCustodyIBC,
		ConnectionID:         route.ConnectionID,
		ClientID:             route.ClientID,
		DestinationPortID:    route.CounterpartyPortID,
		DestinationChannelID: route.CounterpartyChannelID,
		Sender:               moduleAddr.String(),
		Receiver:             transfer.Recipient,
		Amount:               transfer.Amount.Amount.String(),
		Denom:                token.Denom.Path(),
		Memo:                 memo,
	}
	if err := k.TransferMeta.Set(ctx, transferID, meta); err != nil {
		return err
	}

	k.emitBridgeEvent(ctx, types.EventTypeBridgeInitiated,
		sdk.NewAttribute(types.AttributeKeyTransferID, strconv.FormatUint(transferID, 10)),
		sdk.NewAttribute(types.AttributeKeySender, transfer.Sender),
		sdk.NewAttribute(types.AttributeKeyRecipient, transfer.Recipient),
		sdk.NewAttribute(types.AttributeKeyAmount, transfer.Amount.String()),
		sdk.NewAttribute(types.AttributeKeyDestChain, transfer.DestinationChain),
		sdk.NewAttribute(types.AttributeKeyChannelID, route.ChannelID),
		sdk.NewAttribute(types.AttributeKeyPortID, route.PortID),
	)
	return nil
}

// HandleInboundIBCTransfer reserves the bridge memo namespace but does not
// emit a bridge-receipt event. A remote sender chooses the memo, so observing a
// well-formed bridge memo cannot authenticate the origin of an inbound token.
// ICS-20 remains the sole authority for receiving and minting/burning tokens.
func (k Keeper) HandleInboundIBCTransfer(_ sdk.Context, _ channeltypes.Packet, data ibctransfertypes.FungibleTokenPacketData) error {
	if !strings.HasPrefix(data.Memo, types.BridgeMemoPrefix) {
		return nil
	}
	if _, ok := types.ParseBridgeMemo(data.Memo); !ok {
		return fmt.Errorf("%w: malformed inbound bridge memo", types.ErrPacketIdentityMismatch)
	}
	return nil
}

type authenticatedBridgePacket struct {
	transferID uint64
	transfer   types.BridgeTransfer
	meta       types.TransferMeta
}

func packetMismatch(field string) error {
	return fmt.Errorf("%w: %s", types.ErrPacketIdentityMismatch, field)
}

// authenticateBridgePacket binds a callback to the exact packet committed by
// ICS-20 and to the original bridge transfer. A nil result means this is an
// ordinary non-bridge ICS-20 packet and must pass through unchanged.
func (k Keeper) authenticateBridgePacket(ctx sdk.Context, packet channeltypes.Packet) (*authenticatedBridgePacket, error) {
	var data ibctransfertypes.FungibleTokenPacketData
	if err := ibctransfertypes.ModuleCdc.UnmarshalJSON(packet.GetData(), &data); err != nil {
		// ICS-20 owns malformed packet validation. The bridge cannot identify a
		// packet it cannot decode, so it must not interfere with normal traffic.
		return nil, nil
	}
	if !strings.HasPrefix(data.Memo, types.BridgeMemoPrefix) {
		return nil, nil
	}

	transferID, ok := types.ParseBridgeMemo(data.Memo)
	if !ok {
		return nil, fmt.Errorf("%w: malformed bridge memo", types.ErrPacketIdentityMismatch)
	}
	meta, err := k.TransferMeta.Get(ctx, transferID)
	if err != nil {
		return nil, fmt.Errorf("%w: metadata for transfer %d is unavailable: %v", types.ErrPacketIdentityMismatch, transferID, err)
	}
	transfer, err := k.GetBridgeTransfer(ctx, transferID)
	if err != nil {
		return nil, fmt.Errorf("%w: transfer %d is unavailable: %v", types.ErrPacketIdentityMismatch, transferID, err)
	}
	if transfer.Status != BridgeTransferStatus_PENDING {
		return nil, types.ErrTransferAlreadyCompleted
	}
	if meta.Custody != types.TransferCustodyIBC || meta.IBCSequence == 0 {
		return nil, packetMismatch("transfer is not in authenticated IBC custody")
	}

	checks := []struct {
		name string
		got  string
		want string
	}{
		{"source port", packet.SourcePort, meta.PortID},
		{"source channel", packet.SourceChannel, meta.ChannelID},
		{"destination port", packet.DestinationPort, meta.DestinationPortID},
		{"destination channel", packet.DestinationChannel, meta.DestinationChannelID},
		{"sender", data.Sender, meta.Sender},
		{"receiver", data.Receiver, meta.Receiver},
		{"amount", data.Amount, meta.Amount},
		{"denom", data.Denom, meta.Denom},
		{"memo", data.Memo, meta.Memo},
	}
	for _, check := range checks {
		if check.got != check.want {
			return nil, packetMismatch(check.name)
		}
	}
	if packet.Sequence != meta.IBCSequence {
		return nil, packetMismatch("sequence")
	}
	if packet.TimeoutTimestamp != meta.TimeoutTimestamp || meta.TimeoutTimestamp == 0 {
		return nil, packetMismatch("timeout timestamp")
	}
	if packet.TimeoutHeight.RevisionNumber != meta.TimeoutHeightRevisionNumber ||
		packet.TimeoutHeight.RevisionHeight != meta.TimeoutHeightRevisionHeight {
		return nil, packetMismatch("timeout height")
	}
	if meta.PortID == "" || meta.ChannelID == "" || meta.DestinationPortID == "" ||
		meta.DestinationChannelID == "" || meta.ConnectionID == "" || meta.ClientID == "" {
		return nil, packetMismatch("incomplete route binding")
	}
	if transfer.Id != transferID || transfer.Amount == nil {
		return nil, packetMismatch("transfer identity")
	}
	if data.Sender != authtypes.NewModuleAddress(types.ModuleName).String() {
		return nil, packetMismatch("packet sender is not the crosschain custody account")
	}
	packetDenom := ibctransfertypes.ExtractDenomFromPath(data.Denom)
	if err := packetDenom.Validate(); err != nil || packetDenom.Path() != data.Denom {
		return nil, packetMismatch("non-canonical packet denomination")
	}
	if transfer.Recipient != data.Receiver ||
		transfer.AssetDenom != packetDenom.IBCDenom() || transfer.Amount.Denom != transfer.AssetDenom ||
		transfer.Amount.Amount.String() != data.Amount {
		return nil, packetMismatch("transfer contents")
	}
	if data.Memo != types.FormatBridgeMemo(transferID) {
		return nil, packetMismatch("non-canonical memo")
	}

	return &authenticatedBridgePacket{transferID: transferID, transfer: transfer, meta: meta}, nil
}

func parseAcknowledgement(acknowledgement []byte) (channeltypes.Acknowledgement, error) {
	var ack channeltypes.Acknowledgement
	if err := channeltypes.SubModuleCdc.UnmarshalJSON(acknowledgement, &ack); err != nil {
		return ack, err
	}
	if ack.Response == nil {
		return ack, fmt.Errorf("%w: acknowledgement has no result", types.ErrPacketIdentityMismatch)
	}
	return ack, nil
}

// AuthenticateOutboundIBCAck performs bridge bookkeeping checks without
// mutating state. Middleware calls this before ICS-20 so malformed or spoofed
// callbacks cannot move tokens. Zero means a non-bridge packet.
func (k Keeper) AuthenticateOutboundIBCAck(ctx sdk.Context, packet channeltypes.Packet, acknowledgement []byte) (uint64, error) {
	bridgePacket, err := k.authenticateBridgePacket(ctx, packet)
	if err != nil || bridgePacket == nil {
		return 0, err
	}
	if _, err := parseAcknowledgement(acknowledgement); err != nil {
		return 0, err
	}
	return bridgePacket.transferID, nil
}

// AuthenticateOutboundIBCTimeout performs the bridge checks for a timeout
// before ICS-20 returns custody to this module.
func (k Keeper) AuthenticateOutboundIBCTimeout(ctx sdk.Context, packet channeltypes.Packet) (uint64, error) {
	bridgePacket, err := k.authenticateBridgePacket(ctx, packet)
	if err != nil || bridgePacket == nil {
		return 0, err
	}
	return bridgePacket.transferID, nil
}

// HandleOutboundIBCAck finalizes an authenticated callback. The middleware
// must invoke ICS-20's OnAcknowledgementPacket before calling this method.
func (k Keeper) HandleOutboundIBCAck(ctx sdk.Context, packet channeltypes.Packet, acknowledgement []byte) error {
	bridgePacket, err := k.authenticateBridgePacket(ctx, packet)
	if err != nil || bridgePacket == nil {
		return err
	}
	ack, err := parseAcknowledgement(acknowledgement)
	if err != nil {
		return err
	}
	if ack.Success() {
		return k.finalizeCompletedTransfer(ctx, *bridgePacket)
	}
	return k.finalizeRefundedTransfer(ctx, *bridgePacket, BridgeTransferStatus_FAILED, types.EventTypeBridgeRefunded)
}

// HandleOutboundIBCTimeout finalizes an authenticated timeout after ICS-20 has
// refunded the packet sender (the crosschain module account).
func (k Keeper) HandleOutboundIBCTimeout(ctx sdk.Context, packet channeltypes.Packet) error {
	bridgePacket, err := k.authenticateBridgePacket(ctx, packet)
	if err != nil || bridgePacket == nil {
		return err
	}
	return k.finalizeRefundedTransfer(ctx, *bridgePacket, BridgeTransferStatus_TIMEOUT, types.EventTypeBridgeTimedOut)
}

func (k Keeper) finalizeCompletedTransfer(ctx sdk.Context, bridgePacket authenticatedBridgePacket) error {
	transfer := bridgePacket.transfer
	transfer.Status = BridgeTransferStatus_COMPLETED
	if err := k.BridgeTransfers.Set(ctx, bridgePacket.transferID, transfer); err != nil {
		return err
	}
	if err := k.finalizeTransfer(ctx, bridgePacket.transferID, transfer); err != nil {
		return err
	}
	if err := k.TransferMeta.Remove(ctx, bridgePacket.transferID); err != nil {
		return err
	}

	k.emitBridgeEvent(ctx, types.EventTypeBridgeCompleted,
		sdk.NewAttribute(types.AttributeKeyTransferID, strconv.FormatUint(bridgePacket.transferID, 10)),
		sdk.NewAttribute(types.AttributeKeyStatus, transfer.Status),
		sdk.NewAttribute(types.AttributeKeyChannelID, bridgePacket.meta.ChannelID),
	)
	return nil
}

func (k Keeper) finalizeRefundedTransfer(ctx sdk.Context, bridgePacket authenticatedBridgePacket, status, eventType string) error {
	transfer := bridgePacket.transfer
	senderAddr, err := sdk.AccAddressFromBech32(transfer.Sender)
	if err != nil {
		return err
	}
	if transfer.Amount == nil {
		return types.ErrInvalidAmount
	}

	// ICS-20 has already returned the exact packet funds to this module. Only
	// now may the bridge return them to the original sender.
	if err := k.bankKeeper.SendCoinsFromModuleToAccount(ctx, types.ModuleName, senderAddr, sdk.NewCoins(*transfer.Amount)); err != nil {
		return err
	}

	transfer.Status = status
	if err := k.BridgeTransfers.Set(ctx, bridgePacket.transferID, transfer); err != nil {
		return err
	}
	if err := k.finalizeTransfer(ctx, bridgePacket.transferID, transfer); err != nil {
		return err
	}
	if err := k.TransferMeta.Remove(ctx, bridgePacket.transferID); err != nil {
		return err
	}

	k.emitBridgeEvent(ctx, eventType,
		sdk.NewAttribute(types.AttributeKeyTransferID, strconv.FormatUint(bridgePacket.transferID, 10)),
		sdk.NewAttribute(types.AttributeKeySender, transfer.Sender),
		sdk.NewAttribute(types.AttributeKeyAmount, transfer.Amount.String()),
		sdk.NewAttribute(types.AttributeKeyStatus, transfer.Status),
	)
	return nil
}

// finalizeTransfer removes a pending record and appends its final state. Only
// successful outbound deliveries contribute to completed chain balances, and
// balances are keyed by both destination chain and denomination.
func (k Keeper) finalizeTransfer(ctx context.Context, transferID uint64, transfer types.BridgeTransfer) error {
	bridgeState, err := k.BridgeState.Get(ctx)
	if err != nil {
		return err
	}

	pending := make([]*types.BridgeTransfer, 0, len(bridgeState.PendingTransfers))
	for _, candidate := range bridgeState.PendingTransfers {
		if candidate == nil || candidate.Id != transferID {
			pending = append(pending, candidate)
		}
	}
	bridgeState.PendingTransfers = pending
	transferCopy := transfer
	bridgeState.CompletedTransfers = append(bridgeState.CompletedTransfers, &transferCopy)

	if transfer.Status == BridgeTransferStatus_COMPLETED && transfer.Amount != nil {
		if bridgeState.ChainBalances == nil {
			bridgeState.ChainBalances = make(map[string]uint64)
		}
		key := transfer.DestinationChain + "/" + transfer.Amount.Denom
		delta := ^uint64(0)
		if transfer.Amount.Amount.IsUint64() {
			delta = transfer.Amount.Amount.Uint64()
		}
		total, saturated := saturatingAddUint64(bridgeState.ChainBalances[key], delta)
		bridgeState.ChainBalances[key] = total
		if saturated {
			sdkCtx := sdk.UnwrapSDKContext(ctx)
			k.emitBridgeEvent(sdkCtx, types.EventTypeBalanceSaturated,
				sdk.NewAttribute(types.AttributeKeyTransferID, strconv.FormatUint(transferID, 10)),
				sdk.NewAttribute(types.AttributeKeyDestChain, transfer.DestinationChain),
				sdk.NewAttribute("denom", transfer.Amount.Denom),
				sdk.NewAttribute("balance", strconv.FormatUint(total, 10)),
			)
		}
	}

	return k.BridgeState.Set(ctx, bridgeState)
}

// saturatingAddUint64 keeps informational accounting from overflowing. Custody
// finalization must never fail after ICS-20 has delivered or refunded a packet
// merely because a cumulative statistics counter reached its wire-format limit.
func saturatingAddUint64(current, delta uint64) (uint64, bool) {
	if ^uint64(0)-current < delta {
		return ^uint64(0), true
	}
	return current + delta, false
}
