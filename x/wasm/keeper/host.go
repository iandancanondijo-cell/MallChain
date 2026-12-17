package keeper

import (
	"context"
	"fmt"
	"strings"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"

	wasmbridgetypes "marketplace/x/wasmbridge/types"
)

// ContractHostEnvironment provides chain interactions for WASM contracts
type ContractHostEnvironment struct {
	Ctx          context.Context
	ContractAddr string
	Sender       string
	Keeper       *Keeper
	// ReadOnly, when true, causes every state-mutating host function
	// (db_write, storage_set, transfer, mgp20_transfer, mgp20_approve,
	// mgp20_transfer_from) to be refused instead of writing. This is set for
	// query executions so a malicious or buggy contract can't mutate chain
	// state through a code path that is supposed to be read-only.
	//
	// The refusal happens in ONE place — buildHostModule wraps every entry in
	// hostABI() whose Mutates flag is set — rather than relying on each host
	// function remembering to check. The per-method checks below are kept as
	// defence in depth for callers that use ContractHostEnvironment directly
	// instead of through the WASM boundary.
	ReadOnly bool
}

// GetSender returns the transaction sender
func (h *ContractHostEnvironment) GetSender() string {
	return h.Sender
}

// GetContractAddress returns the contract address
func (h *ContractHostEnvironment) GetContractAddress() string {
	return h.ContractAddr
}

// StorageGet reads from contract state
func (h *ContractHostEnvironment) StorageGet(key string) ([]byte, error) {
	return h.Keeper.GetContractState(h.Ctx, h.ContractAddr, key)
}

// StorageSet writes to contract state. Returns an error if the host
// environment is in read-only mode (query execution).
func (h *ContractHostEnvironment) StorageSet(key string, value []byte) error {
	if h.ReadOnly {
		return fmt.Errorf("db_write forbidden: query execution is read-only")
	}
	return h.Keeper.SetContractState(h.Ctx, h.ContractAddr, key, value)
}

// Mgp20Transfer transfers tokens the contract itself holds. Returns an error
// if the host environment is in read-only mode (query execution).
//
// From is always the contract address, never the transaction sender: a
// contract may only move value it owns. Pulling a user's funds instead
// requires an allowance that user granted to this contract, which is what
// Mgp20TransferFrom exercises through x/mlcoin.
func (h *ContractHostEnvironment) Mgp20Transfer(to string, amount uint64) error {
	if h.ReadOnly {
		return fmt.Errorf("transfer forbidden: query execution is read-only")
	}
	transferMsg := wasmbridgetypes.MGP20TransferMsg{
		From:   h.ContractAddr,
		To:     to,
		Amount: amount,
	}
	return h.Keeper.wasmbridgeKeeper.HandleTransfer(h.Ctx, transferMsg)
}

// Mgp20QueryBalance queries token balance
func (h *ContractHostEnvironment) Mgp20QueryBalance(address string) (uint64, error) {
	return h.Keeper.wasmbridgeKeeper.QueryBalance(h.Ctx, address)
}

// Mgp20Approve grants `spender` permission to pull `amount` out of this
// contract's own balance. The owner is deliberately not a contract-supplied
// argument: a contract can only ever approve against funds it holds, so a
// malicious contract cannot mint an allowance over someone else's wallet.
func (h *ContractHostEnvironment) Mgp20Approve(spender string, amount uint64) error {
	if h.ReadOnly {
		return fmt.Errorf("approve forbidden: query execution is read-only")
	}
	approveMsg := wasmbridgetypes.MGP20ApproveMsg{
		Owner:   h.ContractAddr,
		Spender: spender,
		Amount:  amount,
	}
	return h.Keeper.wasmbridgeKeeper.HandleApprove(h.Ctx, approveMsg)
}

