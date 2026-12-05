package keeper_test

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"cosmossdk.io/log"
	"cosmossdk.io/math"
	storetypes "cosmossdk.io/store/types"
	"github.com/cosmos/cosmos-sdk/codec"
	cdctypes "github.com/cosmos/cosmos-sdk/codec/types"
	"github.com/cosmos/cosmos-sdk/runtime"
	"github.com/cosmos/cosmos-sdk/testutil"
	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	"github.com/cosmos/gogoproto/proto"
	ibctransfertypes "github.com/cosmos/ibc-go/v10/modules/apps/transfer/types"
	clienttypes "github.com/cosmos/ibc-go/v10/modules/core/02-client/types"
	connectiontypes "github.com/cosmos/ibc-go/v10/modules/core/03-connection/types"
	channeltypes "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"
	ibcexported "github.com/cosmos/ibc-go/v10/modules/core/exported"
	tendermint "github.com/cosmos/ibc-go/v10/modules/light-clients/07-tendermint"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"marketplace/x/crosschain/keeper"
	"marketplace/x/crosschain/types"
)

type fixture struct {
	ctx      sdk.Context
	k        keeper.Keeper
	codec    *injectableCodec
	bank     *mockBankKeeper
	ibc      *mockIBCTransferKeeper
	channels *mockIBCChannelKeeper
	clients  *mockIBCClientKeeper
	route    types.ChainRoute
}

// injectableCodec preserves the full codec.Codec interface required by
// collections while allowing tests to fail a specific state write after an
// earlier migration write has already been staged.
type injectableCodec struct {
	codec.Codec
	failOnBridgeState bool
}

func (c *injectableCodec) Marshal(msg proto.Message) ([]byte, error) {
	if c.failOnBridgeState {
		if _, ok := msg.(*types.BridgeState); ok {
			return nil, errors.New("injected BridgeState marshal failure")
		}
	}
	return c.Codec.Marshal(msg)
}

type mockBankKeeper struct {
	balances map[string]sdk.Coins
}

func (m mockBankKeeper) SpendableCoins(_ context.Context, addr sdk.AccAddress) sdk.Coins {
	if coins, ok := m.balances[addr.String()]; ok {
		return coins
	}
	return sdk.NewCoins()
}

func (m mockBankKeeper) SendCoinsFromAccountToModule(_ context.Context, senderAddr sdk.AccAddress, recipientModule string, amt sdk.Coins) error {
	key := senderAddr.String()
	if m.balances[key] == nil {
		m.balances[key] = sdk.NewCoins()
	}
	if !m.balances[key].IsAllGTE(amt) {
		return fmt.Errorf("insufficient funds")
	}
	m.balances[key] = m.balances[key].Sub(amt...)
	modKey := authtypes.NewModuleAddress(recipientModule).String()
	if m.balances[modKey] == nil {
		m.balances[modKey] = sdk.NewCoins()
	}
	m.balances[modKey] = m.balances[modKey].Add(amt...)
	return nil
}

func (m mockBankKeeper) SendCoinsFromModuleToAccount(_ context.Context, module string, recipient sdk.AccAddress, amt sdk.Coins) error {
	modKey := authtypes.NewModuleAddress(module).String()
	if m.balances[modKey] == nil {
		m.balances[modKey] = sdk.NewCoins()
	}
	if !m.balances[modKey].IsAllGTE(amt) {
		return fmt.Errorf("insufficient module funds")
	}
	m.balances[modKey] = m.balances[modKey].Sub(amt...)
	recKey := recipient.String()
	if m.balances[recKey] == nil {
		m.balances[recKey] = sdk.NewCoins()
	}
	m.balances[recKey] = m.balances[recKey].Add(amt...)
	return nil
}

type mockIBCTransferKeeper struct {
	sequence uint64
	err      error
	messages []*ibctransfertypes.MsgTransfer
}

func (m *mockIBCTransferKeeper) TokenFromCoin(_ sdk.Context, coin sdk.Coin) (ibctransfertypes.Token, error) {
	return ibctransfertypes.Token{
		Denom:  ibctransfertypes.NewDenom(coin.Denom),
		Amount: coin.Amount.String(),
	}, nil
}

func (m *mockIBCTransferKeeper) Transfer(_ context.Context, msg *ibctransfertypes.MsgTransfer) (*ibctransfertypes.MsgTransferResponse, error) {
	m.messages = append(m.messages, msg)
	if m.err != nil {
		return nil, m.err
	}
	m.sequence++
	return &ibctransfertypes.MsgTransferResponse{Sequence: m.sequence}, nil
}

type mockIBCChannelKeeper struct {
	channels     map[string]channeltypes.Channel
	connections  map[string]connectiontypes.ConnectionEnd
	clientStates map[string]ibcexported.ClientState
	commitments  map[string][]byte
}

func (m *mockIBCChannelKeeper) GetChannel(_ sdk.Context, portID, channelID string) (channeltypes.Channel, bool) {
	channel, found := m.channels[portID+"/"+channelID]
	return channel, found
}

func (m *mockIBCChannelKeeper) GetConnection(_ sdk.Context, connectionID string) (connectiontypes.ConnectionEnd, error) {
	connection, found := m.connections[connectionID]
	if !found {
		return connectiontypes.ConnectionEnd{}, fmt.Errorf("connection not found")
	}
	return connection, nil
}

func (m *mockIBCChannelKeeper) GetChannelClientState(_ sdk.Context, portID, channelID string) (string, ibcexported.ClientState, error) {
	channel, found := m.channels[portID+"/"+channelID]
	if !found || len(channel.ConnectionHops) != 1 {
		return "", nil, fmt.Errorf("channel client state unavailable")
	}
	connection, found := m.connections[channel.ConnectionHops[0]]
	if !found {
		return "", nil, fmt.Errorf("connection not found")
	}
	state, found := m.clientStates[connection.ClientId]
	if !found {
		return "", nil, fmt.Errorf("client state not found")
	}
	return connection.ClientId, state, nil
}

func (m *mockIBCChannelKeeper) GetPacketCommitment(_ sdk.Context, portID, channelID string, sequence uint64) []byte {
	return m.commitments[fmt.Sprintf("%s/%s/%d", portID, channelID, sequence)]
}

type mockIBCClientKeeper struct {
	statuses map[string]ibcexported.Status
}

func (m *mockIBCClientKeeper) GetClientStatus(_ sdk.Context, clientID string) ibcexported.Status {
	if status, found := m.statuses[clientID]; found {
		return status
	}
	return ibcexported.Unknown
}

func testAddress(seed string) sdk.AccAddress {
	return sdk.AccAddress([]byte(fmt.Sprintf("%-20s", seed)[:20]))
}

