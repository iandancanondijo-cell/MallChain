package keeper_test

import (
	"fmt"
	"testing"

	"cosmossdk.io/math"
	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	channeltypes "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"
	"github.com/stretchr/testify/require"

	"marketplace/x/crosschain/keeper"
	"marketplace/x/crosschain/types"
)

func downgradeMetadataToLegacyV1(t *testing.T, f *fixture, id uint64, packet channeltypes.Packet) types.TransferMeta {
	t.Helper()
	current, err := f.k.TransferMeta.Get(f.ctx, id)
	require.NoError(t, err)
	legacy := types.TransferMeta{
		InitHeight:       current.InitHeight,
		IBCSequence:      packet.Sequence,
		TimeoutBlocks:    current.TimeoutBlocks,
		TimeoutTimestamp: packet.TimeoutTimestamp,
		PortID:           packet.SourcePort,
		ChannelID:        packet.SourceChannel,
	}
	require.NoError(t, f.k.TransferMeta.Set(f.ctx, id, legacy))
	return legacy
}

func TestMigrateV1ToV2ReconstructsLegacyIBCMetadata(t *testing.T) {
	f := initFixture(t)
	id, packet, _ := f.startTransfer(t, 500)
	expected, err := f.k.TransferMeta.Get(f.ctx, id)
	require.NoError(t, err)
	downgradeMetadataToLegacyV1(t, f, id, packet)

	require.NoError(t, f.k.MigrateV1ToV2(f.ctx))
	meta, err := f.k.TransferMeta.Get(f.ctx, id)
	require.NoError(t, err)
	require.Equal(t, expected, meta)
	require.Equal(t, types.TransferCustodyIBC, meta.Custody)
	require.Equal(t, f.route.ConnectionID, meta.ConnectionID)
	require.Equal(t, f.route.ClientID, meta.ClientID)
	require.Equal(t, f.route.CounterpartyPortID, meta.DestinationPortID)
	require.Equal(t, f.route.CounterpartyChannelID, meta.DestinationChannelID)

	// The migrated identity must be sufficient for the real authenticated
	// callback path, and rerunning the migration must be harmless.
	require.NoError(t, f.k.MigrateV1ToV2(f.ctx))
	ack := acknowledgementJSON(t, channeltypes.NewResultAcknowledgement([]byte{1}))
	require.NoError(t, f.k.HandleOutboundIBCAck(f.ctx, packet, ack))
	transfer, err := f.k.GetBridgeTransfer(f.ctx, id)
	require.NoError(t, err)
	require.Equal(t, keeper.BridgeTransferStatus_COMPLETED, transfer.Status)
}

func TestMigrateV1ToV2RejectsMissingOrMismatchedPacketCommitment(t *testing.T) {
	for _, tc := range []struct {
		name   string
		mutate func(*fixture, channeltypes.Packet)
	}{
		{name: "missing", mutate: func(f *fixture, packet channeltypes.Packet) {
			delete(f.channels.commitments, fmt.Sprintf("%s/%s/%d", packet.SourcePort, packet.SourceChannel, packet.Sequence))
		}},
		{name: "mismatched", mutate: func(f *fixture, packet channeltypes.Packet) {
			key := fmt.Sprintf("%s/%s/%d", packet.SourcePort, packet.SourceChannel, packet.Sequence)
			f.channels.commitments[key] = []byte("not the committed packet")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := initFixture(t)
			id, packet, _ := f.startTransfer(t, 500)
			legacy := downgradeMetadataToLegacyV1(t, f, id, packet)
			tc.mutate(f, packet)

			require.Error(t, f.k.MigrateV1ToV2(f.ctx))
			meta, err := f.k.TransferMeta.Get(f.ctx, id)
			require.NoError(t, err)
			require.Equal(t, legacy, meta, "failed migration must not partially rewrite metadata")
			transfer, err := f.k.GetBridgeTransfer(f.ctx, id)
			require.NoError(t, err)
			require.Equal(t, keeper.BridgeTransferStatus_PENDING, transfer.Status)
		})
	}
}