// Mgp20TransferFrom pulls `amount` from `owner` and pays it to `to`, acting as
// this contract. Spender is forced to the contract address, so the only way
// this moves value is if `owner` previously approved this contract — through
// x/mlcoin's MsgApprove, or through mgp20_approve from another contract. The
// x/mlcoin keeper is what checks and decrements the allowance; this layer
// never touches balances directly.
func (h *ContractHostEnvironment) Mgp20TransferFrom(owner, to string, amount uint64) error {
	if h.ReadOnly {
		return fmt.Errorf("transfer_from forbidden: query execution is read-only")
	}
	msg := wasmbridgetypes.MGP20TransferFromMsg{
		Owner:     owner,
		Spender:   h.ContractAddr,
		Recipient: to,
		Amount:    amount,
	}
	return h.Keeper.wasmbridgeKeeper.HandleTransferFrom(h.Ctx, msg)
}

// Mgp20Allowance reports how much this contract may still pull from `owner`.
// The spender is the contract itself rather than a contract-supplied argument:
// a contract has no business reading allowances it is not a party to.
func (h *ContractHostEnvironment) Mgp20Allowance(owner string) (uint64, error) {
	return h.Keeper.wasmbridgeKeeper.QueryAllowance(h.Ctx, owner, h.ContractAddr)
}

// HostABI is the machine-readable description of the contract interface. It is
// derived from hostABI() below — the same table buildHostModule registers — so
// the published description and the imports a contract can actually link
// against cannot drift apart again. (They had: this type used to be a
// hand-maintained list naming mgp20_transfer / mgp20_balance / storage_get /
// storage_set, none of which were ever registered, while the real exports went
// by transfer / get_balance / db_read / db_write.)
type HostABI struct {
	Functions map[string]FunctionSpec
}

type FunctionSpec struct {
	Name    string
	Params  []string
	Results []string
	// Mutates is true when the function changes chain state, which means the
	// host refuses it during a query execution.
	Mutates bool
	// Summary is what the function is for, in the form developer docs and the
	// in-app contract inspector show.
	Summary string
}

// ValueTypeWasmName renders a wazero value type the way contract authors write
// it (i32 / i64 / …), so HostABI and error strings agree with the WebAssembly
// text format.
func ValueTypeWasmName(t api.ValueType) string {
	switch t {
	case api.ValueTypeI32:
		return "i32"
	case api.ValueTypeI64:
		return "i64"
	case api.ValueTypeF32:
		return "f32"
	case api.ValueTypeF64:
		return "f64"
	case api.ValueTypeExternref:
		return "externref"
	default:
		return fmt.Sprintf("0x%x", uint8(t))
	}
}

// hostFunction is one entry of the contract-visible "env" module: its real
// WebAssembly signature plus the Go implementation. Every name a contract can
// import lives here and nowhere else.
type hostFunction struct {
	Name        string
	Params      []api.ValueType
	Results     []api.ValueType
	ParamNames  []string
	ResultNames []string
	Mutates     bool
	Summary     string
	Bind        func(*ContractHostEnvironment) api.GoModuleFunc
}

// Status codes shared by every host function that reports a result code.
const (
	hostStatusOK    uint64 = 0
	hostStatusError uint64 = 1
)

