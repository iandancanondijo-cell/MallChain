package ibc_test

import (
	"encoding/json"
	"testing"
	"time"

	"cosmossdk.io/log"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/cosmos/cosmos-sdk/baseapp"
	"github.com/cosmos/cosmos-sdk/client"
	simtestutil "github.com/cosmos/cosmos-sdk/testutil/sims"
	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	ibctransfertypes "github.com/cosmos/ibc-go/v10/modules/apps/transfer/types"
	channeltypes "github.com/cosmos/ibc-go/v10/modules/core/04-channel/types"
	channeltypesv2 "github.com/cosmos/ibc-go/v10/modules/core/04-channel/v2/types"
	ibctesting "github.com/cosmos/ibc-go/v10/testing"

	"marketplace/app"
	crosschainibc "marketplace/x/crosschain/ibc"
	crosschainkeeper "marketplace/x/crosschain/keeper"
	crosschaintypes "marketplace/x/crosschain/types"
)

type mallchainTestingApp struct {
	*app.App
}

func (a *mallchainTestingApp) GetBaseApp() *baseapp.BaseApp {
	return a.BaseApp
}

func (a *mallchainTestingApp) GetTxConfig() client.TxConfig {
	return a.TxConfig()
}

var _ ibctesting.TestingApp = (*mallchainTestingApp)(nil)

func setupMallchainTestingApp() (ibctesting.TestingApp, map[string]json.RawMessage) {
	mallApp := app.New(log.NewNopLogger(), dbm.NewMemDB(), nil, true, simtestutil.EmptyAppOptions{})
	genesis := mallApp.DefaultGenesis()

	crosschainGenesis := crosschaintypes.DefaultGenesisState()
	crosschainGenesis.Params = crosschaintypes.Params{
		AdminAddress:          authtypes.NewModuleAddress("gov").String(),
		SupportedChains:       []string{ibctesting.GetChainID(1), ibctesting.GetChainID(2)},
		MinTransferAmount:     1,
		TransferTimeoutBlocks: 10,
	}
	genesis[crosschaintypes.ModuleName] = mallApp.AppCodec().MustMarshalJSON(crosschainGenesis)

	return &mallchainTestingApp{App: mallApp}, genesis
}

func getMallchainApp(t *testing.T, chain *ibctesting.TestChain) *mallchainTestingApp {
	t.Helper()
	mallApp, ok := chain.App.(*mallchainTestingApp)
	requireApp(t, ok, "chain %s does not use the Mallchain testing app", chain.ChainID)
	return mallApp
}

func requireApp(t *testing.T, condition bool, format string, args ...any) {
	t.Helper()
	if !condition {
		t.Fatalf(format, args...)
	}
}

func configureBridgeRoute(t *testing.T, source, destination *ibctesting.TestChain, sourceEndpoint, destinationEndpoint *ibctesting.Endpoint) {
	t.Helper()
	sourceApp := getMallchainApp(t, source)
	params, err := sourceApp.CrosschainKeeper.GetParams(source.GetContext())
	requireApp(t, err == nil, "get crosschain params: %v", err)

	// The test creator cannot know the randomly generated genesis account, so
	// bootstrap the authority after chain creation. Route creation itself still
	// goes through the authority-checked message server.
	params.AdminAddress = source.SenderAccount.GetAddress().String()
	requireApp(t, sourceApp.CrosschainKeeper.SetParams(source.GetContext(), params) == nil, "set test route authority")

	route := crosschaintypes.ChainRoute{
		ChainID:               destination.ChainID,
		ChannelID:             sourceEndpoint.ChannelID,
		PortID:                sourceEndpoint.ChannelConfig.PortID,
		ConnectionID:          sourceEndpoint.ConnectionID,
		ClientID:              sourceEndpoint.ClientID,
		CounterpartyPortID:    destinationEndpoint.ChannelConfig.PortID,
		CounterpartyChannelID: destinationEndpoint.ChannelID,
	}
	_, err = source.SendMsgs(crosschaintypes.NewMsgSetChainRoute(
		params.AdminAddress,
		destination.ChainID,
		route,
	))
	requireApp(t, err == nil, "configure bridge route: %v", err)
}

func setupTwoChainBridge(t *testing.T) (*ibctesting.Coordinator, *ibctesting.TestChain, *ibctesting.TestChain, *ibctesting.Path) {
	t.Helper()
	coordinator := ibctesting.NewCustomAppCoordinator(t, 2, setupMallchainTestingApp)
	chainA := coordinator.GetChain(ibctesting.GetChainID(1))
	chainB := coordinator.GetChain(ibctesting.GetChainID(2))
	path := ibctesting.NewTransferPath(chainA, chainB)
	path.Setup()
	configureBridgeRoute(t, chainA, chainB, path.EndpointA, path.EndpointB)
	configureBridgeRoute(t, chainB, chainA, path.EndpointB, path.EndpointA)
	return coordinator, chainA, chainB, path
}