func newFixture(t *testing.T, withBridgeState bool) *fixture {
	t.Helper()
	protoCdc := cdctypes.NewInterfaceRegistry()
	cdc := &injectableCodec{Codec: codec.NewProtoCodec(protoCdc)}
	storeKey := storetypes.NewKVStoreKey(types.StoreKey)
	storeService := runtime.NewKVStoreService(storeKey)
	ctx := testutil.DefaultContextWithDB(t, storeKey, storetypes.NewTransientStoreKey("transient_test")).Ctx
	ctx = ctx.WithBlockHeight(10).WithBlockTime(time.Unix(1_700_000_000, 0))

	bank := &mockBankKeeper{balances: make(map[string]sdk.Coins)}
	ibc := &mockIBCTransferKeeper{}
	route := types.ChainRoute{
		ChainID:               "osmosis-1",
		ChannelID:             "channel-0",
		PortID:                types.DefaultPortID,
		ConnectionID:          "connection-0",
		ClientID:              "07-tendermint-0",
		CounterpartyPortID:    types.DefaultPortID,
		CounterpartyChannelID: "channel-1",
	}
	channels := &mockIBCChannelKeeper{
		channels: map[string]channeltypes.Channel{
			"transfer/channel-0": {
				State:          channeltypes.OPEN,
				Ordering:       channeltypes.UNORDERED,
				ConnectionHops: []string{route.ConnectionID},
				Counterparty:   channeltypes.Counterparty{PortId: route.CounterpartyPortID, ChannelId: route.CounterpartyChannelID},
				Version:        ibctransfertypes.V1,
			},
		},
		connections: map[string]connectiontypes.ConnectionEnd{
			route.ConnectionID: {ClientId: route.ClientID, State: connectiontypes.OPEN},
		},
		clientStates: map[string]ibcexported.ClientState{
			route.ClientID: &tendermint.ClientState{ChainId: route.ChainID},
		},
		commitments: make(map[string][]byte),
	}
	clients := &mockIBCClientKeeper{statuses: map[string]ibcexported.Status{
		route.ClientID: ibcexported.Active,
	}}

	k, err := keeper.NewKeeper(
		cdc,
		storeService,
		log.NewNopLogger(),
		bank,
		ibc,
		channels,
		clients,
	)
	require.NoError(t, err)
	require.NoError(t, k.Params.Set(ctx, types.Params{
		AdminAddress:          authtypes.NewModuleAddress(types.ModuleName).String(),
		SupportedChains:       []string{"osmosis"},
		MinTransferAmount:     1,
		MaxTransferAmount:     1_000_000,
		TransferTimeoutBlocks: 1000,
	}))
	if withBridgeState {
		require.NoError(t, k.BridgeState.Set(ctx, types.BridgeState{NextTransferId: 1}))
	}

	return &fixture{ctx: ctx, k: k, codec: cdc, bank: bank, ibc: ibc, channels: channels, clients: clients, route: route}
}

func initFixture(t *testing.T) *fixture {
	t.Helper()
	return newFixture(t, true)
}

func initFixtureWithoutBridgeState(t *testing.T) *fixture {
	t.Helper()
	return newFixture(t, false)
}

func (f *fixture) seedRoute(t *testing.T) {
	t.Helper()
	require.NoError(t, f.k.SetChainRoute(f.ctx, "osmosis", f.route))
}

func (f *fixture) startTransfer(t *testing.T, amount int64) (uint64, channeltypes.Packet, sdk.AccAddress) {
	t.Helper()
	f.seedRoute(t)
	sender := testAddress("bridge-sender")
	recipient := testAddress("bridge-recipient")
	funding := amount
	if funding < 1000 {
		funding = 1000
	}
	f.bank.balances[sender.String()] = sdk.NewCoins(sdk.NewCoin("uatom", math.NewInt(funding)))

	id, err := f.k.InitiateBridgeTransfer(f.ctx, &types.MsgInitiateBridgeTransfer{
		Sender:           sender.String(),
		Recipient:        recipient.String(),
		Amount:           sdk.NewCoin("uatom", math.NewInt(amount)),
		DestinationChain: "osmosis",
	})
	require.NoError(t, err)
	require.Len(t, f.ibc.messages, 1)
	msg := f.ibc.messages[0]
	data := ibctransfertypes.FungibleTokenPacketData{
		Denom:    msg.Token.Denom,
		Amount:   msg.Token.Amount.String(),
		Sender:   msg.Sender,
		Receiver: msg.Receiver,
		Memo:     msg.Memo,
	}
	packet := channeltypes.NewPacket(
		data.GetBytes(), 1, msg.SourcePort, msg.SourceChannel,
		f.route.CounterpartyPortID, f.route.CounterpartyChannelID, clienttypes.NewHeight(0, 0), msg.TimeoutTimestamp,
	)
	f.channels.commitments[fmt.Sprintf("%s/%s/%d", packet.SourcePort, packet.SourceChannel, packet.Sequence)] = channeltypes.CommitPacket(packet)
	return id, packet, sender
}

func acknowledgementJSON(t *testing.T, ack channeltypes.Acknowledgement) []byte {
	t.Helper()
	return channeltypes.SubModuleCdc.MustMarshalJSON(&ack)
}

func TestGetBridgeState_NotYetInitializedIsEmptyNotError(t *testing.T) {
	f := initFixtureWithoutBridgeState(t)

	state, err := f.k.GetBridgeState(f.ctx)
	require.NoError(t, err)
	require.Equal(t, types.BridgeState{}, state)

	pruned, err := f.k.PruneOldTransfers(f.ctx, 10000)
	require.NoError(t, err)
	require.Zero(t, pruned)
}

func TestInitiateBridgeTransfer_SuccessBindsExactICS20Packet(t *testing.T) {
	f := initFixture(t)
	id, packet, sender := f.startTransfer(t, 500)

	transfer, err := f.k.GetBridgeTransfer(f.ctx, id)
	require.NoError(t, err)
	require.Equal(t, keeper.BridgeTransferStatus_PENDING, transfer.Status)
	require.Equal(t, uint64(500), f.bank.balances[sender.String()].AmountOf("uatom").Uint64())

	meta, err := f.k.TransferMeta.Get(f.ctx, id)
	require.NoError(t, err)
	require.Equal(t, types.TransferCustodyIBC, meta.Custody)
	require.Equal(t, packet.Sequence, meta.IBCSequence)
	require.Equal(t, packet.SourcePort, meta.PortID)
	require.Equal(t, packet.SourceChannel, meta.ChannelID)
	require.Equal(t, packet.DestinationPort, meta.DestinationPortID)
	require.Equal(t, packet.DestinationChannel, meta.DestinationChannelID)
	require.Equal(t, packet.TimeoutTimestamp, meta.TimeoutTimestamp)
	require.Equal(t, types.FormatBridgeMemo(id), meta.Memo)

	bridgeID, err := f.k.AuthenticateOutboundIBCAck(f.ctx, packet, acknowledgementJSON(t, channeltypes.NewResultAcknowledgement([]byte{1})))
	require.NoError(t, err)
	require.Equal(t, id, bridgeID)
}