// hostABI is the single source of truth for the contract interface.
//
// Two naming families exist on purpose:
//   - the short names (db_read, db_write, get_balance, transfer) are what the
//     first contracts and the existing fixtures import, and they stay
//     registered so those modules keep linking;
//   - the descriptive names (storage_get, storage_set, mgp20_balance,
//     mgp20_transfer, mgp20_approve, mgp20_transfer_from, mgp20_allowance) are
//     what the published ABI has always documented, and are the ones new
//     contracts should target.
//
// Where a documented name and a legacy name cover the same operation with the
// same signature they share one implementation, declared once as a local
// binder below. storage_set is the exception: it reports a status code, while
// the legacy db_write returns nothing.
func hostABI() []hostFunction {
	i32, i64 := api.ValueTypeI32, api.ValueTypeI64

	// readRegion is the shared implementation behind db_read / storage_get:
	// resolve a (ptr,len) key, then hand the stored bytes back as a
	// length-prefixed region allocated inside the contract's own memory.
	readRegion := func(h *ContractHostEnvironment) api.GoModuleFunc {
		return func(ctx context.Context, mod api.Module, stack []uint64) {
			keyPtr, keyLen := uint32(stack[0]), uint32(stack[1])
			key, ok := mod.Memory().Read(keyPtr, keyLen)
			if !ok {
				stack[0] = 0
				return
			}
			val, err := h.StorageGet(string(key))
			if err != nil || val == nil {
				stack[0] = 0
				return
			}
			ptr, err := writeRegion(ctx, mod, val)
			if err != nil {
				stack[0] = 0
				return
			}
			stack[0] = uint64(ptr)
		}
	}

	// balance is the shared implementation behind get_balance / mgp20_balance.
	balance := func(h *ContractHostEnvironment) api.GoModuleFunc {
		return func(_ context.Context, mod api.Module, stack []uint64) {
			addrPtr, addrLen := uint32(stack[0]), uint32(stack[1])
			addr, ok := mod.Memory().Read(addrPtr, addrLen)
			if !ok {
				stack[0] = 0
				return
			}
			got, err := h.Mgp20QueryBalance(string(addr))
			if err != nil {
				stack[0] = 0
				return
			}
			stack[0] = got
		}
	}

	// pay is the shared implementation behind transfer / mgp20_transfer.
	pay := func(h *ContractHostEnvironment) api.GoModuleFunc {
		return func(_ context.Context, mod api.Module, stack []uint64) {
			toPtr, toLen := uint32(stack[0]), uint32(stack[1])
			amount := stack[2]
			to, ok := mod.Memory().Read(toPtr, toLen)
			if !ok {
				stack[0] = hostStatusError
				return
			}
			if err := h.Mgp20Transfer(string(to), amount); err != nil {
				stack[0] = hostStatusError
				return
			}
			stack[0] = hostStatusOK
		}
	}

	// selfRegion hands back a string that belongs to this execution (the
	// sender, the contract's own address) as a region allocated by the
	// contract itself — the same convention db_read uses for results.
	selfRegion := func(get func(*ContractHostEnvironment) string) func(*ContractHostEnvironment) api.GoModuleFunc {
		return func(h *ContractHostEnvironment) api.GoModuleFunc {
			return func(ctx context.Context, mod api.Module, stack []uint64) {
				ptr, err := writeRegion(ctx, mod, []byte(get(h)))
				if err != nil {
					stack[0] = 0
					return
				}
				stack[0] = uint64(ptr)
			}
		}
	}

	return []hostFunction{
		{
			Name: "db_read", Params: []api.ValueType{i32, i32}, Results: []api.ValueType{i32},
			ParamNames: []string{"key_ptr", "key_len"}, ResultNames: []string{"region_ptr"},
			Summary: "Read this contract's state under key; returns a length-prefixed region, 0 when unset.",
			Bind:    readRegion,
		},
		{
			Name: "storage_get", Params: []api.ValueType{i32, i32}, Results: []api.ValueType{i32},
			ParamNames: []string{"key_ptr", "key_len"}, ResultNames: []string{"region_ptr"},
			Summary: "Alias of db_read.",
			Bind:    readRegion,
		},
		{
			Name: "db_write", Params: []api.ValueType{i32, i32, i32, i32},
			ParamNames: []string{"key_ptr", "key_len", "val_ptr", "val_len"},
			Mutates:    true,
			Summary:    "Write this contract's state. Legacy form, reports nothing — prefer storage_set.",
			Bind: func(h *ContractHostEnvironment) api.GoModuleFunc {
				return func(_ context.Context, mod api.Module, stack []uint64) {
					keyPtr, keyLen := uint32(stack[0]), uint32(stack[1])
					valPtr, valLen := uint32(stack[2]), uint32(stack[3])
					key, ok := mod.Memory().Read(keyPtr, keyLen)
					if !ok {
						return
					}
					val, ok := mod.Memory().Read(valPtr, valLen)
					if !ok {
						return
					}
					_ = h.StorageSet(string(key), append([]byte(nil), val...))
				}
			},
		},
		{
			Name: "storage_set", Params: []api.ValueType{i32, i32, i32, i32}, Results: []api.ValueType{i32},
			ParamNames: []string{"key_ptr", "key_len", "val_ptr", "val_len"}, ResultNames: []string{"status"},
			Mutates: true,
			Summary: "Write this contract's state; 0 = stored, 1 = refused (bad pointers, or a read-only query).",
			Bind: func(h *ContractHostEnvironment) api.GoModuleFunc {
				return func(_ context.Context, mod api.Module, stack []uint64) {
					keyPtr, keyLen := uint32(stack[0]), uint32(stack[1])
					valPtr, valLen := uint32(stack[2]), uint32(stack[3])
					key, ok := mod.Memory().Read(keyPtr, keyLen)
					if !ok {
						stack[0] = hostStatusError
						return
					}
					val, ok := mod.Memory().Read(valPtr, valLen)
					if !ok {
						stack[0] = hostStatusError
						return
					}
					if err := h.StorageSet(string(key), append([]byte(nil), val...)); err != nil {
						stack[0] = hostStatusError
						return
					}
					stack[0] = hostStatusOK
				}
			},
		},
		{
			Name: "get_balance", Params: []api.ValueType{i32, i32}, Results: []api.ValueType{i64},
			ParamNames: []string{"addr_ptr", "addr_len"}, ResultNames: []string{"balance"},
			Summary: "MGP-20 (MLCNS) balance of an address; 0 also means unreadable or unparsable.",
			Bind:    balance,
		},
		{
			Name: "mgp20_balance", Params: []api.ValueType{i32, i32}, Results: []api.ValueType{i64},
			ParamNames: []string{"address_ptr", "address_len"}, ResultNames: []string{"balance"},
			Summary: "Alias of get_balance.",
			Bind:    balance,
		},
		{
			Name: "transfer", Params: []api.ValueType{i32, i32, i64}, Results: []api.ValueType{i32},
			ParamNames: []string{"to_ptr", "to_len", "amount"}, ResultNames: []string{"status"},
			Mutates: true,
			Summary: "Pay MGP-20 from the contract's own balance; 0 = sent, 1 = refused.",
			Bind:    pay,
		},
		{
			Name: "mgp20_transfer", Params: []api.ValueType{i32, i32, i64}, Results: []api.ValueType{i32},
			ParamNames: []string{"to_ptr", "to_len", "amount"}, ResultNames: []string{"status"},
			Mutates: true,
			Summary: "Alias of transfer.",
			Bind:    pay,
		},
		{
			Name: "mgp20_approve", Params: []api.ValueType{i32, i32, i64}, Results: []api.ValueType{i32},
			ParamNames: []string{"spender_ptr", "spender_len", "amount"}, ResultNames: []string{"status"},
			Mutates: true,
			Summary: "Let spender pull up to amount from the contract's own balance; 0 = set, 1 = refused.",
			Bind: func(h *ContractHostEnvironment) api.GoModuleFunc {
				return func(_ context.Context, mod api.Module, stack []uint64) {
					spenderPtr, spenderLen := uint32(stack[0]), uint32(stack[1])
					amount := stack[2]
					spender, ok := mod.Memory().Read(spenderPtr, spenderLen)
					if !ok {
						stack[0] = hostStatusError
						return
					}
					if err := h.Mgp20Approve(string(spender), amount); err != nil {
						stack[0] = hostStatusError
						return
					}
					stack[0] = hostStatusOK
				}
			},
		},
		{
			Name: "mgp20_transfer_from", Params: []api.ValueType{i32, i32, i32, i32, i64}, Results: []api.ValueType{i32},
			ParamNames: []string{"owner_ptr", "owner_len", "to_ptr", "to_len", "amount"}, ResultNames: []string{"status"},
			Mutates: true,
			Summary: "Pull up to amount from owner's allowance to this contract and pay it to `to`; 1 when no allowance covers it.",
			Bind: func(h *ContractHostEnvironment) api.GoModuleFunc {
				return func(_ context.Context, mod api.Module, stack []uint64) {
					ownerPtr, ownerLen := uint32(stack[0]), uint32(stack[1])
					toPtr, toLen := uint32(stack[2]), uint32(stack[3])
					amount := stack[4]
					owner, ok := mod.Memory().Read(ownerPtr, ownerLen)
					if !ok {
						stack[0] = hostStatusError
						return
					}
					to, ok := mod.Memory().Read(toPtr, toLen)
					if !ok {
						stack[0] = hostStatusError
						return
					}
					if err := h.Mgp20TransferFrom(string(owner), string(to), amount); err != nil {
						stack[0] = hostStatusError
						return
					}
					stack[0] = hostStatusOK
				}
			},
		},
		{
			Name: "mgp20_allowance", Params: []api.ValueType{i32, i32}, Results: []api.ValueType{i64},
			ParamNames: []string{"owner_ptr", "owner_len"}, ResultNames: []string{"allowance"},
			Summary: "How much owner has approved this contract to pull; 0 also means unreadable.",
			Bind: func(h *ContractHostEnvironment) api.GoModuleFunc {
				return func(_ context.Context, mod api.Module, stack []uint64) {
					ownerPtr, ownerLen := uint32(stack[0]), uint32(stack[1])
					owner, ok := mod.Memory().Read(ownerPtr, ownerLen)
					if !ok {
						stack[0] = 0
						return
					}
					allowance, err := h.Mgp20Allowance(string(owner))
					if err != nil {
						stack[0] = 0
						return
					}
					stack[0] = allowance
				}
			},
		},
		{
			Name: "get_sender", Results: []api.ValueType{i32},
			ResultNames: []string{"region_ptr"},
			Summary:     "Bech32 address of whoever signed the transaction driving this call, as a length-prefixed region.",
			Bind:        selfRegion(func(h *ContractHostEnvironment) string { return h.GetSender() }),
		},
		{
			Name: "get_contract_address", Results: []api.ValueType{i32},
			ResultNames: []string{"region_ptr"},
			Summary:     "This contract's own bech32 address, as a length-prefixed region.",
			Bind:        selfRegion(func(h *ContractHostEnvironment) string { return h.GetContractAddress() }),
		},
	}
}