type initiatedBridgeTransfer struct {
	TransferID uint64
	Packet     channeltypes.Packet
}

func initiateBridgeTransfer(t *testing.T, source, destination *ibctesting.TestChain, recipient string, amount sdk.Coin) initiatedBridgeTransfer {
	t.Helper()
	sourceApp := getMallchainApp(t, source)
	msg := crosschaintypes.NewMsgInitiateBridgeTransfer(
		source.SenderAccount.GetAddress().String(),
		recipient,
		destination.ChainID,
		amount,
	)
	result, err := source.SendMsgs(msg)
	requireApp(t, err == nil, "initiate bridge transfer: %v", err)

	var txData sdk.TxMsgData
	requireApp(t, sourceApp.AppCodec().Unmarshal(result.Data, &txData) == nil, "decode transaction result data")
	requireApp(t, len(txData.MsgResponses) == 1, "expected one message response, got %d", len(txData.MsgResponses))

	var response crosschaintypes.MsgInitiateBridgeTransferResponse
	requireApp(t, sourceApp.AppCodec().Unmarshal(txData.MsgResponses[0].Value, &response) == nil, "decode bridge response")
	requireApp(t, response.TransferId != 0, "bridge response has zero transfer id")

	packet, err := ibctesting.ParseV1PacketFromEvents(result.Events)
	requireApp(t, err == nil, "parse committed ICS-20 packet: %v", err)

	var packetData ibctransfertypes.FungibleTokenPacketData
	requireApp(t, ibctransfertypes.ModuleCdc.UnmarshalJSON(packet.Data, &packetData) == nil, "decode ICS-20 packet data")
	requireApp(t, packetData.Sender == authtypes.NewModuleAddress(crosschaintypes.ModuleName).String(), "packet sender is not the crosschain custody account")
	requireApp(t, packetData.Receiver == recipient, "packet receiver does not match requested recipient")
	packetDenom := ibctransfertypes.ExtractDenomFromPath(packetData.Denom)
	requireApp(t, packetDenom.Path() == packetData.Denom && packetDenom.IBCDenom() == amount.Denom, "packet denomination %q does not represent %s", packetData.Denom, amount.Denom)
	requireApp(t, packetData.Amount == amount.Amount.String(), "packet amount does not match requested transfer")
	requireApp(t, packetData.Memo == crosschaintypes.FormatBridgeMemo(response.TransferId), "packet memo does not match transfer ID")

	return initiatedBridgeTransfer{TransferID: response.TransferId, Packet: packet}
}

func assertTransferFinalized(t *testing.T, chain *ibctesting.TestChain, transferID uint64, wantStatus string) {
	t.Helper()
	chainApp := getMallchainApp(t, chain)
	transfer, err := chainApp.CrosschainKeeper.GetBridgeTransfer(chain.GetContext(), transferID)
	requireApp(t, err == nil, "load finalized bridge transfer: %v", err)
	requireApp(t, transfer.Status == wantStatus, "transfer status is %q, want %q", transfer.Status, wantStatus)
	_, err = chainApp.CrosschainKeeper.TransferMeta.Get(chain.GetContext(), transferID)
	requireApp(t, err != nil, "finalized transfer metadata still exists")

	state, err := chainApp.CrosschainKeeper.GetBridgeState(chain.GetContext())
	requireApp(t, err == nil, "load bridge state: %v", err)
	for _, pending := range state.PendingTransfers {
		requireApp(t, pending == nil || pending.Id != transferID, "finalized transfer %d remains pending", transferID)
	}
	found := false
	for _, finalized := range state.CompletedTransfers {
		if finalized != nil && finalized.Id == transferID {
			found = true
		}
	}
	requireApp(t, found, "finalized transfer %d is absent from final history", transferID)
}

