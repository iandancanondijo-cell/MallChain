package keeper

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strconv"

	"cosmossdk.io/collections"
	corestore "cosmossdk.io/core/store"
	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"

	"marketplace/x/wasm/types"
	wasmbridgetypes "marketplace/x/wasmbridge/types"
)

type Keeper struct {
	storeService corestore.KVStoreService
	cdc          codec.Codec

	Schema         collections.Schema
	ContractCode   collections.Map[uint64, []byte]
	ContractCodeID collections.Sequence
	CodeHash       collections.Map[string, uint64]
	Contracts      collections.Map[string, []byte]
	ContractSeq    collections.Sequence
	ContractState  collections.Map[collections.Pair[string, string], []byte]
	Params         collections.Item[[]byte]

	wasmbridgeKeeper types.WasmBridgeKeeper
	wasmVM           *WasmVM
	authority        string
}

type ContractMetadata struct {
	CodeID  uint64 `json:"code_id"`
	Creator string `json:"creator"`
	Label   string `json:"label"`
	InitMsg []byte `json:"init_msg"`
	Admin   string `json:"admin,omitempty"`
	Version string `json:"version,omitempty"`
}

const (
	DefaultGasLimit = uint64(100000)
)

func NewKeeper(
	storeService corestore.KVStoreService,
	cdc codec.Codec,
	wasmbridgeKeeper types.WasmBridgeKeeper,
	authority string,
) (Keeper, error) {
	sb := collections.NewSchemaBuilder(storeService)

	k := Keeper{
		storeService:     storeService,
		cdc:              cdc,
		ContractCode:     collections.NewMap(sb, []byte("code/"), "contractCode", collections.Uint64Key, collections.BytesValue),
		ContractCodeID:   collections.NewSequence(sb, []byte("codeSeq/"), "contractCodeID"),
		CodeHash:         collections.NewMap(sb, []byte("codeHash/"), "codeHash", collections.StringKey, collections.Uint64Value),
		Contracts:        collections.NewMap(sb, []byte("contract/"), "contracts", collections.StringKey, collections.BytesValue),
		ContractSeq:      collections.NewSequence(sb, []byte("contractSeq/"), "contractSeq"),
		ContractState:    collections.NewMap(sb, []byte("contractState/"), "contractState", collections.PairKeyCodec(collections.StringKey, collections.StringKey), collections.BytesValue),
		Params:           collections.NewItem(sb, []byte("params/"), "params", collections.BytesValue),
		wasmbridgeKeeper: wasmbridgeKeeper,
		authority:        authority,
	}

	schema, err := sb.Build()
	if err != nil {
		return Keeper{}, err
	}
	k.Schema = schema

	return k, nil
}

// getWasmVM lazily initializes the WASM VM on first use
func (k *Keeper) getWasmVM(ctx context.Context) *WasmVM {
	if k.wasmVM == nil {
		k.wasmVM = NewWasmVM(ctx)
		k.wasmVM.keeper = k
	}
	return k.wasmVM
}

func (k Keeper) StoreCode(ctx context.Context, wasmCode []byte) (uint64, error) {
	if len(wasmCode) == 0 {
		return 0, types.ErrInvalidRequest.Wrap("contract code is empty")
	}

	params, err := k.GetParams(ctx)
	if err != nil {
		return 0, types.ErrInvalidRequest.Wrap(err.Error())
	}
	if err := types.ValidateWasmBinary(wasmCode, params.MaxCodeSizeBytes); err != nil {
		return 0, types.ErrInvalidRequest.Wrap(err.Error())
	}

	hash := sha256.Sum256(wasmCode)
	hashKey := hex.EncodeToString(hash[:])

	if existingID, err := k.CodeHash.Get(ctx, hashKey); err == nil {
		return existingID, types.ErrDuplicateCode.Wrapf("code already stored under id %d", existingID)
	}

	codeID, err := k.ContractCodeID.Next(ctx)
	if err != nil {
		return 0, err
	}

	if codeID == 0 {
		codeID = 1
		if err := k.ContractCodeID.Set(ctx, 2); err != nil {
			return 0, err
		}
	}

	if err := k.ContractCode.Set(ctx, codeID, wasmCode); err != nil {
		return 0, err
	}

	if err := k.CodeHash.Set(ctx, hashKey, codeID); err != nil {
		return 0, err
	}

	return codeID, nil
}