// DefaultHostABI returns the contract interface as a plain description, built
// from the table that is actually registered.
func DefaultHostABI() *HostABI {
	table := hostABI()
	functions := make(map[string]FunctionSpec, len(table))
	for _, f := range table {
		functions[f.Name] = FunctionSpec{
			Name:    f.Name,
			Params:  namedTypes(f.Params, f.ParamNames),
			Results: namedTypes(f.Results, f.ResultNames),
			Mutates: f.Mutates,
			Summary: f.Summary,
		}
	}
	return &HostABI{Functions: functions}
}

// HostFunctionSignature looks one entry up by name.
func HostFunctionSignature(name string) (string, bool) {
	for _, f := range hostABI() {
		if f.Name == name {
			return signatureText(f), true
		}
	}
	return "", false
}

// HostFunctionSignatures maps every importable "env" function name to its
// signature, in the same shape developer docs and the in-app contract inspector
// show. host_abi_test.go asserts the inspector's copy of the list
// (mallchain-os-v14/src/services/wasmInspect.ts) still matches this map, so
// what a developer is checked against upload time is what the runtime
// registers.
func HostFunctionSignatures() map[string]string {
	out := make(map[string]string)
	for _, f := range hostABI() {
		out[f.Name] = signatureText(f)
	}
	return out
}