func assertTransferRefunded(t *testing.T, chain *ibctesting.TestChain, initiated initiatedBridgeTransfer, amount sdk.Coin, senderBefore sdk.Coin, wantStatus string) {
	t.Helper()
	chainApp := getMallchainApp(t, chain)
	packet := initiated.Packet
	senderAfter := chainApp.BankKeeper.GetBalance(chain.GetContext(), chain.SenderAccount.GetAddress(), amount.Denom)
	requireApp(t, senderAfter.IsEqual(senderBefore), "refunded sender balance is %s, started at %s", senderAfter, senderBefore)

	escrowAddress := ibctransfertypes.GetEscrowAddress(packet.SourcePort, packet.SourceChannel)
	escrowBalance := chainApp.BankKeeper.GetBalance(chain.GetContext(), escrowAddress, amount.Denom)
	requireApp(t, escrowBalance.Amount.IsZero(), "refunded transfer left %s in ICS-20 escrow", escrowBalance)
	moduleAddress := authtypes.NewModuleAddress(crosschaintypes.ModuleName)
	moduleBalance := chainApp.BankKeeper.GetBalance(chain.GetContext(), moduleAddress, amount.Denom)
	requireApp(t, moduleBalance.Amount.IsZero(), "refunded transfer stranded %s in the bridge module", moduleBalance)
	requireApp(t, len(chainApp.IBCKeeper.ChannelKeeper.GetPacketCommitment(chain.GetContext(), packet.SourcePort, packet.SourceChannel, packet.Sequence)) == 0, "finalized packet commitment still exists")

	assertTransferFinalized(t, chain, initiated.TransferID, wantStatus)
	state, err := chainApp.CrosschainKeeper.GetBridgeState(chain.GetContext())
	requireApp(t, err == nil, "load bridge state after refund: %v", err)
	requireApp(t, len(state.ChainBalances) == 0, "refunded transfer contributed to completed chain balances: %v", state.ChainBalances)
}

func voucherDenomFor(packet channeltypes.Packet, nativeDenom string) string {
	trace := ibctransfertypes.NewHop(packet.DestinationPort, packet.DestinationChannel)
	return ibctransfertypes.NewDenom(nativeDenom, trace).IBCDenom()
}

func downgradeMetadataToLegacyV1(t *testing.T, chain *ibctesting.TestChain, transferID uint64, packet channeltypes.Packet) crosschaintypes.TransferMeta {
	t.Helper()
	chainApp := getMallchainApp(t, chain)
	current, err := chainApp.CrosschainKeeper.TransferMeta.Get(chain.GetContext(), transferID)
	requireApp(t, err == nil, "load metadata before legacy downgrade: %v", err)
	legacy := crosschaintypes.TransferMeta{
		InitHeight:       current.InitHeight,
		IBCSequence:      packet.Sequence,
		TimeoutBlocks:    current.TimeoutBlocks,
		TimeoutTimestamp: packet.TimeoutTimestamp,
		PortID:           packet.SourcePort,
		ChannelID:        packet.SourceChannel,
	}
	requireApp(t, chainApp.CrosschainKeeper.TransferMeta.Set(chain.GetContext(), transferID, legacy) == nil, "write legacy v1 metadata")
	return current
}

func requireSuccessfulAcknowledgement(t *testing.T, acknowledgement []byte) {
	t.Helper()
	var ack channeltypes.Acknowledgement
	requireApp(t, channeltypes.SubModuleCdc.UnmarshalJSON(acknowledgement, &ack) == nil, "decode packet acknowledgement")
	requireApp(t, ack.Success(), "packet acknowledgement was not successful: %s", acknowledgement)
}

