package types_test

import (
	"fmt"
	"testing"

	"cosmossdk.io/math"
	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	"github.com/stretchr/testify/require"

	"marketplace/x/crosschain/types"
)

func validationAddress(seed string) string {
	return sdk.AccAddress([]byte(fmt.Sprintf("%-20s", seed)[:20])).String()
}

func validGenesis() *types.GenesisState {
	amount := sdk.NewCoin("uatom", math.NewInt(500))
	transfer := types.BridgeTransfer{
		Id: 1, Sender: validationAddress("sender"), Recipient: validationAddress("recipient"),
		Amount: &amount, SourceChain: "marketplace", DestinationChain: "osmosis",
		AssetDenom: "uatom", Status: "pending", Timestamp: 123,
	}
	return &types.GenesisState{
		Params: types.Params{
			AdminAddress:          authtypes.NewModuleAddress(types.ModuleName).String(),
			SupportedChains:       []string{"osmosis"},
			MinTransferAmount:     1,
			MaxTransferAmount:     1000,
			TransferTimeoutBlocks: 100,
		},
		BridgeState: types.BridgeState{
			NextTransferId:   2,
			PendingTransfers: []*types.BridgeTransfer{&transfer},
			ChainBalances:    map[string]uint64{"osmosis/uatom": 500},
		},
		BridgeTransfers: []types.BridgeTransferEntry{{Id: 1, Transfer: transfer}},
		ChainRoutes: []types.ChainRouteEntry{{
			Key: "osmosis", ChainId: "osmosis-1", ChannelId: "channel-0", PortId: types.DefaultPortID,
			ConnectionId: "connection-0", ClientId: "07-tendermint-0",
			CounterpartyPortId: types.DefaultPortID, CounterpartyChannelId: "channel-1",
		}},
		TransferMeta: []types.TransferMetaEntry{{
			Id: 1, InitHeight: 10, IbcSequence: 7, TimeoutBlocks: 100, TimeoutTimestamp: 123456,
			PortId: types.DefaultPortID, ChannelId: "channel-0", Custody: types.TransferCustodyIBC,
			ConnectionId: "connection-0", ClientId: "07-tendermint-0",
			DestinationPortId: types.DefaultPortID, DestinationChannelId: "channel-1",
			Sender: authtypes.NewModuleAddress(types.ModuleName).String(), Receiver: transfer.Recipient,
			Amount: "500", Denom: "uatom", Memo: types.FormatBridgeMemo(1),
		}},
	}
}

func TestDefaultGenesisValid(t *testing.T) {
	require.NoError(t, types.DefaultGenesisState().Validate())
}

func TestParamsValidate(t *testing.T) {
	tests := []struct {
		name    string
		mutate  func(*types.Params)
		wantErr bool
	}{
		{name: "valid bounded", mutate: func(_ *types.Params) {}},
		{name: "valid zero maximum", mutate: func(p *types.Params) { p.MaxTransferAmount = 0 }},
		{name: "missing authority", mutate: func(p *types.Params) { p.AdminAddress = "" }, wantErr: true},
		{name: "invalid authority", mutate: func(p *types.Params) { p.AdminAddress = "not-an-address" }, wantErr: true},
		{name: "duplicate chain", mutate: func(p *types.Params) { p.SupportedChains = []string{"osmosis", "osmosis"} }, wantErr: true},
		{name: "empty chain", mutate: func(p *types.Params) { p.SupportedChains = []string{""} }, wantErr: true},
		{name: "chain with slash", mutate: func(p *types.Params) { p.SupportedChains = []string{"osmosis/1"} }, wantErr: true},
		{name: "minimum above maximum", mutate: func(p *types.Params) { p.MinTransferAmount = 1001 }, wantErr: true},
		{name: "timeout too large", mutate: func(p *types.Params) { p.TransferTimeoutBlocks = 1_000_001 }, wantErr: true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			params := validGenesis().Params
			tc.mutate(&params)
			err := params.Validate()
			if tc.wantErr {
				require.Error(t, err)
			} else {
				require.NoError(t, err)
			}
		})
	}
}