func TestInitiateBridgeTransfer_FailsBeforeEscrow(t *testing.T) {
	tests := []struct {
		name      string
		setup     func(*testing.T, *fixture, *types.MsgInitiateBridgeTransfer)
		wantError error
	}{
		{
			name:      "unsupported destination",
			wantError: types.ErrInvalidChain,
		},
		{
			name:      "supported destination without route",
			wantError: types.ErrInvalidRoute,
		},
		{
			name: "next transfer id already exists",
			setup: func(t *testing.T, f *fixture, _ *types.MsgInitiateBridgeTransfer) {
				t.Helper()
				amount := sdk.NewCoin("uatom", math.NewInt(500))
				require.NoError(t, f.k.SetBridgeTransfer(f.ctx, types.BridgeTransfer{
					Id: 1, Sender: testAddress("existing").String(), Recipient: testAddress("recipient").String(),
					Amount: &amount, AssetDenom: "uatom", Status: keeper.BridgeTransferStatus_PENDING,
				}))
			},
			wantError: types.ErrInvalidTransfer,
		},
		{
			name: "transfer id space exhausted",
			setup: func(t *testing.T, f *fixture, _ *types.MsgInitiateBridgeTransfer) {
				t.Helper()
				state, err := f.k.GetBridgeState(f.ctx)
				require.NoError(t, err)
				state.NextTransferId = ^uint64(0)
				require.NoError(t, f.k.SetBridgeState(f.ctx, state))
			},
			wantError: types.ErrInvalidTransfer,
		},
		{
			name: "route points to closed channel",
			setup: func(t *testing.T, f *fixture, _ *types.MsgInitiateBridgeTransfer) {
				t.Helper()
				channel := f.channels.channels["transfer/channel-0"]
				channel.State = channeltypes.CLOSED
				f.channels.channels["transfer/channel-0"] = channel
			},
			wantError: types.ErrInvalidRoute,
		},
		{
			name: "zero amount",
			setup: func(t *testing.T, f *fixture, msg *types.MsgInitiateBridgeTransfer) {
				t.Helper()
				f.seedRoute(t)
				msg.Amount = sdk.NewCoin("uatom", math.ZeroInt())
			},
			wantError: types.ErrInvalidAmount,
		},
		{
			name: "empty recipient",
			setup: func(t *testing.T, f *fixture, msg *types.MsgInitiateBridgeTransfer) {
				t.Helper()
				f.seedRoute(t)
				msg.Recipient = ""
			},
			wantError: types.ErrInvalidTransfer,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			f := initFixture(t)
			sender := testAddress("bridge-sender")
			f.bank.balances[sender.String()] = sdk.NewCoins(sdk.NewCoin("uatom", math.NewInt(1000)))
			msg := &types.MsgInitiateBridgeTransfer{
				Sender:           sender.String(),
				Recipient:        testAddress("bridge-recipient").String(),
				Amount:           sdk.NewCoin("uatom", math.NewInt(500)),
				DestinationChain: "osmosis",
			}
			if tc.name == "unsupported destination" {
				msg.DestinationChain = "unknown"
			}
			if tc.setup != nil {
				tc.setup(t, f, msg)
			}

			id, err := f.k.InitiateBridgeTransfer(f.ctx, msg)
			require.ErrorIs(t, err, tc.wantError)
			require.Zero(t, id)
			require.Empty(t, f.ibc.messages)
			require.Equal(t, uint64(1000), f.bank.balances[sender.String()].AmountOf("uatom").Uint64())
			require.Empty(t, f.bank.balances[authtypes.NewModuleAddress(types.ModuleName).String()])
			_, err = f.k.TransferMeta.Get(f.ctx, 1)
			require.Error(t, err)
		})
	}
}

func TestInitiateBridgeTransfer_IBCFailureRollsBackEscrow(t *testing.T) {
	f := initFixture(t)
	f.seedRoute(t)
	sender := testAddress("bridge-sender")
	f.bank.balances[sender.String()] = sdk.NewCoins(sdk.NewCoin("uatom", math.NewInt(1000)))
	f.ibc.err = errors.New("ICS-20 rejected transfer")

	cacheCtx, _ := f.ctx.CacheContext()
	id, err := f.k.InitiateBridgeTransfer(cacheCtx, &types.MsgInitiateBridgeTransfer{
		Sender:           sender.String(),
		Recipient:        testAddress("bridge-recipient").String(),
		Amount:           sdk.NewCoin("uatom", math.NewInt(500)),
		DestinationChain: "osmosis",
	})
	require.ErrorContains(t, err, "ICS-20 rejected transfer")
	require.Zero(t, id)
	require.Equal(t, uint64(500), f.bank.balances[sender.String()].AmountOf("uatom").Uint64(), "mock bank mutates immediately")

	// Not writing the cache simulates SDK transaction rollback. The mock bank
	// also proves the keeper did not issue a manual compensating payout from
	// the pooled module account before returning the ICS-20 error.
	require.Equal(t, uint64(500), f.bank.balances[authtypes.NewModuleAddress(types.ModuleName).String()].AmountOf("uatom").Uint64())
}

func TestInitiateBridgeTransfer_ZeroMaximumIsUnbounded(t *testing.T) {
	f := initFixture(t)
	params, err := f.k.GetParams(f.ctx)
	require.NoError(t, err)
	params.MaxTransferAmount = 0
	require.NoError(t, f.k.SetParams(f.ctx, params))

	id, _, _ := f.startTransfer(t, 2_000_000)
	require.Equal(t, uint64(1), id)
}