func TestTwoChainICS20BridgeTransfer(t *testing.T) {
	_, chainA, chainB, path := setupTwoChainBridge(t)
	chainAApp := getMallchainApp(t, chainA)
	chainBApp := getMallchainApp(t, chainB)

	amount := sdk.NewInt64Coin(sdk.DefaultBondDenom, 123)
	senderBefore := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), chainA.SenderAccount.GetAddress(), amount.Denom)
	initiated := initiateBridgeTransfer(t, chainA, chainB, chainB.SenderAccount.GetAddress().String(), amount)
	packet := initiated.Packet

	meta, err := chainAApp.CrosschainKeeper.TransferMeta.Get(chainA.GetContext(), initiated.TransferID)
	requireApp(t, err == nil, "load transfer metadata: %v", err)
	requireApp(t, packet.Sequence == meta.IBCSequence, "packet sequence %d does not match metadata %d", packet.Sequence, meta.IBCSequence)
	requireApp(t, packet.SourcePort == meta.PortID && packet.SourceChannel == meta.ChannelID, "packet source endpoint does not match metadata")
	requireApp(t, packet.DestinationPort == meta.DestinationPortID && packet.DestinationChannel == meta.DestinationChannelID, "packet destination endpoint does not match metadata")
	requireApp(t, packet.TimeoutTimestamp == meta.TimeoutTimestamp && meta.TimeoutTimestamp != 0, "packet timeout does not match metadata")
	requireApp(t, meta.Custody == crosschaintypes.TransferCustodyIBC, "transfer is not in ICS-20 custody")

	transfer, err := chainAApp.CrosschainKeeper.GetBridgeTransfer(chainA.GetContext(), initiated.TransferID)
	requireApp(t, err == nil, "load bridge transfer: %v", err)
	requireApp(t, transfer.Status == crosschainkeeper.BridgeTransferStatus_PENDING, "transfer status is %q before relay", transfer.Status)

	escrowAddress := ibctransfertypes.GetEscrowAddress(packet.SourcePort, packet.SourceChannel)
	escrowBalance := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), escrowAddress, amount.Denom)
	requireApp(t, escrowBalance.IsEqual(amount), "ICS-20 escrow balance is %s, want %s", escrowBalance, amount)
	senderAfterSend := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), chainA.SenderAccount.GetAddress(), amount.Denom)
	requireApp(t, senderAfterSend.Amount.Equal(senderBefore.Amount.Sub(amount.Amount)), "sender balance after send is %s, started at %s", senderAfterSend, senderBefore)

	_, acknowledgement, err := path.RelayPacketWithResults(packet)
	requireApp(t, err == nil, "relay bridge packet: %v", err)
	requireSuccessfulAcknowledgement(t, acknowledgement)

	voucherDenom := voucherDenomFor(packet, amount.Denom)
	voucherBalance := chainBApp.BankKeeper.GetBalance(chainB.GetContext(), chainB.SenderAccount.GetAddress(), voucherDenom)
	requireApp(t, voucherBalance.IsEqual(sdk.NewCoin(voucherDenom, amount.Amount)), "destination voucher balance is %s, want %d%s", voucherBalance, amount.Amount, voucherDenom)

	assertTransferFinalized(t, chainA, initiated.TransferID, crosschainkeeper.BridgeTransferStatus_COMPLETED)
	bridgeState, err := chainAApp.CrosschainKeeper.GetBridgeState(chainA.GetContext())
	requireApp(t, err == nil, "load bridge state: %v", err)
	balanceKey := chainB.ChainID + "/" + amount.Denom
	requireApp(t, bridgeState.ChainBalances[balanceKey] == amount.Amount.Uint64(), "completed chain balance is %d, want %d", bridgeState.ChainBalances[balanceKey], amount.Amount.Uint64())
	requireApp(t, len(bridgeState.PendingTransfers) == 0, "completed transfer remains pending")
	escrowBalance = chainAApp.BankKeeper.GetBalance(chainA.GetContext(), escrowAddress, amount.Denom)
	requireApp(t, escrowBalance.IsEqual(amount), "successful delivery must retain source escrow, got %s", escrowBalance)
}

func TestTwoChainICS20VoucherReturnRestoresNativeToken(t *testing.T) {
	_, chainA, chainB, path := setupTwoChainBridge(t)
	chainAApp := getMallchainApp(t, chainA)
	chainBApp := getMallchainApp(t, chainB)

	amount := sdk.NewInt64Coin(sdk.DefaultBondDenom, 321)
	nativeBefore := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), chainA.SenderAccount.GetAddress(), amount.Denom)
	outbound := initiateBridgeTransfer(t, chainA, chainB, chainB.SenderAccount.GetAddress().String(), amount)
	_, acknowledgement, err := path.RelayPacketWithResults(outbound.Packet)
	requireApp(t, err == nil, "relay outbound native transfer: %v", err)
	requireSuccessfulAcknowledgement(t, acknowledgement)

	voucherDenom := voucherDenomFor(outbound.Packet, amount.Denom)
	voucher := sdk.NewCoin(voucherDenom, amount.Amount)
	voucherBalance := chainBApp.BankKeeper.GetBalance(chainB.GetContext(), chainB.SenderAccount.GetAddress(), voucherDenom)
	requireApp(t, voucherBalance.IsEqual(voucher), "voucher balance before return is %s, want %s", voucherBalance, voucher)

	returned := initiateBridgeTransfer(t, chainB, chainA, chainA.SenderAccount.GetAddress().String(), voucher)
	voucherBalance = chainBApp.BankKeeper.GetBalance(chainB.GetContext(), chainB.SenderAccount.GetAddress(), voucherDenom)
	requireApp(t, voucherBalance.Amount.IsZero(), "return transfer did not consume the sender voucher: %s", voucherBalance)
	bridgeModule := authtypes.NewModuleAddress(crosschaintypes.ModuleName)
	bridgeVoucher := chainBApp.BankKeeper.GetBalance(chainB.GetContext(), bridgeModule, voucherDenom)
	requireApp(t, bridgeVoucher.Amount.IsZero(), "return transfer stranded a voucher in the bridge module: %s", bridgeVoucher)
	voucherSupply := chainBApp.BankKeeper.GetSupply(chainB.GetContext(), voucherDenom)
	requireApp(t, voucherSupply.Amount.IsZero(), "return transfer did not burn the voucher supply: %s", voucherSupply)

	_, acknowledgement, err = path.RelayPacketWithResults(returned.Packet)
	requireApp(t, err == nil, "relay voucher return: %v", err)
	requireSuccessfulAcknowledgement(t, acknowledgement)

	nativeAfter := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), chainA.SenderAccount.GetAddress(), amount.Denom)
	requireApp(t, nativeAfter.IsEqual(nativeBefore), "native balance after return is %s, started at %s", nativeAfter, nativeBefore)
	originalEscrow := ibctransfertypes.GetEscrowAddress(outbound.Packet.SourcePort, outbound.Packet.SourceChannel)
	escrowBalance := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), originalEscrow, amount.Denom)
	requireApp(t, escrowBalance.Amount.IsZero(), "voucher return left native tokens in escrow: %s", escrowBalance)

	assertTransferFinalized(t, chainA, outbound.TransferID, crosschainkeeper.BridgeTransferStatus_COMPLETED)
	assertTransferFinalized(t, chainB, returned.TransferID, crosschainkeeper.BridgeTransferStatus_COMPLETED)
	chainAState, err := chainAApp.CrosschainKeeper.GetBridgeState(chainA.GetContext())
	requireApp(t, err == nil, "load chain A bridge state: %v", err)
	requireApp(t, chainAState.ChainBalances[chainB.ChainID+"/"+amount.Denom] == amount.Amount.Uint64(), "outbound chain balance was not recorded")
	chainBState, err := chainBApp.CrosschainKeeper.GetBridgeState(chainB.GetContext())
	requireApp(t, err == nil, "load chain B bridge state: %v", err)
	requireApp(t, chainBState.ChainBalances[chainA.ChainID+"/"+voucherDenom] == amount.Amount.Uint64(), "return chain balance was not recorded")
}