func (k Keeper) GetCode(ctx context.Context, codeID uint64) ([]byte, error) {
	code, err := k.ContractCode.Get(ctx, codeID)
	if err != nil {
		return nil, types.ErrCodeNotFound.Wrap(err.Error())
	}
	return code, nil
}

func (k Keeper) InstantiateContract(ctx context.Context, sender string, codeID uint64, label string, initMsg []byte) (string, error) {
	wasmCode, err := k.GetCode(ctx, codeID)
	if err != nil {
		return "", types.ErrCodeNotFound.Wrap("code not found")
	}

	contractAddr, err := k.GenerateContractAddress(ctx, sender)
	if err != nil {
		return "", err
	}

	contract := ContractMetadata{
		CodeID:  codeID,
		Creator: sender,
		Label:   label,
		InitMsg: initMsg,
		Admin:   sender,
		Version: "1.0.0",
	}
	recordBz, err := json.Marshal(contract)
	if err != nil {
		return "", err
	}

	if err := k.Contracts.Set(ctx, contractAddr, recordBz); err != nil {
		return "", err
	}

	// Set contract admin in state for permission checks
	k.SetContractState(ctx, contractAddr, "admin", []byte(sender))

	// Initialize WASM contract
	vm := k.getWasmVM(ctx)
	gasCfg, err := k.GetGasConfig(ctx)
	if err != nil {
		return "", fmt.Errorf("failed to get gas config: %w", err)
	}
	_, gasUsed, err := vm.InitializeWASM(ctx, wasmCode, initMsg, contractAddr, sender, gasCfg.DefaultGasLimit, gasCfg.InstantiateCost)
	if err != nil {
		return "", fmt.Errorf("failed to initialize WASM contract: %w", err)
	}

	// Emit instantiation event
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	// The gas the guest actually burned belongs on the tx gas meter as well as
	// inside the VM's own cap — executeWASMRaw does this; without it a
	// contract whose _instantiate spends its full DefaultGasLimit would be
	// billed nothing beyond the tx's flat gas, so instantiation is the
	// cheapest way to burn node CPU per transaction.
	if err := k.consumeSDKGas(sdkCtx, gasUsed, "wasm instantiate"); err != nil {
		return "", err
	}

	sdkCtx.EventManager().EmitEvent(
		sdk.NewEvent(
			types.EventTypeInstantiate,
			sdk.NewAttribute("contract_address", contractAddr),
			sdk.NewAttribute("code_id", strconv.FormatUint(codeID, 10)),
			sdk.NewAttribute("label", label),
		),
	)

	return contractAddr, nil
}

func (k Keeper) GenerateContractAddress(ctx context.Context, sender string) (string, error) {
	seq, err := k.ContractSeq.Next(ctx)
	if err != nil {
		return "", err
	}

	senderAddr, err := sdk.AccAddressFromBech32(sender)
	if err != nil {
		return "", err
	}

	h := sha256.New()
	h.Write([]byte("mallchain/wasm"))
	h.Write(senderAddr)
	seqBytes := make([]byte, 8)
	binary.BigEndian.PutUint64(seqBytes, seq)
	h.Write(seqBytes)

	hash := h.Sum(nil)
	return sdk.AccAddress(hash[:20]).String(), nil
}

func (k Keeper) GetContract(ctx context.Context, contractAddr string) (*ContractMetadata, error) {
	bz, err := k.Contracts.Get(ctx, contractAddr)
	if err != nil {
		return nil, types.ErrCodeNotFound.Wrap("contract not found")
	}

	var contract ContractMetadata
	if err := json.Unmarshal(bz, &contract); err != nil {
		return nil, err
	}
	return &contract, nil
}

func (k Keeper) SetContractState(ctx context.Context, contractAddr string, key string, value []byte) error {
	return k.ContractState.Set(ctx, collections.Join(contractAddr, key), value)
}

