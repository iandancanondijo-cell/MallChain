package keeper

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"

	"cosmossdk.io/collections"
	cosmossdkerrors "cosmossdk.io/errors"

	"marketplace/x/wasm/types"
)

func (k Keeper) InitGenesis(ctx context.Context, genState types.GenesisState) error {
	if len(genState.Params) > 0 {
		trimmed := bytes.TrimSpace(genState.Params)
		if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			var params types.Params
			if err := json.Unmarshal(trimmed, &params); err != nil {
				return types.ErrInvalidRequest.Wrapf("invalid wasm params: %s", err.Error())
			}
			if err := k.SetParams(ctx, params); err != nil {
				return types.ErrInvalidRequest.Wrapf("invalid wasm params: %s", err.Error())
			}
		}
	}

	var maxCodeID uint64
	for _, entry := range genState.CodeEntries {
		if entry.CodeID == 0 {
			return types.ErrInvalidRequest.Wrap("genesis code id must be positive")
		}
		if err := k.ContractCode.Set(ctx, entry.CodeID, entry.WasmCode); err != nil {
			return cosmossdkerrors.Wrap(err, "failed to set code")
		}
		hash := sha256.Sum256(entry.WasmCode)
		hashKey := hex.EncodeToString(hash[:])
		// Rebuild the duplicate-detection index that StoreCode consults;
		// without it a restarted chain accepts the same module again under a
		// new id.
		if existingID, err := k.CodeHash.Get(ctx, hashKey); err == nil && existingID != entry.CodeID {
			return types.ErrDuplicateCode.Wrapf("genesis code %d duplicates code %d", entry.CodeID, existingID)
		}
		if err := k.CodeHash.Set(ctx, hashKey, entry.CodeID); err != nil {
			return cosmossdkerrors.Wrap(err, "failed to index code hash")
		}
		if entry.CodeID > maxCodeID {
			maxCodeID = entry.CodeID
		}
	}

	// Never hand out a code id the genesis already used. StoreCode treats a
	// sequence value of 0 as "empty store" and starts ids at 1.
	codeSeq := genState.CodeSequence
	if maxCodeID > 0 && codeSeq <= maxCodeID {
		codeSeq = maxCodeID + 1
	}
	if codeSeq > 0 {
		if err := k.ContractCodeID.Set(ctx, codeSeq); err != nil {
			return cosmossdkerrors.Wrap(err, "failed to set code id sequence")
		}
	}

	for _, entry := range genState.ContractEntries {
		if err := k.Contracts.Set(ctx, entry.ContractAddr, entry.Metadata); err != nil {
			return cosmossdkerrors.Wrap(err, "failed to set contract")
		}

		for _, se := range entry.StateEntries {
			if err := k.ContractState.Set(ctx, collections.Join(se.ContractAddr, se.Key), se.Value); err != nil {
				return cosmossdkerrors.Wrap(err, "failed to set contract state")
			}
		}
	}

	// Older genesis exports predate the sequence fields; fall back to the
	// number of imported contracts, which is how many seq values were consumed.
	contractSeq := genState.ContractSequence
	if uint64(len(genState.ContractEntries)) > contractSeq {
		contractSeq = uint64(len(genState.ContractEntries))
	}
	if contractSeq > 0 {
		if err := k.ContractSeq.Set(ctx, contractSeq); err != nil {
			return cosmossdkerrors.Wrap(err, "failed to set contract sequence")
		}
	}

	return nil
}

func (k Keeper) ExportGenesis(ctx context.Context) (types.GenesisState, error) {
	var genState types.GenesisState

	params, err := k.GetParams(ctx)
	if err != nil {
		return genState, err
	}
	paramsBz, err := json.Marshal(params)
	if err != nil {
		return genState, err
	}
	genState.Params = paramsBz

	codeSeq, err := k.ContractCodeID.Peek(ctx)
	if err != nil {
		return genState, err
	}
	genState.CodeSequence = codeSeq

	contractSeq, err := k.ContractSeq.Peek(ctx)
	if err != nil {
		return genState, err
	}
	genState.ContractSequence = contractSeq

	codeIter, err := k.ContractCode.Iterate(ctx, nil)
	if err != nil {
		return genState, err
	}
	defer codeIter.Close()

	for ; codeIter.Valid(); codeIter.Next() {
		codeID, err := codeIter.Key()
		if err != nil {
			return genState, err
		}
		code, err := codeIter.Value()
		if err != nil {
			return genState, err
		}
		genState.CodeEntries = append(genState.CodeEntries, types.CodeEntry{
			CodeID:   codeID,
			WasmCode: code,
		})
	}

	stateByContract := make(map[string][]types.StateEntry)
	stateIter, err := k.ContractState.Iterate(ctx, nil)
	if err != nil {
		return genState, err
	}
	defer stateIter.Close()
	for ; stateIter.Valid(); stateIter.Next() {
		key, err := stateIter.Key()
		if err != nil {
			return genState, err
		}
		value, err := stateIter.Value()
		if err != nil {
			return genState, err
		}
		addr := key.K1()
		stateByContract[addr] = append(stateByContract[addr], types.StateEntry{
			ContractAddr: addr,
			Key:          key.K2(),
			Value:        value,
		})
	}

	contractIter, err := k.Contracts.Iterate(ctx, nil)
	if err != nil {
		return genState, err
	}
	defer contractIter.Close()

	for ; contractIter.Valid(); contractIter.Next() {
		addr, err := contractIter.Key()
		if err != nil {
			return genState, err
		}
		metadata, err := contractIter.Value()
		if err != nil {
			return genState, err
		}

		genState.ContractEntries = append(genState.ContractEntries, types.ContractEntry{
			ContractAddr: addr,
			Metadata:     metadata,
			StateEntries: stateByContract[addr],
		})
	}

	return genState, nil
}