func TestTwoChainLegacyVoucherMetadataMigrationRestoresNativeToken(t *testing.T) {
	_, chainA, chainB, path := setupTwoChainBridge(t)
	chainAApp := getMallchainApp(t, chainA)
	chainBApp := getMallchainApp(t, chainB)

	amount := sdk.NewInt64Coin(sdk.DefaultBondDenom, 456)
	nativeBefore := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), chainA.SenderAccount.GetAddress(), amount.Denom)
	outbound := initiateBridgeTransfer(t, chainA, chainB, chainB.SenderAccount.GetAddress().String(), amount)
	_, acknowledgement, err := path.RelayPacketWithResults(outbound.Packet)
	requireApp(t, err == nil, "relay outbound native transfer: %v", err)
	requireSuccessfulAcknowledgement(t, acknowledgement)

	voucherDenom := voucherDenomFor(outbound.Packet, amount.Denom)
	voucher := sdk.NewCoin(voucherDenom, amount.Amount)
	returned := initiateBridgeTransfer(t, chainB, chainA, chainA.SenderAccount.GetAddress().String(), voucher)
	expected := downgradeMetadataToLegacyV1(t, chainB, returned.TransferID, returned.Packet)

	requireApp(t, chainBApp.CrosschainKeeper.MigrateV1ToV2(chainB.GetContext()) == nil, "migrate legacy voucher-return metadata")
	meta, err := chainBApp.CrosschainKeeper.TransferMeta.Get(chainB.GetContext(), returned.TransferID)
	requireApp(t, err == nil, "load migrated voucher-return metadata: %v", err)
	requireApp(t, meta == expected, "migrated voucher metadata differs from the canonical packet identity")
	requireApp(t, meta.Denom != voucherDenom, "migration retained the local voucher hash instead of its packet trace")

	_, acknowledgement, err = path.RelayPacketWithResults(returned.Packet)
	requireApp(t, err == nil, "relay migrated voucher return: %v", err)
	requireSuccessfulAcknowledgement(t, acknowledgement)
	nativeAfter := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), chainA.SenderAccount.GetAddress(), amount.Denom)
	requireApp(t, nativeAfter.IsEqual(nativeBefore), "native balance after migrated return is %s, started at %s", nativeAfter, nativeBefore)
	originalEscrow := ibctransfertypes.GetEscrowAddress(outbound.Packet.SourcePort, outbound.Packet.SourceChannel)
	escrowBalance := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), originalEscrow, amount.Denom)
	requireApp(t, escrowBalance.Amount.IsZero(), "migrated voucher return left native tokens in escrow: %s", escrowBalance)
	assertTransferFinalized(t, chainB, returned.TransferID, crosschainkeeper.BridgeTransferStatus_COMPLETED)
}

