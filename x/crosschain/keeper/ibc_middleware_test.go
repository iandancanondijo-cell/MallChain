package keeper_test

import (
	"errors"
	"testing"

	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	ibctransfertypes "github.com/cosmos/ibc-go/v10/modules/apps/transfer/types"
	clienttypes "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	channeltypes "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"
	porttypes "github.com/cosmos/ibc-go/v10/modules/core/05-port/types"
	ibcexported "github.com/cosmos/ibc-go/v10/modules/core/exported"
	"github.com/stretchr/testify/require"

	crosschainibc "marketplace/x/crosschain/ibc"
	"marketplace/x/crosschain/keeper"
	"marketplace/x/crosschain/types"
)

type recordingIBCModule struct {
	porttypes.IBCModule
	calls     []string
	onRecv    func(sdk.Context, channeltypes.Packet)
	onAck     func(sdk.Context, channeltypes.Packet, []byte)
	onTimeout func(sdk.Context, channeltypes.Packet)
	returnErr error
}

func (m *recordingIBCModule) OnRecvPacket(ctx sdk.Context, _ string, packet channeltypes.Packet, _ sdk.AccAddress) ibcexported.Acknowledgement {
	m.calls = append(m.calls, "ics20-recv")
	if m.onRecv != nil {
		m.onRecv(ctx, packet)
	}
	return channeltypes.NewResultAcknowledgement([]byte{1})
}

func (m *recordingIBCModule) OnAcknowledgementPacket(ctx sdk.Context, _ string, packet channeltypes.Packet, acknowledgement []byte, _ sdk.AccAddress) error {
	m.calls = append(m.calls, "ics20-ack")
	if m.onAck != nil {
		m.onAck(ctx, packet, acknowledgement)
	}
	return m.returnErr
}

func (m *recordingIBCModule) OnTimeoutPacket(ctx sdk.Context, _ string, packet channeltypes.Packet, _ sdk.AccAddress) error {
	m.calls = append(m.calls, "ics20-timeout")
	if m.onTimeout != nil {
		m.onTimeout(ctx, packet)
	}
	return m.returnErr
}

func TestMiddlewareAcknowledgementRunsICS20BeforeFinalization(t *testing.T) {
	f := initFixture(t)
	id, packet, sender := f.startTransfer(t, 500)
	app := &recordingIBCModule{
		onAck: func(ctx sdk.Context, gotPacket channeltypes.Packet, _ []byte) {
			require.Equal(t, packet, gotPacket)
			transfer, err := f.k.GetBridgeTransfer(ctx, id)
			require.NoError(t, err)
			require.Equal(t, keeper.BridgeTransferStatus_PENDING, transfer.Status, "ICS-20 must run before bridge finalization")
			_, err = f.k.TransferMeta.Get(ctx, id)
			require.NoError(t, err)
			require.Equal(t, uint64(500), f.bank.balances[sender.String()].AmountOf("uatom").Uint64())
		},
	}
	middleware := crosschainibc.NewIBCModule(f.k, app)
	ack := acknowledgementJSON(t, channeltypes.NewResultAcknowledgement([]byte{1}))

	require.NoError(t, middleware.OnAcknowledgementPacket(f.ctx, "ics20-1", packet, ack, sdk.AccAddress{}))
	require.Equal(t, []string{"ics20-ack"}, app.calls)
	transfer, err := f.k.GetBridgeTransfer(f.ctx, id)
	require.NoError(t, err)
	require.Equal(t, keeper.BridgeTransferStatus_COMPLETED, transfer.Status)
}