func (k Keeper) GetContractState(ctx context.Context, contractAddr string, key string) ([]byte, error) {
	bz, err := k.ContractState.Get(ctx, collections.Join(contractAddr, key))
	if err != nil {
		return nil, nil
	}
	return bz, nil
}

// isContractAdmin checks if sender is admin of the contract
func (k Keeper) isContractAdmin(ctx context.Context, contractAddr, sender string) bool {
	admin, err := k.GetContractState(ctx, contractAddr, "admin")
	if err != nil {
		return false
	}
	return string(admin) == sender
}

// AuthorizeAction decides which actions on a contract may be attempted at all.
// The admin and the creator may do anything; the three actions the module
// implements — transfer, approve and wasm_execute — are open to any account,
// because the authority for those lives in x/wasmbridge and in the contract
// rather than here. Anything else is refused, so a new action added to
// ExecuteContract starts out owner-only until it is deliberately opened up.
func (k Keeper) AuthorizeAction(ctx context.Context, contractAddr, sender string, action string) error {
	contract, err := k.GetContract(ctx, contractAddr)
	if err != nil {
		return err
	}

	// Admin can execute any action
	if k.isContractAdmin(ctx, contractAddr, sender) {
		return nil
	}

	// Creator can execute any action
	if contract.Creator == sender {
		return nil
	}

	// For mgp20 actions, sender only needs to be valid (token-level auth).
	//
	// wasm_execute belongs with them, and its absence here was the reason the
	// advertised contract surface could not be used: only a contract's creator
	// could call it, so nobody could tip a jar they did not deploy, a jar whose
	// owner is a different account could never be managed by that owner, and
	// every "anyone may call this contract" flow was unreachable regardless of
	// what the contract allowed.
	//
	// Keeping this closed does not protect funds — x/wasmbridge does. A host
	// call can only ever move value for the contract: mgp20_transfer and
	// mgp20_approve draw on the contract's own balance and allowance, and
	// mgp20_transfer_from runs with the contract as the spender, so it needs an
	// allowance the owner granted to that contract. The caller's identity reaches
	// the contract through get_sender, which is what a contract's own checks are
	// built on. A stranger can spend gas; a stranger cannot spend somebody
	// else's MLCNS.
	if action == "transfer" || action == "approve" || action == "wasm_execute" {
		return nil
	}

	return types.ErrUnauthorized.Wrap("sender not authorized for action")
}

func (k Keeper) ExecuteContract(ctx context.Context, sender string, contractAddr string, msg []byte) (string, error) {
	contract, err := k.GetContract(ctx, contractAddr)
	if err != nil {
		return "", types.ErrCodeNotFound.Wrap("contract not found")
	}

	sdkCtx := sdk.UnwrapSDKContext(ctx)

	var actionMsg map[string]interface{}
	if err := json.Unmarshal(msg, &actionMsg); err != nil {
		return "", err
	}

	action, ok := actionMsg["action"].(string)
	if !ok {
		return "", types.ErrInvalidRequest.Wrap("missing action field")
	}

	// Authorization check
	if err := k.AuthorizeAction(ctx, contractAddr, sender, action); err != nil {
		return "", err
	}

	// Gas accounting
	gasCfg, _ := k.GetGasConfig(ctx)
	gasLimit := gasCfg.DefaultGasLimit
	if gl, ok := actionMsg["gas_limit"].(float64); ok {
		gasLimit = uint64(gl)
	}
	if gasLimit > gasCfg.DefaultGasLimit {
		gasLimit = gasCfg.DefaultGasLimit
	}

	// Store execution in contract state
	if err := k.setExecutionResult(ctx, contractAddr, "last_action", action); err != nil {
		return "", fmt.Errorf("failed to store execution result: %w", err)
	}

	switch action {
	case "transfer":
		result, err := k.executeTransfer(ctx, sender, actionMsg)
		if err != nil {
			return "", err
		}
		k.emitContractEvent(sdkCtx, contractAddr, "transfer", actionMsg)
		return result, nil
	case "approve":
		result, err := k.executeApprove(ctx, sender, actionMsg)
		if err != nil {
			return "", err
		}
		k.emitContractEvent(sdkCtx, contractAddr, "approve", actionMsg)
		return result, nil
	case "wasm_execute":
		return k.executeWASMRaw(ctx, sdkCtx, contract, contractAddr, sender, msg, gasLimit, gasCfg)
	default:
		return "", types.ErrContractFailed.Wrap("unknown action")
	}
}