func TestTwoChainICS20VoucherReturnErrorAcknowledgementRemintsVoucher(t *testing.T) {
	_, chainA, chainB, path := setupTwoChainBridge(t)
	chainAApp := getMallchainApp(t, chainA)
	chainBApp := getMallchainApp(t, chainB)

	amount := sdk.NewInt64Coin(sdk.DefaultBondDenom, 88)
	nativeBefore := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), chainA.SenderAccount.GetAddress(), amount.Denom)
	outbound := initiateBridgeTransfer(t, chainA, chainB, chainB.SenderAccount.GetAddress().String(), amount)
	_, acknowledgement, err := path.RelayPacketWithResults(outbound.Packet)
	requireApp(t, err == nil, "relay outbound native transfer: %v", err)
	requireSuccessfulAcknowledgement(t, acknowledgement)

	voucherDenom := voucherDenomFor(outbound.Packet, amount.Denom)
	voucher := sdk.NewCoin(voucherDenom, amount.Amount)
	returned := initiateBridgeTransfer(t, chainB, chainA, "not-a-valid-destination-address", voucher)
	voucherBalance := chainBApp.BankKeeper.GetBalance(chainB.GetContext(), chainB.SenderAccount.GetAddress(), voucherDenom)
	requireApp(t, voucherBalance.Amount.IsZero(), "failed return did not burn the sender voucher: %s", voucherBalance)
	voucherSupply := chainBApp.BankKeeper.GetSupply(chainB.GetContext(), voucherDenom)
	requireApp(t, voucherSupply.Amount.IsZero(), "failed return did not burn voucher supply: %s", voucherSupply)

	recvResult, acknowledgement, err := path.RelayPacketWithResults(returned.Packet)
	requireApp(t, err == nil, "relay voucher return with invalid receiver: %v", err)
	requireApp(t, recvResult.Code == 0, "receive transaction failed: %s", recvResult.Log)
	var ack channeltypes.Acknowledgement
	requireApp(t, channeltypes.SubModuleCdc.UnmarshalJSON(acknowledgement, &ack) == nil, "decode error acknowledgement")
	requireApp(t, !ack.Success(), "invalid receiver unexpectedly produced a success acknowledgement")

	voucherBalance = chainBApp.BankKeeper.GetBalance(chainB.GetContext(), chainB.SenderAccount.GetAddress(), voucherDenom)
	requireApp(t, voucherBalance.IsEqual(voucher), "error acknowledgement did not restore the sender voucher: %s", voucherBalance)
	voucherSupply = chainBApp.BankKeeper.GetSupply(chainB.GetContext(), voucherDenom)
	requireApp(t, voucherSupply.IsEqual(voucher), "error acknowledgement did not restore voucher supply: %s", voucherSupply)
	moduleVoucher := chainBApp.BankKeeper.GetBalance(chainB.GetContext(), authtypes.NewModuleAddress(crosschaintypes.ModuleName), voucherDenom)
	requireApp(t, moduleVoucher.Amount.IsZero(), "failed return stranded a voucher in the bridge module: %s", moduleVoucher)
	requireApp(t, len(chainBApp.IBCKeeper.ChannelKeeper.GetPacketCommitment(chainB.GetContext(), returned.Packet.SourcePort, returned.Packet.SourceChannel, returned.Packet.Sequence)) == 0, "failed return packet commitment still exists")

	originalEscrow := ibctransfertypes.GetEscrowAddress(outbound.Packet.SourcePort, outbound.Packet.SourceChannel)
	escrowBalance := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), originalEscrow, amount.Denom)
	requireApp(t, escrowBalance.IsEqual(amount), "failed voucher return changed original native escrow: %s", escrowBalance)
	nativeAfter := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), chainA.SenderAccount.GetAddress(), amount.Denom)
	requireApp(t, nativeAfter.Amount.Equal(nativeBefore.Amount.Sub(amount.Amount)), "failed voucher return changed the original native sender balance")
	assertTransferFinalized(t, chainB, returned.TransferID, crosschainkeeper.BridgeTransferStatus_FAILED)
	state, err := chainBApp.CrosschainKeeper.GetBridgeState(chainB.GetContext())
	requireApp(t, err == nil, "load chain B bridge state: %v", err)
	requireApp(t, len(state.ChainBalances) == 0, "failed voucher return contributed to completed balances: %v", state.ChainBalances)
}