func TestMiddlewareErrorAcknowledgementRefundsOnlyAfterICS20(t *testing.T) {
	f := initFixture(t)
	id, packet, sender := f.startTransfer(t, 500)
	app := &recordingIBCModule{
		onAck: func(ctx sdk.Context, _ channeltypes.Packet, _ []byte) {
			transfer, err := f.k.GetBridgeTransfer(ctx, id)
			require.NoError(t, err)
			require.Equal(t, keeper.BridgeTransferStatus_PENDING, transfer.Status)
			require.Equal(t, uint64(500), f.bank.balances[sender.String()].AmountOf("uatom").Uint64(), "sender must not be refunded before ICS-20 handles the error")
			require.Equal(t, uint64(500), f.bank.balances[authtypes.NewModuleAddress(types.ModuleName).String()].AmountOf("uatom").Uint64())
		},
	}
	middleware := crosschainibc.NewIBCModule(f.k, app)
	ack := acknowledgementJSON(t, channeltypes.NewErrorAcknowledgement(errors.New("destination rejected")))

	require.NoError(t, middleware.OnAcknowledgementPacket(f.ctx, "ics20-1", packet, ack, sdk.AccAddress{}))
	transfer, err := f.k.GetBridgeTransfer(f.ctx, id)
	require.NoError(t, err)
	require.Equal(t, keeper.BridgeTransferStatus_FAILED, transfer.Status)
	require.Equal(t, uint64(1000), f.bank.balances[sender.String()].AmountOf("uatom").Uint64())
}

func TestMiddlewareTimeoutRunsICS20BeforeRefund(t *testing.T) {
	f := initFixture(t)
	id, packet, sender := f.startTransfer(t, 500)
	app := &recordingIBCModule{
		onTimeout: func(ctx sdk.Context, _ channeltypes.Packet) {
			transfer, err := f.k.GetBridgeTransfer(ctx, id)
			require.NoError(t, err)
			require.Equal(t, keeper.BridgeTransferStatus_PENDING, transfer.Status)
			require.Equal(t, uint64(500), f.bank.balances[sender.String()].AmountOf("uatom").Uint64())
		},
	}
	middleware := crosschainibc.NewIBCModule(f.k, app)

	require.NoError(t, middleware.OnTimeoutPacket(f.ctx, "ics20-1", packet, sdk.AccAddress{}))
	require.Equal(t, []string{"ics20-timeout"}, app.calls)
	transfer, err := f.k.GetBridgeTransfer(f.ctx, id)
	require.NoError(t, err)
	require.Equal(t, keeper.BridgeTransferStatus_TIMEOUT, transfer.Status)
	require.Equal(t, uint64(1000), f.bank.balances[sender.String()].AmountOf("uatom").Uint64())
}

func TestMiddlewareAuthenticationFailureDoesNotCallICS20(t *testing.T) {
	f := initFixture(t)
	id, packet, sender := f.startTransfer(t, 500)
	mutatePacketData(t, &packet, func(data *ibctransfertypes.FungibleTokenPacketData) {
		data.Amount = "999999"
	})
	app := &recordingIBCModule{}
	middleware := crosschainibc.NewIBCModule(f.k, app)
	ack := acknowledgementJSON(t, channeltypes.NewResultAcknowledgement([]byte{1}))

	err := middleware.OnAcknowledgementPacket(f.ctx, "ics20-1", packet, ack, sdk.AccAddress{})
	require.ErrorIs(t, err, types.ErrPacketIdentityMismatch)
	require.Empty(t, app.calls)
	transfer, getErr := f.k.GetBridgeTransfer(f.ctx, id)
	require.NoError(t, getErr)
	require.Equal(t, keeper.BridgeTransferStatus_PENDING, transfer.Status)
	require.Equal(t, uint64(500), f.bank.balances[sender.String()].AmountOf("uatom").Uint64())
}

func TestMiddlewareICS20FailureDoesNotFinalizeBridge(t *testing.T) {
	tests := []struct {
		name string
		run  func(*fixture, crosschainibc.IBCModule, channeltypes.Packet) error
	}{
		{
			name: "acknowledgement",
			run: func(f *fixture, middleware crosschainibc.IBCModule, packet channeltypes.Packet) error {
				ack := acknowledgementJSON(t, channeltypes.NewResultAcknowledgement([]byte{1}))
				return middleware.OnAcknowledgementPacket(f.ctx, "ics20-1", packet, ack, sdk.AccAddress{})
			},
		},
		{
			name: "timeout",
			run: func(f *fixture, middleware crosschainibc.IBCModule, packet channeltypes.Packet) error {
				return middleware.OnTimeoutPacket(f.ctx, "ics20-1", packet, sdk.AccAddress{})
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			f := initFixture(t)
			id, packet, sender := f.startTransfer(t, 500)
			app := &recordingIBCModule{returnErr: errors.New("ICS-20 custody update failed")}
			middleware := crosschainibc.NewIBCModule(f.k, app)

			require.ErrorContains(t, tc.run(f, middleware, packet), "ICS-20 custody update failed")
			require.Len(t, app.calls, 1)
			transfer, err := f.k.GetBridgeTransfer(f.ctx, id)
			require.NoError(t, err)
			require.Equal(t, keeper.BridgeTransferStatus_PENDING, transfer.Status)
			_, err = f.k.TransferMeta.Get(f.ctx, id)
			require.NoError(t, err)
			require.Equal(t, uint64(500), f.bank.balances[sender.String()].AmountOf("uatom").Uint64())
		})
	}
}

