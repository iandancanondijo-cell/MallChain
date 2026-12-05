package types

import (
	"github.com/cosmos/gogoproto/proto"
)

// ChainRoute maps a logical destination chain name to fully-bound IBC routing
// metadata. Every field is checked against live IBC state before the route can
// be used or persisted through MsgSetChainRoute.
type ChainRoute struct {
	ChainID               string `json:"chain_id"`
	ChannelID             string `json:"channel_id"`
	PortID                string `json:"port_id"`
	ConnectionID          string `json:"connection_id"`
	ClientID              string `json:"client_id"`
	CounterpartyPortID    string `json:"counterparty_port_id"`
	CounterpartyChannelID string `json:"counterparty_channel_id"`
}

func (m *ChainRoute) Reset()         { *m = ChainRoute{} }
func (m *ChainRoute) String() string { return proto.CompactTextString(m) }
func (*ChainRoute) ProtoMessage()    {}

// DefaultPortID is the standard IBC transfer port.
const DefaultPortID = "transfer"

const (
	// TransferCustodyIBC identifies funds committed to ICS-20 custody. Only
	// these records may be finalized by an authenticated IBC callback.
	TransferCustodyIBC = "ibc_escrow"
	// TransferCustodyLocal identifies legacy records that never sent an IBC
	// packet. New transfers cannot enter this state. It is deliberately not
	// refundable by EndBlocker because pooled module balances cannot prove
	// which legacy record owns which coins.
	TransferCustodyLocal = "local_escrow"
)

// TransferMeta stores the exact packet identity committed by ICS-20. The
// packet fields are compared byte-for-byte before an acknowledgement or timeout
// can mutate bridge state or release funds.
type TransferMeta struct {
	InitHeight                  uint64 `json:"init_height"`
	IBCSequence                 uint64 `json:"ibc_sequence,omitempty"`
	TimeoutBlocks               uint64 `json:"timeout_blocks"`
	TimeoutTimestamp            uint64 `json:"timeout_timestamp,omitempty"`
	PortID                      string `json:"port_id,omitempty"`
	ChannelID                   string `json:"channel_id,omitempty"`
	Custody                     string `json:"custody,omitempty"`
	ConnectionID                string `json:"connection_id,omitempty"`
	ClientID                    string `json:"client_id,omitempty"`
	DestinationPortID           string `json:"destination_port_id,omitempty"`
	DestinationChannelID        string `json:"destination_channel_id,omitempty"`
	Sender                      string `json:"sender,omitempty"`
	Receiver                    string `json:"receiver,omitempty"`
	Amount                      string `json:"amount,omitempty"`
	Denom                       string `json:"denom,omitempty"`
	Memo                        string `json:"memo,omitempty"`
	TimeoutHeightRevisionNumber uint64 `json:"timeout_height_revision_number,omitempty"`
	TimeoutHeightRevisionHeight uint64 `json:"timeout_height_revision_height,omitempty"`
}

func (m *TransferMeta) Reset()         { *m = TransferMeta{} }
func (m *TransferMeta) String() string { return proto.CompactTextString(m) }
func (*TransferMeta) ProtoMessage()    {}
