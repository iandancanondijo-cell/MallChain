package types

import (
	"bytes"
	"encoding/json"
	"fmt"
)

// GenesisState defines the wasm module genesis state
type GenesisState struct {
	Params          json.RawMessage `json:"params,omitempty"`
	CodeEntries     []CodeEntry     `json:"code_entries,omitempty"`
	ContractEntries []ContractEntry `json:"contract_entries,omitempty"`
	// CodeSequence and ContractSequence are the next values the keeper's
	// sequences will hand out. They must survive export/import or a restarted
	// chain reuses code ids and contract addresses.
	CodeSequence     uint64 `json:"code_sequence,omitempty"`
	ContractSequence uint64 `json:"contract_sequence,omitempty"`
}

type CodeEntry struct {
	CodeID uint64 `json:"code_id"`
	WasmCode []byte `json:"wasm_code"`
}

type ContractEntry struct {
	ContractAddr string `json:"contract_addr"`
	Metadata json.RawMessage `json:"metadata"`
	StateEntries []StateEntry `json:"state_entries,omitempty"`
}

type StateEntry struct {
	ContractAddr string `json:"contract_addr"`
	Key string `json:"key"`
	Value []byte `json:"value"`
}

func (GenesisState) Reset()         {}
func (GenesisState) String() string { return "GenesisState{}" }
func (GenesisState) ProtoMessage()  {}

func DefaultGenesis() GenesisState {
	return GenesisState{}
}

func (gs GenesisState) Validate() error {
	if len(gs.Params) > 0 {
		trimmed := bytes.TrimSpace(gs.Params)
		if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			var params Params
			if err := json.Unmarshal(trimmed, &params); err != nil {
				return fmt.Errorf("invalid wasm params: %w", err)
			}
			if err := params.Validate(); err != nil {
				return fmt.Errorf("invalid wasm params: %w", err)
			}
		}
	}
	return nil
}