func TestMiddlewarePassesOrdinaryICS20PacketsThrough(t *testing.T) {
	f := initFixture(t)
	data := ibctransfertypes.FungibleTokenPacketData{
		Denom: "uatom", Amount: "500", Sender: testAddress("sender").String(),
		Receiver: testAddress("recipient").String(), Memo: "ordinary",
	}
	packet := channeltypes.NewPacket(data.GetBytes(), 99, "transfer", "channel-0", "transfer", "channel-1", clienttypes.ZeroHeight(), 123)
	app := &recordingIBCModule{}
	middleware := crosschainibc.NewIBCModule(f.k, app)
	ack := acknowledgementJSON(t, channeltypes.NewResultAcknowledgement([]byte{1}))

	require.NoError(t, middleware.OnAcknowledgementPacket(f.ctx, "ics20-1", packet, ack, sdk.AccAddress{}))
	require.NoError(t, middleware.OnTimeoutPacket(f.ctx, "ics20-1", packet, sdk.AccAddress{}))
	require.Equal(t, []string{"ics20-ack", "ics20-timeout"}, app.calls)
}

func TestMiddlewareRejectsMalformedReservedInboundMemo(t *testing.T) {
	f := initFixture(t)
	data := ibctransfertypes.FungibleTokenPacketData{
		Denom: "uatom", Amount: "500", Sender: testAddress("sender").String(),
		Receiver: testAddress("recipient").String(), Memo: "crosschain:1junk",
	}
	packet := channeltypes.NewPacket(data.GetBytes(), 99, "transfer", "channel-0", "transfer", "channel-1", clienttypes.ZeroHeight(), 123)
	app := &recordingIBCModule{}
	middleware := crosschainibc.NewIBCModule(f.k, app)

	rawAck := middleware.OnRecvPacket(f.ctx, "ics20-1", packet, sdk.AccAddress{})
	var ack channeltypes.Acknowledgement
	require.NoError(t, channeltypes.SubModuleCdc.UnmarshalJSON(rawAck.Acknowledgement(), &ack))
	require.False(t, ack.Success())
	require.Empty(t, app.calls, "malformed reserved memos must fail before ICS-20 token movement")
}

func TestInboundBridgeMemoDoesNotEmitSpoofableReceiptEvent(t *testing.T) {
	f := initFixture(t)
	data := ibctransfertypes.FungibleTokenPacketData{
		Denom: "uatom", Amount: "500", Sender: testAddress("attacker").String(),
		Receiver: testAddress("recipient").String(), Memo: "crosschain:1",
	}
	packet := channeltypes.NewPacket(data.GetBytes(), 99, "transfer", "channel-0", "transfer", "channel-1", clienttypes.ZeroHeight(), 123)
	app := &recordingIBCModule{}
	middleware := crosschainibc.NewIBCModule(f.k, app)

	rawAck := middleware.OnRecvPacket(f.ctx, "ics20-1", packet, sdk.AccAddress{})
	var ack channeltypes.Acknowledgement
	require.NoError(t, channeltypes.SubModuleCdc.UnmarshalJSON(rawAck.Acknowledgement(), &ack))
	require.True(t, ack.Success())
	require.Equal(t, []string{"ics20-recv"}, app.calls)
	for _, event := range f.ctx.EventManager().Events() {
		require.NotEqual(t, types.EventTypeIBCRecv, event.Type, "a remote-selected memo must not authenticate a bridge receipt")
	}
}
