package keeper_test

import (
	"testing"

	"cosmossdk.io/math"
	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	"github.com/stretchr/testify/require"

	"marketplace/x/crosschain/keeper"
	"marketplace/x/crosschain/types"
)

// A local packet commitment proves that Mallchain sent a packet, not that the
// destination chain delivered it. These tests lock in the permanent removal of
// caller-supplied proof completion: only authenticated IBC callbacks may
// finalize a transfer.
func TestCompleteBridgeTransfer_RejectsEveryProofAndPreservesCustody(t *testing.T) {
	tests := []struct {
		name  string
		setup func(*testing.T, *fixture)
	}{
		{
			name:  "missing transfer",
			setup: func(_ *testing.T, _ *fixture) {},
		},
		{
			name: "pending transfer with packet metadata",
			setup: func(t *testing.T, f *fixture) {
				t.Helper()
				amount := sdk.NewCoin("uatom", math.NewInt(500))
				require.NoError(t, f.k.SetBridgeTransfer(f.ctx, types.BridgeTransfer{
					Id: 1, Sender: testAddress("sender").String(), Recipient: testAddress("recipient").String(),
					Amount: &amount, AssetDenom: "uatom", Status: keeper.BridgeTransferStatus_PENDING,
				}))
				require.NoError(t, f.k.TransferMeta.Set(f.ctx, 1, types.TransferMeta{
					IBCSequence: 1, PortID: "transfer", ChannelID: "channel-0", Custody: types.TransferCustodyIBC,
				}))
			},
		},
		{
			name: "completed transfer",
			setup: func(t *testing.T, f *fixture) {
				t.Helper()
				amount := sdk.NewCoin("uatom", math.NewInt(500))
				require.NoError(t, f.k.SetBridgeTransfer(f.ctx, types.BridgeTransfer{
					Id: 1, Sender: testAddress("sender").String(), Recipient: testAddress("recipient").String(),
					Amount: &amount, AssetDenom: "uatom", Status: keeper.BridgeTransferStatus_COMPLETED,
				}))
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			f := initFixture(t)
			tc.setup(t, f)
			moduleAddr := authtypes.NewModuleAddress(types.ModuleName).String()
			f.bank.balances[moduleAddr] = sdk.NewCoins(sdk.NewCoin("uatom", math.NewInt(500)))
			sender := testAddress("sender")
			f.bank.balances[sender.String()] = sdk.NewCoins()

			err := f.k.CompleteBridgeTransfer(f.ctx, &types.MsgCompleteBridgeTransfer{
				TransferId: 1,
				Validator:  sender.String(),
				Proof:      `{"client_id":"07-tendermint-0","revision_height":100,"proof":"Zm9v"}`,
			})
			require.ErrorIs(t, err, types.ErrManualCompletionDisabled)
			require.Equal(t, uint64(500), f.bank.balances[moduleAddr].AmountOf("uatom").Uint64())
			require.Zero(t, f.bank.balances[sender.String()].AmountOf("uatom").Uint64())
		})
	}
}

func TestMsgServerCompleteBridgeTransfer_ReturnsFailedPrecondition(t *testing.T) {
	f := initFixture(t)
	srv := keeper.NewMsgServerImpl(&f.k)

	resp, err := srv.CompleteBridgeTransfer(f.ctx, &types.MsgCompleteBridgeTransfer{
		TransferId: 1, Validator: testAddress("validator").String(), Proof: "anything",
	})
	require.Error(t, err)
	require.Nil(t, resp)
	require.Contains(t, err.Error(), types.ErrManualCompletionDisabled.Error())
}