func TestMigrateV1ToV2RollsBackWritesOnStoreFailure(t *testing.T) {
	f := initFixture(t)
	id, packet, _ := f.startTransfer(t, 500)
	expected, err := f.k.TransferMeta.Get(f.ctx, id)
	require.NoError(t, err)
	legacy := downgradeMetadataToLegacyV1(t, f, id, packet)
	beforeState, err := f.k.GetBridgeState(f.ctx)
	require.NoError(t, err)

	// Metadata is migrated before BridgeState. Failing that final write must
	// discard the staged metadata update rather than leave a half-migration.
	f.codec.failOnBridgeState = true
	require.ErrorContains(t, f.k.MigrateV1ToV2(f.ctx), "write migrated crosschain state")

	meta, err := f.k.TransferMeta.Get(f.ctx, id)
	require.NoError(t, err)
	require.Equal(t, legacy, meta, "earlier migration writes must roll back with the failed final write")
	afterState, err := f.k.GetBridgeState(f.ctx)
	require.NoError(t, err)
	require.Equal(t, beforeState, afterState)

	f.codec.failOnBridgeState = false
	require.NoError(t, f.k.MigrateV1ToV2(f.ctx), "the failed cache must not poison the parent store")
	meta, err = f.k.TransferMeta.Get(f.ctx, id)
	require.NoError(t, err)
	require.Equal(t, expected, meta)
}

func TestMigrateV1ToV2PreservesLegacyLocalCustodyWithoutSpeculativeRefund(t *testing.T) {
	f := initFixture(t)
	sender := testAddress("legacy-local-sender")
	amount := sdk.NewInt64Coin("uatom", 500)
	transfer := types.BridgeTransfer{
		Id: 1, Sender: sender.String(), Recipient: testAddress("legacy-local-recipient").String(),
		Amount: &amount, SourceChain: "marketplace", DestinationChain: "osmosis",
		AssetDenom: amount.Denom, Status: keeper.BridgeTransferStatus_PENDING,
	}
	require.NoError(t, f.k.SetBridgeTransfer(f.ctx, transfer))
	require.NoError(t, f.k.TransferMeta.Set(f.ctx, 1, types.TransferMeta{InitHeight: 1, TimeoutBlocks: 10}))
	require.NoError(t, f.k.SetBridgeState(f.ctx, types.BridgeState{
		NextTransferId: 2, PendingTransfers: []*types.BridgeTransfer{&transfer},
	}))
	moduleAddress := authtypes.NewModuleAddress(types.ModuleName).String()
	f.bank.balances[moduleAddress] = sdk.NewCoins(amount)

	require.NoError(t, f.k.MigrateV1ToV2(f.ctx))
	meta, err := f.k.TransferMeta.Get(f.ctx, 1)
	require.NoError(t, err)
	require.Equal(t, types.TransferCustodyLocal, meta.Custody)
	require.Zero(t, meta.IBCSequence)
	got, err := f.k.GetBridgeTransfer(f.ctx, 1)
	require.NoError(t, err)
	require.Equal(t, keeper.BridgeTransferStatus_PENDING, got.Status)
	require.Equal(t, amount, f.bank.balances[moduleAddress][0], "local custody must not be refunded without packet evidence")
}

func TestMigrateV1ToV2NormalizesFinalizedStatusesAndRebuildsBalances(t *testing.T) {
	f := initFixture(t)
	sender := testAddress("legacy-sender")
	recipient := testAddress("legacy-recipient")
	completedAmount := sdk.NewInt64Coin("uatom", 500)
	timedOutAmount := sdk.NewInt64Coin("uatom", 700)
	failedAmount := sdk.NewInt64Coin("uosmo", 800)
	completed := types.BridgeTransfer{
		Id: 1, Sender: sender.String(), Recipient: recipient.String(), Amount: &completedAmount,
		SourceChain: "marketplace", DestinationChain: "osmosis", AssetDenom: "uatom", Status: keeper.BridgeTransferStatus_COMPLETED,
	}
	timedOut := types.BridgeTransfer{
		Id: 2, Sender: sender.String(), Recipient: recipient.String(), Amount: &timedOutAmount,
		SourceChain: "marketplace", DestinationChain: "osmosis", AssetDenom: "uatom", Status: "timed_out",
	}
	failed := types.BridgeTransfer{
		Id: 3, Sender: sender.String(), Recipient: recipient.String(), Amount: &failedAmount,
		SourceChain: "marketplace", DestinationChain: "osmosis", AssetDenom: "uosmo", Status: keeper.BridgeTransferStatus_FAILED,
	}
	for _, transfer := range []types.BridgeTransfer{completed, timedOut, failed} {
		require.NoError(t, f.k.SetBridgeTransfer(f.ctx, transfer))
	}
	require.NoError(t, f.k.TransferMeta.Set(f.ctx, 2, types.TransferMeta{InitHeight: 1, TimeoutBlocks: 10}))
	require.NoError(t, f.k.SetBridgeState(f.ctx, types.BridgeState{
		NextTransferId:     4,
		CompletedTransfers: []*types.BridgeTransfer{&completed, &timedOut, &failed},
		ChainBalances:      map[string]uint64{"osmosis": 2000, "osmosis/uatom": 999},
	}))

	require.NoError(t, f.k.MigrateV1ToV2(f.ctx))
	got, err := f.k.GetBridgeTransfer(f.ctx, 2)
	require.NoError(t, err)
	require.Equal(t, keeper.BridgeTransferStatus_TIMEOUT, got.Status)
	_, err = f.k.TransferMeta.Get(f.ctx, 2)
	require.Error(t, err, "finalized legacy metadata must be removed")
	state, err := f.k.GetBridgeState(f.ctx)
	require.NoError(t, err)
	require.Equal(t, map[string]uint64{"osmosis/uatom": 500}, state.ChainBalances)
	require.Len(t, state.CompletedTransfers, 3)
	require.Equal(t, keeper.BridgeTransferStatus_TIMEOUT, state.CompletedTransfers[1].Status)
}