// signatureText renders one entry as WebAssembly text format would, e.g.
// "(i32, i32) -> i32". A function with no results reads as "-> void" rather than
// "-> ", which matters for db_write: a caller that gets nothing back has no way
// to learn the write was refused, and that is precisely why storage_set exists.
func signatureText(f hostFunction) string {
	params := make([]string, 0, len(f.Params))
	for _, t := range f.Params {
		params = append(params, ValueTypeWasmName(t))
	}
	results := make([]string, 0, len(f.Results))
	for _, t := range f.Results {
		results = append(results, ValueTypeWasmName(t))
	}
	shown := "void"
	if len(results) > 0 {
		shown = strings.Join(results, ", ")
	}
	return fmt.Sprintf("(%s) -> %s", strings.Join(params, ", "), shown)
}

func namedTypes(types []api.ValueType, names []string) []string {
	out := make([]string, 0, len(types))
	for i, t := range types {
		name := fmt.Sprintf("arg%d", i)
		if i < len(names) {
			name = names[i]
		}
		out = append(out, name+":"+ValueTypeWasmName(t))
	}
	return out
}

// NewHostEnvironment creates a contract host environment for WASM
// execution. If readOnly is true, state-mutating host functions (db_write,
// transfer) will return errors instead of writing — used for query
// execution to enforce read-only semantics at the host boundary.
func NewHostEnvironment(ctx context.Context, contractAddr, sender string, keeper *Keeper, readOnly bool) *ContractHostEnvironment {
	return &ContractHostEnvironment{
		Ctx:          ctx,
		ContractAddr: contractAddr,
		Sender:       sender,
		Keeper:       keeper,
		ReadOnly:     readOnly,
	}
}