func (k Keeper) setExecutionResult(ctx context.Context, contractAddr, key, value string) error {
	resultBz := []byte(value)
	if err := k.SetContractState(ctx, contractAddr, key, resultBz); err != nil {
		return fmt.Errorf("failed to set execution result for contract %s: %w", contractAddr, err)
	}
	return nil
}

func (k Keeper) emitContractEvent(sdkCtx sdk.Context, contractAddr, action string, msg map[string]interface{}) {
	attrs := []sdk.Attribute{sdk.NewAttribute("contract", contractAddr)}

	if to, ok := msg["to"].(string); ok {
		attrs = append(attrs, sdk.NewAttribute("to", to))
	}
	if spender, ok := msg["spender"].(string); ok {
		attrs = append(attrs, sdk.NewAttribute("spender", spender))
	}
	if amount, ok := msg["amount"].(float64); ok {
		attrs = append(attrs, sdk.NewAttribute("amount", strconv.FormatFloat(amount, 'f', 0, 64)))
	}

	ev := sdk.NewEvent("wasm_"+action, attrs...)
	sdkCtx.EventManager().EmitEvent(ev)
}

// executeWASMRaw executes raw WASM bytecode when VM is available
func (k Keeper) executeWASMRaw(ctx context.Context, sdkCtx sdk.Context, contract *ContractMetadata, contractAddr, sender string, msg []byte, gasLimit uint64, gasCfg types.GasConfig) (string, error) {
	wasmCode, err := k.GetCode(ctx, contract.CodeID)
	if err != nil {
		return "", err
	}

	vm := k.getWasmVM(ctx)
	// C: this used to pass contract.Creator as the contract's own address
	// (ContractMetadata has no address field of its own — it's only ever
	// the map key in k.Contracts) — every db_read/db_write host call would
	// silently namespace state under the CREATOR's address instead of the
	// actual contract's, invisible in a single self-consistent
	// write-then-read but real corruption the moment two different
	// contracts share a creator, or state is inspected from outside the
	// same execution (a live test of the host storage round-trip caught
	// this immediately). sender is the real message caller, also
	// previously hardcoded to contract.Creator regardless of who actually
	// sent the execute message.
	result, gasUsed, err := vm.ExecuteWASM(ctx, wasmCode, msg, contractAddr, sender, gasLimit, gasCfg.ExecuteBaseCost, gasCfg.ExecuteExportCost)
	if err != nil {
		return "", err
	}

	if err := k.consumeSDKGas(sdkCtx, gasUsed, "wasm execute"); err != nil {
		return "", err
	}

	sdkCtx.EventManager().EmitEvent(
		sdk.NewEvent(
			types.EventTypeExecute,
			sdk.NewAttribute("contract_code_id", strconv.FormatUint(contract.CodeID, 10)),
			sdk.NewAttribute("result", string(result)),
			sdk.NewAttribute("gas_used", strconv.FormatUint(gasUsed, 10)),
		),
	)

	return string(result), nil
}

func (k Keeper) executeTransfer(ctx context.Context, sender string, actionMsg map[string]interface{}) (string, error) {
	to, ok := actionMsg["to"].(string)
	if !ok || to == "" {
		return "", types.ErrInvalidRequest.Wrap("missing or invalid 'to' field")
	}
	amountFloat, ok := actionMsg["amount"].(float64)
	if !ok || amountFloat <= 0 {
		return "", types.ErrInvalidRequest.Wrap("missing or invalid 'amount' field")
	}
	amount := uint64(amountFloat)

	transferMsg := wasmbridgetypes.MGP20TransferMsg{
		From:   sender,
		To:     to,
		Amount: amount,
	}

	if err := k.wasmbridgeKeeper.HandleTransfer(ctx, transferMsg); err != nil {
		return "", err
	}
	return "transfer_executed", nil
}

