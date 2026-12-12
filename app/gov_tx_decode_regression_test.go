package app

import (
	"bytes"
	"compress/gzip"
	"io"
	"testing"

	"cosmossdk.io/log"
	"cosmossdk.io/math"
	dbm "github.com/cosmos/cosmos-db"
	"github.com/cosmos/gogoproto/proto"
	gogoany "github.com/cosmos/gogoproto/types/any"
	"github.com/stretchr/testify/require"
	protov2 "google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/descriptorpb"

	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"

	badgetypes "marketplace/x/badge/types"
	govtypes "marketplace/x/governance/types"
	mlcointypes "marketplace/x/mlcoin/types"
	pointstypes "marketplace/x/mallpoints/types"
)

// The tx decoder's unknown-field guard (x/auth/tx DefaultTxDecoder ->
// unknownproto.RejectUnknownFields) typechecks every nested message against
// the EMBEDDED gzipped descriptor blobs in the generated .pb.go files, NOT
// against the struct tags gogo unmarshal uses. Hand-edited .pb.go files once
// left blobs stale (badge.Params's blob had zero fields), so any tx whose
// nested messages touched those types — including the first-ever governance
// proposal — failed tx decode with errUnknownField while plain gogo decode
// still worked. These tests decode the exact nested paths end to end and pin
// the embedded descriptors to the struct fields.

const testIssuer = "mall13ajr9kyyyewhtcd797xjte7jsptar49j0nlwe2"

func mustAny(tb testing.TB, msg proto.Message) *gogoany.Any {
	bz, err := proto.Marshal(msg)
	require.NoError(tb, err)
	return &gogoany.Any{TypeUrl: "/" + proto.MessageName(msg), Value: bz}
}

func encodeDecodeTx(tb testing.TB, testApp *App, msgs ...proto.Message) {
	builder := testApp.txConfig.NewTxBuilder()
	sdkMsgs := make([]sdk.Msg, len(msgs))
	for i, m := range msgs {
		sdkMsgs[i] = m.(sdk.Msg)
	}
	require.NoError(tb, builder.SetMsgs(sdkMsgs...))
	builder.SetGasLimit(200000)
	txBytes, err := testApp.txConfig.TxEncoder()(builder.GetTx())
	require.NoError(tb, err)
	decoded, err := testApp.txConfig.TxDecoder()(txBytes)
	require.NoError(tb, err)
	require.NotEmpty(tb, decoded.GetMsgs())
}

func TestGovProposalTxDecode(t *testing.T) {
	testApp := New(log.NewNopLogger(), dbm.NewMemDB(), nil, true, stubAppOptions{})
	authority := authtypes.NewModuleAddress("gov").String()

	submit := &govtypes.MsgSubmitProposal{
		Proposer: testIssuer,
		Metadata: "Enable badge and Mallpoints issuance by naming the backend issuance wallet as issuer.",
		Title:    "Set badge_issuer and points_issuer",
		Summary:  "Both params are unset, so x/badge and x/mallpoints reject every issuance. This proposal names the backend issuance wallet as issuer for both.",
		Messages: []*gogoany.Any{
			mustAny(t, &badgetypes.MsgUpdateParams{
				Authority: authority,
				Params:    badgetypes.Params{BadgeIssuer: testIssuer},
			}),
			mustAny(t, &pointstypes.MsgUpdateParams{
				Authority: authority,
				Params:    pointstypes.Params{PointsIssuer: testIssuer},
			}),
		},
		InitialDeposit: sdk.NewCoins(sdk.NewCoin("stake", math.NewInt(1000))),
	}
	encodeDecodeTx(t, testApp, submit)
}

func TestMallpointsConvertTxDecode(t *testing.T) {
	testApp := New(log.NewNopLogger(), dbm.NewMemDB(), nil, true, stubAppOptions{})
	encodeDecodeTx(t, testApp, &pointstypes.MsgConvertToMallcoin{
		Creator:      testIssuer,
		Amount:       1_000_000,
		ProposedRate: 3_300_000,
	})
}

func descriptorFields(tb testing.TB, msg proto.Message) map[int32]string {
	d, ok := msg.(interface{ Descriptor() ([]byte, []int) })
	require.True(tb, ok, "%T lacks Descriptor()", msg)
	gz, indices := d.Descriptor()
	gzr, err := gzip.NewReader(bytes.NewReader(gz))
	require.NoError(tb, err)
	blob, err := io.ReadAll(gzr)
	require.NoError(tb, err)
	fdesc := new(descriptorpb.FileDescriptorProto)
	require.NoError(tb, protov2.Unmarshal(blob, fdesc))
	md := fdesc.MessageType[indices[0]]
	for _, idx := range indices[1:] {
		md = md.NestedType[idx]
	}
	fields := make(map[int32]string, len(md.Field))
	for _, f := range md.Field {
		fields[f.GetNumber()] = f.GetName()
	}
	return fields
}

func requireField(tb testing.TB, fields map[int32]string, num int32, name string) {
	got, ok := fields[num]
	require.True(tb, ok, "descriptor field %d missing (have %v)", num, fields)
	require.Equal(tb, name, got)
}

func TestTxPathDescriptorsMatchStructs(t *testing.T) {
	requireField(t, descriptorFields(t, &badgetypes.Params{}), 1, "badge_issuer")
	requireField(t, descriptorFields(t, &pointstypes.Params{}), 1, "points_issuer")
	requireField(t, descriptorFields(t, &pointstypes.MsgConvertToMallcoin{}), 3, "proposed_rate")
	mlcoinParams := descriptorFields(t, &mlcointypes.Params{})
	requireField(t, mlcoinParams, 2, "min_stake_amount")
	requireField(t, mlcoinParams, 3, "mlpts_per_mlcns")
	requireField(t, mlcoinParams, 4, "min_conversion_rate")
	requireField(t, mlcoinParams, 5, "max_conversion_rate")
	emission := descriptorFields(t, &mlcointypes.EmissionState{})
	requireField(t, emission, 7, "emitted_total")
	requireField(t, emission, 8, "burned_total")
	requireField(t, emission, 9, "burn_wallet")
	requireField(t, emission, 10, "burn_rate_bps")
	genesis := descriptorFields(t, &mlcointypes.GenesisState{})
	requireField(t, genesis, 9, "fees_accumulated")
}