func TestCompleteBridgeTransfer_AlwaysDisabled(t *testing.T) {
	f := initFixture(t)
	sender := testAddress("bridge-sender")
	amount := sdk.NewCoin("uatom", math.NewInt(500))
	require.NoError(t, f.k.SetBridgeTransfer(f.ctx, types.BridgeTransfer{
		Id: 1, Sender: sender.String(), Recipient: testAddress("bridge-recipient").String(),
		Amount: &amount, AssetDenom: "uatom", Status: keeper.BridgeTransferStatus_PENDING,
	}))
	moduleAddr := authtypes.NewModuleAddress(types.ModuleName).String()
	f.bank.balances[moduleAddr] = sdk.NewCoins(amount)

	err := f.k.CompleteBridgeTransfer(f.ctx, &types.MsgCompleteBridgeTransfer{
		TransferId: 1, Validator: sender.String(), Proof: `{"client_id":"07-tendermint-0","revision_height":100,"proof":"Zm9v"}`,
	})
	require.ErrorIs(t, err, types.ErrManualCompletionDisabled)
	require.Equal(t, uint64(500), f.bank.balances[moduleAddr].AmountOf("uatom").Uint64())
	require.Zero(t, f.bank.balances[sender.String()].AmountOf("uatom").Uint64())
	transfer, err := f.k.GetBridgeTransfer(f.ctx, 1)
	require.NoError(t, err)
	require.Equal(t, keeper.BridgeTransferStatus_PENDING, transfer.Status)
}

func TestGetSetBridgeTransfer(t *testing.T) {
	f := initFixture(t)
	_, err := f.k.GetBridgeTransfer(f.ctx, 999)
	require.Error(t, err)

	amount := sdk.NewCoin("uatom", math.NewInt(500))
	transfer := types.BridgeTransfer{Id: 1, Sender: "s", Recipient: "r", Amount: &amount, Status: keeper.BridgeTransferStatus_PENDING}
	require.NoError(t, f.k.SetBridgeTransfer(f.ctx, transfer))
	got, err := f.k.GetBridgeTransfer(f.ctx, 1)
	require.NoError(t, err)
	require.Equal(t, transfer, got)
}

func TestGetSetBridgeState(t *testing.T) {
	f := initFixture(t)
	state, err := f.k.GetBridgeState(f.ctx)
	require.NoError(t, err)
	require.Equal(t, uint64(1), state.NextTransferId)

	newState := types.BridgeState{NextTransferId: 5, PendingTransfers: []*types.BridgeTransfer{{Id: 1, Sender: "s", Recipient: "r", Status: keeper.BridgeTransferStatus_PENDING}}}
	require.NoError(t, f.k.SetBridgeState(f.ctx, newState))
	got, err := f.k.GetBridgeState(f.ctx)
	require.NoError(t, err)
	require.Equal(t, uint64(5), got.NextTransferId)
	require.Len(t, got.PendingTransfers, 1)
}

func TestPruneOldTransfers(t *testing.T) {
	f := initFixture(t)
	state := types.BridgeState{
		NextTransferId: 10,
		CompletedTransfers: []*types.BridgeTransfer{
			{Id: 1, Sender: "s1", Recipient: "r1", Status: keeper.BridgeTransferStatus_COMPLETED},
			{Id: 2, Sender: "s2", Recipient: "r2", Status: keeper.BridgeTransferStatus_COMPLETED},
			{Id: 3, Sender: "s3", Recipient: "r3", Status: keeper.BridgeTransferStatus_COMPLETED},
		},
	}
	require.NoError(t, f.k.SetBridgeState(f.ctx, state))

	pruned, err := f.k.PruneOldTransfers(f.ctx, 2)
	require.NoError(t, err)
	require.Equal(t, uint64(1), pruned)

	got, err := f.k.GetBridgeState(f.ctx)
	require.NoError(t, err)
	require.Len(t, got.CompletedTransfers, 2)
	require.Equal(t, uint64(2), got.CompletedTransfers[0].Id)
}

func TestChainRouteCRUD(t *testing.T) {
	f := initFixture(t)
	f.seedRoute(t)
	got, err := f.k.GetChainRoute(f.ctx, "osmosis")
	require.NoError(t, err)
	require.Equal(t, f.route, got)
	_, err = f.k.GetChainRoute(f.ctx, "juno")
	require.Error(t, err)
}

func TestChainRouteValidation(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*testing.T, *fixture, *types.ChainRoute)
	}{
		{name: "missing chain id", mutate: func(_ *testing.T, _ *fixture, r *types.ChainRoute) { r.ChainID = "" }},
		{name: "wrong local port", mutate: func(_ *testing.T, _ *fixture, r *types.ChainRoute) { r.PortID = "custom" }},
		{name: "wrong remote port", mutate: func(_ *testing.T, _ *fixture, r *types.ChainRoute) { r.CounterpartyPortID = "custom" }},
		{name: "missing channel", mutate: func(_ *testing.T, _ *fixture, r *types.ChainRoute) { r.ChannelID = "channel-99" }},
		{name: "wrong counterparty channel", mutate: func(_ *testing.T, _ *fixture, r *types.ChainRoute) { r.CounterpartyChannelID = "channel-99" }},
		{name: "missing connection", mutate: func(_ *testing.T, _ *fixture, r *types.ChainRoute) { r.ConnectionID = "connection-99" }},
		{name: "wrong connection client", mutate: func(t *testing.T, f *fixture, _ *types.ChainRoute) {
			t.Helper()
			connection := f.channels.connections[f.route.ConnectionID]
			connection.ClientId = "07-tendermint-99"
			f.channels.connections[f.route.ConnectionID] = connection
		}},
		{name: "missing client state", mutate: func(t *testing.T, f *fixture, _ *types.ChainRoute) {
			t.Helper()
			delete(f.channels.clientStates, f.route.ClientID)
		}},
		{name: "client chain mismatch", mutate: func(t *testing.T, f *fixture, _ *types.ChainRoute) {
			t.Helper()
			f.channels.clientStates[f.route.ClientID] = &tendermint.ClientState{ChainId: "other-1"}
		}},
		{name: "frozen client", mutate: func(t *testing.T, f *fixture, _ *types.ChainRoute) {
			t.Helper()
			f.clients.statuses[f.route.ClientID] = ibcexported.Frozen
		}},
		{name: "closed channel", mutate: func(t *testing.T, f *fixture, _ *types.ChainRoute) {
			t.Helper()
			channel := f.channels.channels["transfer/channel-0"]
			channel.State = channeltypes.CLOSED
			f.channels.channels["transfer/channel-0"] = channel
		}},
		{name: "ordered channel", mutate: func(t *testing.T, f *fixture, _ *types.ChainRoute) {
			t.Helper()
			channel := f.channels.channels["transfer/channel-0"]
			channel.Ordering = channeltypes.ORDERED
			f.channels.channels["transfer/channel-0"] = channel
		}},
		{name: "wrong channel version", mutate: func(t *testing.T, f *fixture, _ *types.ChainRoute) {
			t.Helper()
			channel := f.channels.channels["transfer/channel-0"]
			channel.Version = "ics20-2"
			f.channels.channels["transfer/channel-0"] = channel
		}},
		{name: "wrong connection hop", mutate: func(t *testing.T, f *fixture, _ *types.ChainRoute) {
			t.Helper()
			channel := f.channels.channels["transfer/channel-0"]
			channel.ConnectionHops = []string{"connection-99"}
			f.channels.channels["transfer/channel-0"] = channel
		}},
		{name: "multiple connection hops", mutate: func(t *testing.T, f *fixture, _ *types.ChainRoute) {
			t.Helper()
			channel := f.channels.channels["transfer/channel-0"]
			channel.ConnectionHops = []string{f.route.ConnectionID, "connection-99"}
			f.channels.channels["transfer/channel-0"] = channel
		}},
		{name: "connection not open", mutate: func(t *testing.T, f *fixture, _ *types.ChainRoute) {
			t.Helper()
			connection := f.channels.connections[f.route.ConnectionID]
			connection.State = connectiontypes.INIT
			f.channels.connections[f.route.ConnectionID] = connection
		}},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			f := initFixture(t)
			route := f.route
			tc.mutate(t, f, &route)
			err := f.k.SetChainRoute(f.ctx, "osmosis", route)
			require.ErrorIs(t, err, types.ErrInvalidRoute)
			_, err = f.k.GetChainRoute(f.ctx, "osmosis")
			require.Error(t, err)
		})
	}
}