func (k Keeper) executeApprove(ctx context.Context, sender string, actionMsg map[string]interface{}) (string, error) {
	spender, ok := actionMsg["spender"].(string)
	if !ok || spender == "" {
		return "", types.ErrInvalidRequest.Wrap("missing or invalid 'spender' field")
	}
	amountFloat, ok := actionMsg["amount"].(float64)
	if !ok || amountFloat <= 0 {
		return "", types.ErrInvalidRequest.Wrap("missing or invalid 'amount' field")
	}
	amount := uint64(amountFloat)

	approveMsg := wasmbridgetypes.MGP20ApproveMsg{
		Owner:   sender,
		Spender: spender,
		Amount:  amount,
	}

	if err := k.wasmbridgeKeeper.HandleApprove(ctx, approveMsg); err != nil {
		return "", err
	}
	return "approve_executed", nil
}

func (k Keeper) QueryContract(ctx context.Context, contractAddr string, query []byte) ([]byte, error) {
	_, err := k.GetContract(ctx, contractAddr)
	if err != nil {
		return nil, types.ErrCodeNotFound.Wrap("contract not found")
	}

	var queryMsg map[string]interface{}
	if err := json.Unmarshal(query, &queryMsg); err != nil {
		return nil, err
	}

	switch queryMsg["query"] {
	case "balance":
		return k.queryBalance(ctx, queryMsg)
	case "owner":
		return k.queryOwner(ctx, contractAddr)
	case "wasm_query":
		return k.queryWASMRaw(ctx, contractAddr, queryMsg)
	default:
		return nil, types.ErrContractFailed.Wrap("unknown query")
	}
}

// queryWASMRaw queries raw WASM contract state when VM is available
func (k Keeper) queryWASMRaw(ctx context.Context, contractAddr string, queryMsg map[string]interface{}) ([]byte, error) {
	contract, err := k.GetContract(ctx, contractAddr)
	if err != nil {
		return nil, err
	}

	wasmCode, err := k.GetCode(ctx, contract.CodeID)
	if err != nil {
		return nil, err
	}

	queryBytes, _ := json.Marshal(queryMsg)
	gasCfg, _ := k.GetGasConfig(ctx)
	vm := k.getWasmVM(ctx)
	// Queries are unauthenticated in Cosmos SDK (no tx signer) — sender is
	// empty. The msg_server layer is what keeps this path read-only in
	// practice; the ABI itself can't distinguish a query call from an
	// execute call (see WasmVM's QueryWASM doc comment).
	result, _, err := vm.QueryWASM(ctx, wasmCode, queryBytes, contractAddr, "", gasCfg.DefaultGasLimit, gasCfg.QueryCost)
	if err != nil {
		return nil, err
	}

	return result, nil
}

func (k Keeper) queryBalance(ctx context.Context, queryMsg map[string]interface{}) ([]byte, error) {
	address, _ := queryMsg["address"].(string)

	balance, err := k.wasmbridgeKeeper.QueryBalance(ctx, address)
	if err != nil {
		return nil, err
	}

	return []byte(`{"balance": ` + strconv.FormatUint(balance, 10) + `}`), nil
}

func (k Keeper) queryOwner(ctx context.Context, contractAddr string) ([]byte, error) {
	contract, err := k.GetContract(ctx, contractAddr)
	if err != nil {
		return nil, err
	}
	return []byte(`{"owner": "` + contract.Creator + `"}`), nil
}

// GetAllContracts returns all contracts for explorer
func (k Keeper) GetAllContracts(ctx context.Context) ([]string, error) {
	var contracts []string
	iter, err := k.Contracts.Iterate(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer iter.Close()

	for ; iter.Valid(); iter.Next() {
		addr, _ := iter.Key()
		contracts = append(contracts, addr)
	}
	return contracts, nil
}