// buildHostModule registers hostABI() as the real wazero host imports under
// module name "env" — the piece that was previously entirely missing:
// DefaultHostABI() above documented an ABI that nothing ever wired up, so a
// contract importing "env"."db_read" etc. would simply fail to instantiate.
// WithGoModuleFunction (not the simpler WithGoFunction) is used because these
// host functions need direct access to the CALLING module's own linear memory
// (to read key/value/address bytes the contract passed by pointer, and — for
// db_read, get_sender, get_contract_address — to call back into the contract's
// own allocate() export to hand the result back), which only the calling
// module's api.Module gives access to.
//
// Registration is driven entirely by the table, so a name is importable
// exactly when it is documented, with the documented signature. Entries marked
// Mutates are additionally wrapped so a read-only execution refuses them at the
// boundary no matter what the implementation does.
func (h *ContractHostEnvironment) buildHostModule(ctx context.Context, runtime wazero.Runtime) (api.Module, error) {
	builder := runtime.NewHostModuleBuilder("env")

	for _, spec := range hostABI() {
		fn := spec.Bind(h)
		if spec.Mutates {
			// wazero hands a Go module function its parameters in the stack
			// slice, and reads results back out of the FRONT of that same
			// slice (api.GoModuleFunc: "stack[0] = api.EncodeU32(ret)"), which
			// is why every implementation below reads its arguments first and
			// then writes stack[0]. Writing at len(params) instead panics with
			// an index-out-of-range as soon as a function has more parameters
			// than results.
			resultCount := len(spec.Results)
			refused := h.ReadOnly
			guarded := fn
			fn = func(ctx context.Context, mod api.Module, stack []uint64) {
				if refused {
					for i := 0; i < resultCount && i < len(stack); i++ {
						stack[i] = hostStatusError
					}
					return
				}
				guarded(ctx, mod, stack)
			}
		}

		// Export() hands the HostModuleBuilder back, so the names have to be set
		// on the function builder first.
		fb := builder.NewFunctionBuilder().
			WithGoModuleFunction(api.GoModuleFunc(fn), spec.Params, spec.Results)
		if len(spec.ParamNames) == len(spec.Params) {
			fb = fb.WithParameterNames(spec.ParamNames...)
		}
		if len(spec.ResultNames) == len(spec.Results) {
			fb = fb.WithResultNames(spec.ResultNames...)
		}
		fb.Export(spec.Name)
	}

	return builder.Instantiate(ctx)
}