func TestGenesisRoundTripPreservesRoutesAndPacketMetadata(t *testing.T) {
	f := initFixture(t)
	gen := types.DefaultGenesisState()
	gen.Params = types.Params{
		AdminAddress:          authtypes.NewModuleAddress(types.ModuleName).String(),
		SupportedChains:       []string{"osmosis"},
		MinTransferAmount:     100,
		MaxTransferAmount:     1000,
		TransferTimeoutBlocks: 100,
	}
	gen.BridgeState.NextTransferId = 42
	amount := sdk.NewCoin("uatom", math.NewInt(500))
	transfer := types.BridgeTransfer{
		Id: 1, Sender: testAddress("sender").String(), Recipient: testAddress("recipient").String(),
		Amount: &amount, SourceChain: "marketplace", DestinationChain: "osmosis",
		AssetDenom: "uatom", Status: keeper.BridgeTransferStatus_PENDING, Timestamp: 123,
	}
	gen.BridgeState.PendingTransfers = []*types.BridgeTransfer{&transfer}
	gen.BridgeState.ChainBalances = map[string]uint64{"osmosis/uatom": 500}
	gen.BridgeTransfers = []types.BridgeTransferEntry{{Id: transfer.Id, Transfer: transfer}}
	gen.ChainRoutes = []types.ChainRouteEntry{{
		Key: "osmosis", ChainId: f.route.ChainID, ChannelId: f.route.ChannelID, PortId: f.route.PortID,
		ConnectionId: f.route.ConnectionID, ClientId: f.route.ClientID,
		CounterpartyPortId: f.route.CounterpartyPortID, CounterpartyChannelId: f.route.CounterpartyChannelID,
	}}
	gen.TransferMeta = []types.TransferMetaEntry{{
		Id: transfer.Id, InitHeight: 10, IbcSequence: 7, TimeoutBlocks: 100, TimeoutTimestamp: 123456,
		PortId: f.route.PortID, ChannelId: f.route.ChannelID, Custody: types.TransferCustodyIBC,
		ConnectionId: f.route.ConnectionID, ClientId: f.route.ClientID,
		DestinationPortId: f.route.CounterpartyPortID, DestinationChannelId: f.route.CounterpartyChannelID,
		Sender: authtypes.NewModuleAddress(types.ModuleName).String(), Receiver: transfer.Recipient,
		Amount: "500", Denom: "uatom", Memo: types.FormatBridgeMemo(transfer.Id),
		TimeoutHeightRevisionNumber: 0, TimeoutHeightRevisionHeight: 0,
	}}
	require.NoError(t, gen.Validate())

	require.NoError(t, f.k.InitGenesis(f.ctx, *gen))
	exported, err := f.k.ExportGenesis(f.ctx)
	require.NoError(t, err)
	require.Equal(t, gen.Params, exported.Params)
	require.Equal(t, gen.BridgeState, exported.BridgeState)
	require.Equal(t, gen.BridgeTransfers, exported.BridgeTransfers)
	require.Equal(t, gen.ChainRoutes, exported.ChainRoutes)
	require.Equal(t, gen.TransferMeta, exported.TransferMeta)
}

func TestFormatParseBridgeMemo(t *testing.T) {
	valid := map[string]uint64{
		"crosschain:1":     1,
		"crosschain:123":   123,
		"crosschain:12345": 12345,
	}
	for memo, want := range valid {
		got, ok := types.ParseBridgeMemo(memo)
		require.True(t, ok, memo)
		require.Equal(t, want, got)
		require.Equal(t, memo, types.FormatBridgeMemo(want))
	}

	invalid := []string{
		"", "other:123", "crosschain:", "crosschain:0", "crosschain:01",
		"crosschain:+1", "crosschain:-1", "crosschain: 1", "crosschain:1 ",
		"crosschain:abc", "crosschain:1junk", "crosschain:18446744073709551616",
	}
	for _, memo := range invalid {
		_, ok := types.ParseBridgeMemo(memo)
		require.False(t, ok, memo)
	}
}

func TestEndBlockerNeverRefundsOrTimesOutByLocalHeight(t *testing.T) {
	f := initFixture(t)
	sender := testAddress("bridge-sender")
	amount := sdk.NewCoin("uatom", math.NewInt(500))
	require.NoError(t, f.k.SetBridgeTransfer(f.ctx, types.BridgeTransfer{
		Id: 1, Sender: sender.String(), Recipient: testAddress("bridge-recipient").String(),
		Amount: &amount, Status: keeper.BridgeTransferStatus_PENDING,
	}))
	require.NoError(t, f.k.TransferMeta.Set(f.ctx, 1, types.TransferMeta{InitHeight: 1, TimeoutBlocks: 10, Custody: types.TransferCustodyIBC}))
	require.NoError(t, f.k.SetBridgeTransfer(f.ctx, types.BridgeTransfer{
		Id: 2, Sender: sender.String(), Recipient: testAddress("legacy-recipient").String(),
		Amount: &amount, Status: keeper.BridgeTransferStatus_PENDING,
	}))
	require.NoError(t, f.k.TransferMeta.Set(f.ctx, 2, types.TransferMeta{InitHeight: 1, TimeoutBlocks: 10, Custody: types.TransferCustodyLocal}))
	f.bank.balances[authtypes.NewModuleAddress(types.ModuleName).String()] = sdk.NewCoins(sdk.NewCoin("uatom", math.NewInt(1000)))

	require.NoError(t, f.k.EndBlocker(f.ctx.WithBlockHeight(1_000_000)))
	for _, id := range []uint64{1, 2} {
		transfer, err := f.k.GetBridgeTransfer(f.ctx, id)
		require.NoError(t, err)
		require.Equal(t, keeper.BridgeTransferStatus_PENDING, transfer.Status)
		_, err = f.k.TransferMeta.Get(f.ctx, id)
		require.NoError(t, err)
	}
	require.Zero(t, f.bank.balances[sender.String()].AmountOf("uatom").Uint64())
}