func TestTwoChainICS20ErrorAcknowledgementRefundsSender(t *testing.T) {
	_, chainA, chainB, path := setupTwoChainBridge(t)
	chainAApp := getMallchainApp(t, chainA)
	chainBApp := getMallchainApp(t, chainB)

	amount := sdk.NewInt64Coin(sdk.DefaultBondDenom, 77)
	senderBefore := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), chainA.SenderAccount.GetAddress(), amount.Denom)
	// ICS-20 cannot validate a remote chain's address format before sending. An
	// invalid destination address therefore produces a real error acknowledgement.
	initiated := initiateBridgeTransfer(t, chainA, chainB, "not-a-valid-destination-address", amount)
	escrowAddress := ibctransfertypes.GetEscrowAddress(initiated.Packet.SourcePort, initiated.Packet.SourceChannel)
	escrowBalance := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), escrowAddress, amount.Denom)
	requireApp(t, escrowBalance.IsEqual(amount), "escrow balance before error acknowledgement is %s, want %s", escrowBalance, amount)

	recvResult, acknowledgement, err := path.RelayPacketWithResults(initiated.Packet)
	requireApp(t, err == nil, "relay packet with invalid receiver: %v", err)
	requireApp(t, recvResult.Code == 0, "receive transaction failed: %s", recvResult.Log)
	var ack channeltypes.Acknowledgement
	requireApp(t, channeltypes.SubModuleCdc.UnmarshalJSON(acknowledgement, &ack) == nil, "decode error acknowledgement")
	requireApp(t, !ack.Success(), "invalid receiver unexpectedly produced a success acknowledgement")

	assertTransferRefunded(t, chainA, initiated, amount, senderBefore, crosschainkeeper.BridgeTransferStatus_FAILED)
	voucherDenom := voucherDenomFor(initiated.Packet, amount.Denom)
	voucherSupply := chainBApp.BankKeeper.GetSupply(chainB.GetContext(), voucherDenom)
	requireApp(t, voucherSupply.Amount.IsZero(), "failed receive minted destination vouchers: %s", voucherSupply)
}

func TestTwoChainICS20VoucherReturnTimeoutRemintsVoucher(t *testing.T) {
	coordinator, chainA, chainB, path := setupTwoChainBridge(t)
	chainAApp := getMallchainApp(t, chainA)
	chainBApp := getMallchainApp(t, chainB)

	amount := sdk.NewInt64Coin(sdk.DefaultBondDenom, 111)
	nativeBefore := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), chainA.SenderAccount.GetAddress(), amount.Denom)
	outbound := initiateBridgeTransfer(t, chainA, chainB, chainB.SenderAccount.GetAddress().String(), amount)
	_, acknowledgement, err := path.RelayPacketWithResults(outbound.Packet)
	requireApp(t, err == nil, "relay outbound native transfer: %v", err)
	requireSuccessfulAcknowledgement(t, acknowledgement)

	voucherDenom := voucherDenomFor(outbound.Packet, amount.Denom)
	voucher := sdk.NewCoin(voucherDenom, amount.Amount)
	returned := initiateBridgeTransfer(t, chainB, chainA, chainA.SenderAccount.GetAddress().String(), voucher)
	voucherSupply := chainBApp.BankKeeper.GetSupply(chainB.GetContext(), voucherDenom)
	requireApp(t, voucherSupply.Amount.IsZero(), "return transfer did not burn voucher supply: %s", voucherSupply)
	_, received := chainAApp.IBCKeeper.ChannelKeeper.GetPacketReceipt(chainA.GetContext(), returned.Packet.DestinationPort, returned.Packet.DestinationChannel, returned.Packet.Sequence)
	requireApp(t, !received, "voucher return was received before timeout")

	timeoutTime := time.Unix(0, int64(returned.Packet.TimeoutTimestamp))
	coordinator.IncrementTimeBy(timeoutTime.Sub(coordinator.CurrentTime) + time.Second)
	coordinator.CommitBlock(chainA)
	requireApp(t, path.EndpointB.UpdateClient() == nil, "update chain B client before voucher-return timeout")
	requireApp(t, path.EndpointB.TimeoutPacket(returned.Packet) == nil, "time out voucher return")

	voucherBalance := chainBApp.BankKeeper.GetBalance(chainB.GetContext(), chainB.SenderAccount.GetAddress(), voucherDenom)
	requireApp(t, voucherBalance.IsEqual(voucher), "timeout did not restore the sender voucher: %s", voucherBalance)
	voucherSupply = chainBApp.BankKeeper.GetSupply(chainB.GetContext(), voucherDenom)
	requireApp(t, voucherSupply.IsEqual(voucher), "timeout did not restore voucher supply: %s", voucherSupply)
	moduleVoucher := chainBApp.BankKeeper.GetBalance(chainB.GetContext(), authtypes.NewModuleAddress(crosschaintypes.ModuleName), voucherDenom)
	requireApp(t, moduleVoucher.Amount.IsZero(), "timed-out return stranded a voucher in the bridge module: %s", moduleVoucher)
	requireApp(t, len(chainBApp.IBCKeeper.ChannelKeeper.GetPacketCommitment(chainB.GetContext(), returned.Packet.SourcePort, returned.Packet.SourceChannel, returned.Packet.Sequence)) == 0, "timed-out return packet commitment still exists")

	originalEscrow := ibctransfertypes.GetEscrowAddress(outbound.Packet.SourcePort, outbound.Packet.SourceChannel)
	escrowBalance := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), originalEscrow, amount.Denom)
	requireApp(t, escrowBalance.IsEqual(amount), "timed-out voucher return changed original native escrow: %s", escrowBalance)
	nativeAfter := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), chainA.SenderAccount.GetAddress(), amount.Denom)
	requireApp(t, nativeAfter.Amount.Equal(nativeBefore.Amount.Sub(amount.Amount)), "timed-out voucher return changed the original native sender balance")
	_, received = chainAApp.IBCKeeper.ChannelKeeper.GetPacketReceipt(chainA.GetContext(), returned.Packet.DestinationPort, returned.Packet.DestinationChannel, returned.Packet.Sequence)
	requireApp(t, !received, "timed-out voucher return was received on destination")
	assertTransferFinalized(t, chainB, returned.TransferID, crosschainkeeper.BridgeTransferStatus_TIMEOUT)
	state, err := chainBApp.CrosschainKeeper.GetBridgeState(chainB.GetContext())
	requireApp(t, err == nil, "load chain B bridge state: %v", err)
	requireApp(t, len(state.ChainBalances) == 0, "timed-out voucher return contributed to completed balances: %v", state.ChainBalances)
}