func TestMigrateV1ToV2RejectsPendingTransferWithoutCustodyMetadata(t *testing.T) {
	f := initFixture(t)
	amount := sdk.NewInt64Coin("uatom", 500)
	transfer := types.BridgeTransfer{
		Id: 1, Sender: testAddress("sender").String(), Recipient: testAddress("recipient").String(),
		Amount: &amount, SourceChain: "marketplace", DestinationChain: "osmosis",
		AssetDenom: "uatom", Status: keeper.BridgeTransferStatus_PENDING,
	}
	require.NoError(t, f.k.SetBridgeTransfer(f.ctx, transfer))
	require.NoError(t, f.k.SetBridgeState(f.ctx, types.BridgeState{
		NextTransferId: 2, PendingTransfers: []*types.BridgeTransfer{&transfer},
	}))

	require.ErrorContains(t, f.k.MigrateV1ToV2(f.ctx), "without custody metadata")
}

func TestCompletedBalanceSaturationDoesNotBlockFinalization(t *testing.T) {
	f := initFixture(t)
	id, packet, _ := f.startTransfer(t, 500)
	state, err := f.k.GetBridgeState(f.ctx)
	require.NoError(t, err)
	state.ChainBalances = map[string]uint64{"osmosis/uatom": ^uint64(0) - 100}
	require.NoError(t, f.k.SetBridgeState(f.ctx, state))

	ack := acknowledgementJSON(t, channeltypes.NewResultAcknowledgement([]byte{1}))
	require.NoError(t, f.k.HandleOutboundIBCAck(f.ctx, packet, ack))
	transfer, err := f.k.GetBridgeTransfer(f.ctx, id)
	require.NoError(t, err)
	require.Equal(t, keeper.BridgeTransferStatus_COMPLETED, transfer.Status)
	state, err = f.k.GetBridgeState(f.ctx)
	require.NoError(t, err)
	require.Equal(t, ^uint64(0), state.ChainBalances["osmosis/uatom"])

	foundSaturation := false
	for _, event := range f.ctx.EventManager().Events() {
		if event.Type == types.EventTypeBalanceSaturated {
			foundSaturation = true
		}
	}
	require.True(t, foundSaturation, "saturation must be explicit in committed events")
}

func TestMigrateV1ToV2SaturatesInformationalBalances(t *testing.T) {
	f := initFixture(t)
	sender := testAddress("legacy-sender")
	recipient := testAddress("legacy-recipient")
	firstAmount := sdk.NewCoin("uatom", math.NewIntFromUint64(^uint64(0)))
	secondAmount := sdk.NewInt64Coin("uatom", 1)
	first := types.BridgeTransfer{
		Id: 1, Sender: sender.String(), Recipient: recipient.String(), Amount: &firstAmount,
		SourceChain: "marketplace", DestinationChain: "osmosis", AssetDenom: "uatom", Status: keeper.BridgeTransferStatus_COMPLETED,
	}
	second := types.BridgeTransfer{
		Id: 2, Sender: sender.String(), Recipient: recipient.String(), Amount: &secondAmount,
		SourceChain: "marketplace", DestinationChain: "osmosis", AssetDenom: "uatom", Status: keeper.BridgeTransferStatus_COMPLETED,
	}
	require.NoError(t, f.k.SetBridgeTransfer(f.ctx, first))
	require.NoError(t, f.k.SetBridgeTransfer(f.ctx, second))
	require.NoError(t, f.k.SetBridgeState(f.ctx, types.BridgeState{
		NextTransferId: 3, CompletedTransfers: []*types.BridgeTransfer{&first, &second},
	}))

	require.NoError(t, f.k.MigrateV1ToV2(f.ctx))
	state, err := f.k.GetBridgeState(f.ctx)
	require.NoError(t, err)
	require.Equal(t, ^uint64(0), state.ChainBalances["osmosis/uatom"])
}