func TestMsgServerInitiateBridgeTransfer(t *testing.T) {
	f := initFixture(t)
	srv := keeper.NewMsgServerImpl(&f.k)
	f.seedRoute(t)
	sender := testAddress("bridge-sender")
	f.bank.balances[sender.String()] = sdk.NewCoins(sdk.NewCoin("uatom", math.NewInt(1000)))

	resp, err := srv.InitiateBridgeTransfer(f.ctx, &types.MsgInitiateBridgeTransfer{
		Sender: sender.String(), Recipient: testAddress("bridge-recipient").String(),
		Amount: sdk.NewCoin("uatom", math.NewInt(500)), DestinationChain: "osmosis",
	})
	require.NoError(t, err)
	require.Equal(t, uint64(1), resp.TransferId)
}

func TestMsgServerCompleteBridgeTransfer(t *testing.T) {
	f := initFixture(t)
	srv := keeper.NewMsgServerImpl(&f.k)
	resp, err := srv.CompleteBridgeTransfer(f.ctx, &types.MsgCompleteBridgeTransfer{TransferId: 999, Validator: "validator", Proof: "proof"})
	require.Error(t, err)
	require.Nil(t, resp)
	require.Equal(t, codes.FailedPrecondition, status.Code(err))
}

func TestMsgServerUpdateParams(t *testing.T) {
	f := initFixture(t)
	srv := keeper.NewMsgServerImpl(&f.k)
	authority := authtypes.NewModuleAddress(types.ModuleName).String()
	params := types.Params{
		AdminAddress: authority, SupportedChains: []string{"osmosis", "juno"},
		MinTransferAmount: 500, MaxTransferAmount: 500000, TransferTimeoutBlocks: 500,
	}

	resp, err := srv.UpdateParams(f.ctx, &types.MsgUpdateParams{Authority: authority, Params: params})
	require.NoError(t, err)
	require.NotNil(t, resp)
	got, err := f.k.GetParams(f.ctx)
	require.NoError(t, err)
	require.Equal(t, params, got)
}

func TestMsgServerUpdateParamsUnauthorized(t *testing.T) {
	f := initFixture(t)
	srv := keeper.NewMsgServerImpl(&f.k)
	resp, err := srv.UpdateParams(f.ctx, &types.MsgUpdateParams{Authority: "unauthorized", Params: types.Params{}})
	require.Error(t, err)
	require.Nil(t, resp)
	require.Equal(t, codes.PermissionDenied, status.Code(err))
}

func TestMsgServerSetChainRoute(t *testing.T) {
	f := initFixture(t)
	srv := keeper.NewMsgServerImpl(&f.k)
	authority := authtypes.NewModuleAddress(types.ModuleName).String()
	msg := &types.MsgSetChainRoute{
		Authority: authority, DestinationChain: "osmosis", ChainId: f.route.ChainID,
		ChannelId: f.route.ChannelID, PortId: f.route.PortID, ConnectionId: f.route.ConnectionID,
		ClientId: f.route.ClientID, CounterpartyPortId: f.route.CounterpartyPortID,
		CounterpartyChannelId: f.route.CounterpartyChannelID,
	}
	resp, err := srv.SetChainRoute(f.ctx, msg)
	require.NoError(t, err)
	require.NotNil(t, resp)
	got, err := f.k.GetChainRoute(f.ctx, "osmosis")
	require.NoError(t, err)
	require.Equal(t, f.route, got)

	msg.Authority = "unauthorized"
	resp, err = srv.SetChainRoute(f.ctx, msg)
	require.Error(t, err)
	require.Nil(t, resp)
	require.Equal(t, codes.PermissionDenied, status.Code(err))
}

func TestQueryServers(t *testing.T) {
	f := initFixture(t)
	q := keeper.NewQueryServerImpl(&f.k)

	_, err := q.BridgeTransfer(f.ctx, &types.QueryBridgeTransferRequest{TransferId: 999})
	require.Error(t, err)
	amount := sdk.NewCoin("uatom", math.NewInt(500))
	require.NoError(t, f.k.SetBridgeTransfer(f.ctx, types.BridgeTransfer{
		Id: 1, Sender: "s", Recipient: "r", Amount: &amount, Status: keeper.BridgeTransferStatus_PENDING,
	}))
	transferResp, err := q.BridgeTransfer(f.ctx, &types.QueryBridgeTransferRequest{TransferId: 1})
	require.NoError(t, err)
	require.Equal(t, uint64(1), transferResp.Transfer.Id)
	stateResp, err := q.BridgeState(f.ctx, &types.QueryBridgeStateRequest{})
	require.NoError(t, err)
	require.Equal(t, uint64(1), stateResp.State.NextTransferId)
	paramsResp, err := q.Params(f.ctx, &types.QueryParamsRequest{})
	require.NoError(t, err)
	require.Equal(t, []string{"osmosis"}, paramsResp.Params.SupportedChains)
}

func TestGetAllBridgeTransfers(t *testing.T) {
	f := initFixture(t)
	transfers, _, err := f.k.GetAllBridgeTransfers(f.ctx, nil)
	require.NoError(t, err)
	require.Empty(t, transfers)

	for i := uint64(1); i <= 5; i++ {
		amount := sdk.NewCoin("uatom", math.NewInt(int64(100*i)))
		require.NoError(t, f.k.SetBridgeTransfer(f.ctx, types.BridgeTransfer{
			Id: i, Sender: "s", Recipient: "r", Amount: &amount, Status: keeper.BridgeTransferStatus_PENDING,
		}))
	}
	transfers, _, err = f.k.GetAllBridgeTransfers(f.ctx, nil)
	require.NoError(t, err)
	require.Len(t, transfers, 5)
}