func TestTwoChainICS20TimeoutRefundsSender(t *testing.T) {
	coordinator, chainA, chainB, path := setupTwoChainBridge(t)
	chainAApp := getMallchainApp(t, chainA)
	chainBApp := getMallchainApp(t, chainB)

	amount := sdk.NewInt64Coin(sdk.DefaultBondDenom, 99)
	senderBefore := chainAApp.BankKeeper.GetBalance(chainA.GetContext(), chainA.SenderAccount.GetAddress(), amount.Denom)
	initiated := initiateBridgeTransfer(t, chainA, chainB, chainB.SenderAccount.GetAddress().String(), amount)
	_, received := chainBApp.IBCKeeper.ChannelKeeper.GetPacketReceipt(chainB.GetContext(), initiated.Packet.DestinationPort, initiated.Packet.DestinationChannel, initiated.Packet.Sequence)
	requireApp(t, !received, "packet was received before timeout")

	// Advance both chain clocks beyond the packet's nanosecond timeout, commit a
	// destination block, and update the source light client before proving timeout.
	timeoutTime := time.Unix(0, int64(initiated.Packet.TimeoutTimestamp))
	coordinator.IncrementTimeBy(timeoutTime.Sub(coordinator.CurrentTime) + time.Second)
	coordinator.CommitBlock(chainB)
	err := path.EndpointA.UpdateClient()
	requireApp(t, err == nil, "update source client before timeout: %v", err)
	err = path.EndpointA.TimeoutPacket(initiated.Packet)
	requireApp(t, err == nil, "time out bridge packet: %v", err)

	assertTransferRefunded(t, chainA, initiated, amount, senderBefore, crosschainkeeper.BridgeTransferStatus_TIMEOUT)
	_, received = chainBApp.IBCKeeper.ChannelKeeper.GetPacketReceipt(chainB.GetContext(), initiated.Packet.DestinationPort, initiated.Packet.DestinationChannel, initiated.Packet.Sequence)
	requireApp(t, !received, "timed-out packet was received on destination")
	voucherDenom := voucherDenomFor(initiated.Packet, amount.Denom)
	voucherSupply := chainBApp.BankKeeper.GetSupply(chainB.GetContext(), voucherDenom)
	requireApp(t, voucherSupply.Amount.IsZero(), "timed-out packet minted destination vouchers: %s", voucherSupply)
}

func TestIBCV2TransferRouteFailsClosed(t *testing.T) {
	module := crosschainibc.NewDisabledIBCV2Module()
	ctx := sdk.Context{}
	payload := channeltypesv2.Payload{}
	relayer := sdk.AccAddress{}

	requireApp(t, module.OnSendPacket(ctx, "07-tendermint-0", "07-tendermint-1", 1, payload, relayer) == crosschainibc.ErrIBCV2Disabled,
		"IBC v2 send must fail before ICS-20 custody movement")
	requireApp(t, module.OnTimeoutPacket(ctx, "07-tendermint-0", "07-tendermint-1", 1, payload, relayer) == crosschainibc.ErrIBCV2Disabled,
		"IBC v2 timeout must fail closed")
	requireApp(t, module.OnAcknowledgementPacket(ctx, "07-tendermint-0", "07-tendermint-1", 1, nil, payload, relayer) == crosschainibc.ErrIBCV2Disabled,
		"IBC v2 acknowledgement must fail closed")
	result := module.OnRecvPacket(ctx, "07-tendermint-0", "07-tendermint-1", 1, payload, relayer)
	requireApp(t, result.Status == channeltypesv2.PacketStatus_Failure,
		"IBC v2 receive must fail before ICS-20 token movement")
}