func TestGenesisValidateRejectsInconsistentState(t *testing.T) {
	tests := []struct {
		name   string
		mutate func(*types.GenesisState)
	}{
		{name: "zero next id", mutate: func(g *types.GenesisState) { g.BridgeState.NextTransferId = 0 }},
		{name: "duplicate transfer record", mutate: func(g *types.GenesisState) { g.BridgeTransfers = append(g.BridgeTransfers, g.BridgeTransfers[0]) }},
		{name: "entry key mismatch", mutate: func(g *types.GenesisState) { g.BridgeTransfers[0].Id = 2 }},
		{name: "nil pending transfer", mutate: func(g *types.GenesisState) { g.BridgeState.PendingTransfers[0] = nil }},
		{name: "duplicate state id", mutate: func(g *types.GenesisState) {
			copy := *g.BridgeState.PendingTransfers[0]
			g.BridgeState.CompletedTransfers = []*types.BridgeTransfer{&copy}
		}},
		{name: "record absent from state", mutate: func(g *types.GenesisState) { g.BridgeState.PendingTransfers = nil }},
		{name: "state record mismatch", mutate: func(g *types.GenesisState) {
			g.BridgeState.PendingTransfers[0].Recipient = validationAddress("attacker")
		}},
		{name: "pending status is completed", mutate: func(g *types.GenesisState) { g.BridgeState.PendingTransfers[0].Status = "completed" }},
		{name: "invalid sender", mutate: func(g *types.GenesisState) {
			g.BridgeTransfers[0].Transfer.Sender = "invalid"
			g.BridgeState.PendingTransfers[0].Sender = "invalid"
		}},
		{name: "nil amount", mutate: func(g *types.GenesisState) {
			g.BridgeTransfers[0].Transfer.Amount = nil
			g.BridgeState.PendingTransfers[0].Amount = nil
		}},
		{name: "unsupported destination", mutate: func(g *types.GenesisState) {
			g.BridgeTransfers[0].Transfer.DestinationChain = "juno"
			g.BridgeState.PendingTransfers[0].DestinationChain = "juno"
		}},
		{name: "duplicate route", mutate: func(g *types.GenesisState) { g.ChainRoutes = append(g.ChainRoutes, g.ChainRoutes[0]) }},
		{name: "incomplete route", mutate: func(g *types.GenesisState) { g.ChainRoutes[0].ClientId = "" }},
		{name: "wrong route port", mutate: func(g *types.GenesisState) { g.ChainRoutes[0].PortId = "custom" }},
		{name: "unsupported route", mutate: func(g *types.GenesisState) { g.ChainRoutes[0].Key = "juno" }},
		{name: "duplicate metadata", mutate: func(g *types.GenesisState) { g.TransferMeta = append(g.TransferMeta, g.TransferMeta[0]) }},
		{name: "metadata without transfer", mutate: func(g *types.GenesisState) { g.TransferMeta[0].Id = 99 }},
		{name: "unknown custody", mutate: func(g *types.GenesisState) { g.TransferMeta[0].Custody = "unknown" }},
		{name: "zero IBC sequence", mutate: func(g *types.GenesisState) { g.TransferMeta[0].IbcSequence = 0 }},
		{name: "zero timeout timestamp", mutate: func(g *types.GenesisState) { g.TransferMeta[0].TimeoutTimestamp = 0 }},
		{name: "incomplete IBC route", mutate: func(g *types.GenesisState) { g.TransferMeta[0].ConnectionId = "" }},
		{name: "wrong custody sender", mutate: func(g *types.GenesisState) { g.TransferMeta[0].Sender = validationAddress("attacker") }},
		{name: "wrong custody receiver", mutate: func(g *types.GenesisState) { g.TransferMeta[0].Receiver = validationAddress("attacker") }},
		{name: "wrong custody amount", mutate: func(g *types.GenesisState) { g.TransferMeta[0].Amount = "999" }},
		{name: "wrong custody memo", mutate: func(g *types.GenesisState) { g.TransferMeta[0].Memo = "crosschain:2" }},
		{name: "invalid chain balance key", mutate: func(g *types.GenesisState) { g.BridgeState.ChainBalances = map[string]uint64{"juno/uatom": 500} }},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			gen := validGenesis()
			require.NoError(t, gen.Validate())
			tc.mutate(gen)
			require.Error(t, gen.Validate())
		})
	}
}

func TestGenesisValidateAllowsLegacyLocalCustody(t *testing.T) {
	gen := validGenesis()
	gen.TransferMeta[0] = types.TransferMetaEntry{Id: 1, InitHeight: 1, TimeoutBlocks: 100, Custody: types.TransferCustodyLocal}
	require.NoError(t, gen.Validate())
}