func TestOutboundAcknowledgementSuccessFinalizesOnlyOnce(t *testing.T) {
	f := initFixture(t)
	id, packet, sender := f.startTransfer(t, 500)
	ack := acknowledgementJSON(t, channeltypes.NewResultAcknowledgement([]byte{1}))

	require.NoError(t, f.k.HandleOutboundIBCAck(f.ctx, packet, ack))
	transfer, err := f.k.GetBridgeTransfer(f.ctx, id)
	require.NoError(t, err)
	require.Equal(t, keeper.BridgeTransferStatus_COMPLETED, transfer.Status)
	state, err := f.k.GetBridgeState(f.ctx)
	require.NoError(t, err)
	require.Empty(t, state.PendingTransfers)
	require.Len(t, state.CompletedTransfers, 1)
	require.Equal(t, uint64(500), state.ChainBalances["osmosis/uatom"])
	_, err = f.k.TransferMeta.Get(f.ctx, id)
	require.Error(t, err)
	require.Equal(t, uint64(500), f.bank.balances[sender.String()].AmountOf("uatom").Uint64(), "successful delivery must not refund locally")

	_, err = f.k.AuthenticateOutboundIBCAck(f.ctx, packet, ack)
	require.Error(t, err)
	require.Error(t, f.k.HandleOutboundIBCAck(f.ctx, packet, ack))
	require.Equal(t, uint64(500), f.bank.balances[sender.String()].AmountOf("uatom").Uint64())
}

func TestOutboundErrorAcknowledgementRefundsOriginalSender(t *testing.T) {
	f := initFixture(t)
	id, packet, sender := f.startTransfer(t, 500)
	ack := acknowledgementJSON(t, channeltypes.NewErrorAcknowledgement(errors.New("destination rejected")))

	require.NoError(t, f.k.HandleOutboundIBCAck(f.ctx, packet, ack))
	transfer, err := f.k.GetBridgeTransfer(f.ctx, id)
	require.NoError(t, err)
	require.Equal(t, keeper.BridgeTransferStatus_FAILED, transfer.Status)
	state, err := f.k.GetBridgeState(f.ctx)
	require.NoError(t, err)
	require.Empty(t, state.PendingTransfers)
	require.Len(t, state.CompletedTransfers, 1)
	require.Empty(t, state.ChainBalances)
	require.Equal(t, uint64(1000), f.bank.balances[sender.String()].AmountOf("uatom").Uint64())
	require.Zero(t, f.bank.balances[authtypes.NewModuleAddress(types.ModuleName).String()].AmountOf("uatom").Uint64())
}

func TestOutboundTimeoutRefundsOriginalSender(t *testing.T) {
	f := initFixture(t)
	id, packet, sender := f.startTransfer(t, 500)

	require.NoError(t, f.k.HandleOutboundIBCTimeout(f.ctx, packet))
	transfer, err := f.k.GetBridgeTransfer(f.ctx, id)
	require.NoError(t, err)
	require.Equal(t, keeper.BridgeTransferStatus_TIMEOUT, transfer.Status)
	state, err := f.k.GetBridgeState(f.ctx)
	require.NoError(t, err)
	require.Empty(t, state.PendingTransfers)
	require.Len(t, state.CompletedTransfers, 1)
	require.Empty(t, state.ChainBalances)
	require.Equal(t, uint64(1000), f.bank.balances[sender.String()].AmountOf("uatom").Uint64())
}

func TestOutboundRefundFailsClosedWhenICS20HasNotReturnedCustody(t *testing.T) {
	f := initFixture(t)
	id, packet, sender := f.startTransfer(t, 500)
	f.bank.balances[authtypes.NewModuleAddress(types.ModuleName).String()] = sdk.NewCoins()
	ack := acknowledgementJSON(t, channeltypes.NewErrorAcknowledgement(errors.New("destination rejected")))

	require.ErrorContains(t, f.k.HandleOutboundIBCAck(f.ctx, packet, ack), "insufficient module funds")
	transfer, err := f.k.GetBridgeTransfer(f.ctx, id)
	require.NoError(t, err)
	require.Equal(t, keeper.BridgeTransferStatus_PENDING, transfer.Status)
	_, err = f.k.TransferMeta.Get(f.ctx, id)
	require.NoError(t, err)
	require.Equal(t, uint64(500), f.bank.balances[sender.String()].AmountOf("uatom").Uint64())
}

