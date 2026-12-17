package types

import (
	"testing"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

func TestMsgSubmitProposalValidateBasicAllowsSignalProposalWithMetadata(t *testing.T) {
	proposer := sdk.AccAddress([]byte("mallchain-proposer01")).String()
	msg := &MsgSubmitProposal{
		Proposer:       proposer,
		Title:          "Signal",
		Summary:        "A signal proposal",
		Metadata:       "signal-proposal:Signal",
		InitialDeposit: sdk.NewCoins(sdk.NewInt64Coin("stake", 1000)),
	}
	if err := msg.ValidateBasic(); err != nil {
		t.Fatalf("expected signal proposal with metadata to validate, got %v", err)
	}

	withoutMetadata := *msg
	withoutMetadata.Metadata = ""
	if err := withoutMetadata.ValidateBasic(); err == nil {
		t.Fatal("expected message-less proposal without metadata to be rejected")
	}
}