func TestOutboundCallbackRejectsPacketIdentityTampering(t *testing.T) {
	mutations := []struct {
		name   string
		mutate func(*testing.T, *fixture, uint64, *channeltypes.Packet)
	}{
		{name: "sequence", mutate: func(_ *testing.T, _ *fixture, _ uint64, p *channeltypes.Packet) { p.Sequence++ }},
		{name: "source port", mutate: func(_ *testing.T, _ *fixture, _ uint64, p *channeltypes.Packet) { p.SourcePort = "other" }},
		{name: "source channel", mutate: func(_ *testing.T, _ *fixture, _ uint64, p *channeltypes.Packet) { p.SourceChannel = "channel-99" }},
		{name: "destination port", mutate: func(_ *testing.T, _ *fixture, _ uint64, p *channeltypes.Packet) { p.DestinationPort = "other" }},
		{name: "destination channel", mutate: func(_ *testing.T, _ *fixture, _ uint64, p *channeltypes.Packet) { p.DestinationChannel = "channel-99" }},
		{name: "timeout timestamp", mutate: func(_ *testing.T, _ *fixture, _ uint64, p *channeltypes.Packet) { p.TimeoutTimestamp++ }},
		{name: "timeout height", mutate: func(_ *testing.T, _ *fixture, _ uint64, p *channeltypes.Packet) {
			p.TimeoutHeight = clienttypes.NewHeight(1, 99)
		}},
		{name: "packet sender", mutate: func(t *testing.T, _ *fixture, _ uint64, p *channeltypes.Packet) {
			t.Helper()
			mutatePacketData(t, p, func(d *ibctransfertypes.FungibleTokenPacketData) { d.Sender = testAddress("attacker").String() })
		}},
		{name: "packet receiver", mutate: func(t *testing.T, _ *fixture, _ uint64, p *channeltypes.Packet) {
			t.Helper()
			mutatePacketData(t, p, func(d *ibctransfertypes.FungibleTokenPacketData) { d.Receiver = testAddress("attacker").String() })
		}},
		{name: "packet amount", mutate: func(t *testing.T, _ *fixture, _ uint64, p *channeltypes.Packet) {
			t.Helper()
			mutatePacketData(t, p, func(d *ibctransfertypes.FungibleTokenPacketData) { d.Amount = "999999" })
		}},
		{name: "packet denom", mutate: func(t *testing.T, _ *fixture, _ uint64, p *channeltypes.Packet) {
			t.Helper()
			mutatePacketData(t, p, func(d *ibctransfertypes.FungibleTokenPacketData) { d.Denom = "uosmo" })
		}},
		{name: "packet memo", mutate: func(t *testing.T, _ *fixture, _ uint64, p *channeltypes.Packet) {
			t.Helper()
			mutatePacketData(t, p, func(d *ibctransfertypes.FungibleTokenPacketData) { d.Memo = "crosschain:1junk" })
		}},
		{name: "metadata custody", mutate: func(t *testing.T, f *fixture, id uint64, _ *channeltypes.Packet) {
			t.Helper()
			meta, err := f.k.TransferMeta.Get(f.ctx, id)
			require.NoError(t, err)
			meta.Custody = types.TransferCustodyLocal
			require.NoError(t, f.k.TransferMeta.Set(f.ctx, id, meta))
		}},
		{name: "metadata sequence", mutate: func(t *testing.T, f *fixture, id uint64, _ *channeltypes.Packet) {
			t.Helper()
			meta, err := f.k.TransferMeta.Get(f.ctx, id)
			require.NoError(t, err)
			meta.IBCSequence = 0
			require.NoError(t, f.k.TransferMeta.Set(f.ctx, id, meta))
		}},
		{name: "metadata route", mutate: func(t *testing.T, f *fixture, id uint64, _ *channeltypes.Packet) {
			t.Helper()
			meta, err := f.k.TransferMeta.Get(f.ctx, id)
			require.NoError(t, err)
			meta.ConnectionID = ""
			require.NoError(t, f.k.TransferMeta.Set(f.ctx, id, meta))
		}},
		{name: "transfer recipient", mutate: func(t *testing.T, f *fixture, id uint64, _ *channeltypes.Packet) {
			t.Helper()
			transfer, err := f.k.GetBridgeTransfer(f.ctx, id)
			require.NoError(t, err)
			transfer.Recipient = testAddress("attacker").String()
			require.NoError(t, f.k.SetBridgeTransfer(f.ctx, transfer))
		}},
	}

	for _, tc := range mutations {
		t.Run(tc.name, func(t *testing.T) {
			f := initFixture(t)
			id, packet, sender := f.startTransfer(t, 500)
			tc.mutate(t, f, id, &packet)
			ack := acknowledgementJSON(t, channeltypes.NewResultAcknowledgement([]byte{1}))

			bridgeID, err := f.k.AuthenticateOutboundIBCAck(f.ctx, packet, ack)
			require.ErrorIs(t, err, types.ErrPacketIdentityMismatch)
			require.Zero(t, bridgeID)
			require.ErrorIs(t, f.k.HandleOutboundIBCAck(f.ctx, packet, ack), types.ErrPacketIdentityMismatch)
			transfer, err := f.k.GetBridgeTransfer(f.ctx, id)
			require.NoError(t, err)
			require.Equal(t, keeper.BridgeTransferStatus_PENDING, transfer.Status)
			require.Equal(t, uint64(500), f.bank.balances[sender.String()].AmountOf("uatom").Uint64())
		})
	}
}

func mutatePacketData(t *testing.T, packet *channeltypes.Packet, mutate func(*ibctransfertypes.FungibleTokenPacketData)) {
	t.Helper()
	var data ibctransfertypes.FungibleTokenPacketData
	require.NoError(t, ibctransfertypes.ModuleCdc.UnmarshalJSON(packet.Data, &data))
	mutate(&data)
	packet.Data = data.GetBytes()
}

func TestOutboundCallbackIgnoresOrdinaryICS20Packets(t *testing.T) {
	f := initFixture(t)
	data := ibctransfertypes.FungibleTokenPacketData{
		Denom: "uatom", Amount: "500", Sender: testAddress("sender").String(),
		Receiver: testAddress("recipient").String(), Memo: "ordinary transfer",
	}
	packet := channeltypes.NewPacket(data.GetBytes(), 99, "transfer", "channel-0", "transfer", "channel-1", clienttypes.NewHeight(0, 0), 123)
	ack := acknowledgementJSON(t, channeltypes.NewResultAcknowledgement([]byte{1}))

	bridgeID, err := f.k.AuthenticateOutboundIBCAck(f.ctx, packet, ack)
	require.NoError(t, err)
	require.Zero(t, bridgeID)
	require.NoError(t, f.k.HandleOutboundIBCAck(f.ctx, packet, ack))
	require.NoError(t, f.k.HandleOutboundIBCTimeout(f.ctx, packet))
}

func TestOutboundCallbackRejectsMalformedAcknowledgement(t *testing.T) {
	f := initFixture(t)
	_, packet, _ := f.startTransfer(t, 500)
	_, err := f.k.AuthenticateOutboundIBCAck(f.ctx, packet, []byte(`{}`))
	require.ErrorIs(t, err, types.ErrPacketIdentityMismatch)
}

func TestCompletedChainBalancesAreDenominationSpecific(t *testing.T) {
	f := initFixture(t)
	f.seedRoute(t)
	sender := testAddress("bridge-sender")
	recipient := testAddress("bridge-recipient")
	f.bank.balances[sender.String()] = sdk.NewCoins(
		sdk.NewCoin("uatom", math.NewInt(1000)),
		sdk.NewCoin("uosmo", math.NewInt(1000)),
	)

	for i, denom := range []string{"uatom", "uosmo"} {
		id, err := f.k.InitiateBridgeTransfer(f.ctx, &types.MsgInitiateBridgeTransfer{
			Sender: sender.String(), Recipient: recipient.String(),
			Amount: sdk.NewCoin(denom, math.NewInt(500)), DestinationChain: "osmosis",
		})
		require.NoError(t, err)
		msg := f.ibc.messages[i]
		data := ibctransfertypes.FungibleTokenPacketData{
			Denom: msg.Token.Denom, Amount: msg.Token.Amount.String(), Sender: msg.Sender,
			Receiver: msg.Receiver, Memo: msg.Memo,
		}
		packet := channeltypes.NewPacket(data.GetBytes(), uint64(i+1), msg.SourcePort, msg.SourceChannel, f.route.CounterpartyPortID, f.route.CounterpartyChannelID, clienttypes.NewHeight(0, 0), msg.TimeoutTimestamp)
		require.NoError(t, f.k.HandleOutboundIBCAck(f.ctx, packet, acknowledgementJSON(t, channeltypes.NewResultAcknowledgement([]byte{1}))))
		require.Equal(t, id, uint64(i+1))
	}

	state, err := f.k.GetBridgeState(f.ctx)
	require.NoError(t, err)
	assert.Equal(t, uint64(500), state.ChainBalances["osmosis/uatom"])
	assert.Equal(t, uint64(500), state.ChainBalances["osmosis/uosmo"])
}
