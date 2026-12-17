package keeper

import (
	"context"
	"os"
	"regexp"
	"sort"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
)

// documentedHostFunctions is the ABI a contract author is told exists. It is
// pinned here on purpose: DefaultHostABI() is generated from the registration
// table, so a test that only compared the two would pass even if the whole
// token surface were deleted from both. Renaming or dropping one of these
// names breaks real contracts, so it has to break this list too.
var documentedHostFunctions = []string{
	"db_read",
	"db_write",
	"get_balance",
	"transfer",
	"storage_get",
	"storage_set",
	"mgp20_balance",
	"mgp20_transfer",
	"mgp20_approve",
	"mgp20_transfer_from",
	"mgp20_allowance",
	"get_sender",
	"get_contract_address",
}

// mutatingHostFunctions is the exact set the read-only wrapper refuses during a
// query execution. Anything added to the table that changes state must appear
// here, otherwise the guard silently does not cover it.
var mutatingHostFunctions = []string{
	"db_write",
	"storage_set",
	"transfer",
	"mgp20_transfer",
	"mgp20_approve",
	"mgp20_transfer_from",
}

// TestRegisteredHostModuleMatchesDocumentedABI is the regression test for the
// defect this module had: the published ABI named mgp20_transfer,
// mgp20_balance, storage_get and storage_set, and buildHostModule registered
// none of them, so a contract written from the documentation could not link.
// Both sides now come from one table — this test asserts the table is what
// actually lands in the wazero host module, and that it still carries the
// documented names.
func TestRegisteredHostModuleMatchesDocumentedABI(t *testing.T) {
	ctx := context.Background()
	runtime := wazero.NewRuntime(ctx)
	defer runtime.Close(ctx)

	env := NewHostEnvironment(ctx, "cosmos1contract", "cosmos1sender", nil, false)
	mod, err := env.buildHostModule(ctx, runtime)
	require.NoError(t, err, "host module must instantiate")
	require.Equal(t, "env", mod.Name())

	registered := make([]string, 0)
	for name := range mod.ExportedFunctionDefinitions() {
		registered = append(registered, name)
	}
	sort.Strings(registered)

	expected := append([]string(nil), documentedHostFunctions...)
	sort.Strings(expected)
	require.Equal(t, expected, registered, "the names a contract can import must be the names the ABI documents")

	abi := DefaultHostABI()
	require.Len(t, abi.Functions, len(documentedHostFunctions))
	for _, name := range documentedHostFunctions {
		spec, ok := abi.Functions[name]
		require.True(t, ok, "%s must appear in DefaultHostABI()", name)
		require.NotEmpty(t, spec.Summary, "%s must be documented", name)
	}
}

// TestDocumentedSignaturesAreTheRegisteredOnes checks the signature a
// developer is shown against the signature wazero actually registered, so an
// argument-count or result-type change cannot desynchronise the docs and the
// runtime (the older mismatch was exactly this shape: the documented set
// carried a result the wired one did not).
func TestDocumentedSignaturesAreTheRegisteredOnes(t *testing.T) {
	ctx := context.Background()
	runtime := wazero.NewRuntime(ctx)
	defer runtime.Close(ctx)

	env := NewHostEnvironment(ctx, "cosmos1contract", "cosmos1sender", nil, false)
	mod, err := env.buildHostModule(ctx, runtime)
	require.NoError(t, err)

	signatures := HostFunctionSignatures()
	definitions := mod.ExportedFunctionDefinitions()
	for name, documented := range signatures {
		def, ok := definitions[name]
		require.True(t, ok, "%s is documented but not registered", name)

		params := make([]string, 0, len(def.ParamTypes()))
		for _, p := range def.ParamTypes() {
			params = append(params, ValueTypeWasmName(p))
		}
		results := make([]string, 0, len(def.ResultTypes()))
		for _, r := range def.ResultTypes() {
			results = append(results, ValueTypeWasmName(r))
		}
		require.Equal(t, documented, renderSignature(params, results), "%s signature drift", name)
	}
}

func renderSignature(params, results []string) string {
	join := func(items []string) string {
		out := ""
		for i, s := range items {
			if i > 0 {
				out += ", "
			}
			out += s
		}
		return out
	}
	shown := "void"
	if len(results) > 0 {
		shown = join(results)
	}
	return "(" + join(params) + ") -> " + shown
}

// TestMutatingFunctionsAreExactlyTheGuardedSet keeps the read-only boundary
// honest: every entry the table marks as mutating is the set buildHostModule
// wraps, and nothing that only reads is wrapped (a wrapped read would break
// queries).
func TestMutatingFunctionsAreExactlyTheGuardedSet(t *testing.T) {
	table := hostABI()

	byName := map[string]hostFunction{}
	for _, f := range table {
		byName[f.Name] = f
	}

	var got []string
	for _, f := range table {
		if f.Mutates {
			got = append(got, f.Name)
		}
	}
	sort.Strings(got)
	want := append([]string(nil), mutatingHostFunctions...)
	sort.Strings(want)
	require.Equal(t, want, got)

	abi := DefaultHostABI()
	for _, name := range mutatingHostFunctions {
		require.True(t, abi.Functions[name].Mutates, "%s must be reported as mutating", name)
	}
	for _, name := range []string{"db_read", "storage_get", "get_balance", "mgp20_balance", "mgp20_allowance", "get_sender", "get_contract_address"} {
		require.False(t, abi.Functions[name].Mutates, "%s is read-only", name)
	}
}

// TestHostEnvironmentRefusesMutationsDirectly covers the defence-in-depth path:
// callers that use ContractHostEnvironment without going through the WASM
// boundary still cannot write during a query execution. No keeper is needed,
// because the read-only check runs before any keeper call.
func TestHostEnvironmentRefusesMutationsDirectly(t *testing.T) {
	readonly := &ContractHostEnvironment{ReadOnly: true, ContractAddr: "cosmos1contract", Sender: "cosmos1sender"}

	require.Error(t, readonly.StorageSet("k", []byte("v")))
	require.Error(t, readonly.Mgp20Transfer("cosmos1peer", 1))
	require.Error(t, readonly.Mgp20Approve("cosmos1peer", 1))
	require.Error(t, readonly.Mgp20TransferFrom("cosmos1owner", "cosmos1peer", 1))
}

// TestValueTypeWasmNameMatchesWAT keeps the signature strings the inspector and
// docs publish spelled the way contract authors write them.
func TestValueTypeWasmNameMatchesWAT(t *testing.T) {
	require.Equal(t, "i32", ValueTypeWasmName(api.ValueTypeI32))
	require.Equal(t, "i64", ValueTypeWasmName(api.ValueTypeI64))
	require.Equal(t, "externref", ValueTypeWasmName(api.ValueTypeExternref))
}

// frontendABIPath is the in-app contract inspector's copy of the host ABI. It is
// the third declaration the module used to carry, and the one developers actually
// hit: the inspector rejects any env.* import it does not know, so while it only
// listed the four legacy names, a contract written against the published MGP-20
// ABI was reported as unlinkable here even once the chain could link it.
const frontendABIPath = "../../../mallchain-os-v14/src/services/wasmInspect.ts"

// TestFrontendInspectorMirrorsTheRegisteredABI closes that loop across languages
// by parsing the TypeScript list and comparing it to the table the runtime
// registers. A new host function that the inspector has not been told about
// fails here instead of failing a user's upload.
func TestFrontendInspectorMirrorsTheRegisteredABI(t *testing.T) {
	require.Equal(t, HostFunctionSignatures(), frontendInspectorSignatures(t),
		"the inspector's host ABI must match the table x/wasm registers (host.go hostABI())")
}

func frontendInspectorSignatures(t *testing.T) map[string]string {
	t.Helper()

	src, err := os.ReadFile(frontendABIPath)
	require.NoError(t, err, "the contract inspector moved; update frontendABIPath in this test")

	text := string(src)
	start := strings.Index(text, "const HOST_FUNCTIONS")
	require.NotEqual(t, -1, start, "wasmInspect.ts no longer declares HOST_FUNCTIONS")
	block := text[start:]
	end := strings.Index(block, "\n};")
	require.NotEqual(t, -1, end, "HOST_FUNCTIONS in wasmInspect.ts is not terminated as this test expects")
	block = block[:end]

	mirrored := map[string]string{}
	for _, entry := range frontendABIEntry.FindAllStringSubmatch(block, -1) {
		params := wasmTypeList(entry[2])
		results := wasmTypeList(entry[3])
		shown := "void"
		if len(results) > 0 {
			shown = strings.Join(results, ", ")
		}
		mirrored[entry[1]] = "(" + strings.Join(params, ", ") + ") -> " + shown
	}

	// Guards against the regex silently matching nothing, which would otherwise
	// turn this into a test that compares an empty map to an empty map.
	require.Len(t, mirrored, len(documentedHostFunctions),
		"wasmInspect.ts must list exactly the documented host functions, one per line")

	return mirrored
}

var frontendABIEntry = regexp.MustCompile(
	`(?m)^\s*([A-Za-z0-9_]+):\s*\{\s*params:\s*\[([^\]]*)\],\s*results:\s*\[([^\]]*)\]\s*\},\s*$`)

// sdkABPath is the Rust SDK's copy of the ABI — the declarations mallchain-sdk
// links against, and therefore the signatures every Rust contract inherits.
const sdkABIPath = "../../../wasm/sdk/src/lib.rs"

// sdkExternABI matches one declaration inside the SDK's `extern "C"` block.
// `(?s)` so a parameter list wrapped over several lines — which is how
// mgp20_transfer_from has to be written to stay inside the line limit — parses
// as one declaration, and `[^)]*` because no host function takes a nested call.
var sdkExternABI = regexp.MustCompile(`(?s)pub fn ([a-z0-9_]+)\(([^)]*)\)(?:\s*->\s*([A-Za-z0-9_]+))?\s*;`)

// sdkStubABI matches the off-chain counterpart in the same file.
var sdkStubABI = regexp.MustCompile(`(?s)pub unsafe fn ([a-z0-9_]+)\(([^)]*)\)(?:\s*->\s*([A-Za-z0-9_]+))?\s*\{`)

// rustSignature renders a Rust declaration the way HostFunctionSignatures reports
// the registered one. The ABI's i32 operands are u32 in Rust — the only 32-bit
// type a wasm32 pointer or length can be — and i64 is u64.
func rustSignature(params, result string) string {
	list := []string{}
	for _, param := range strings.Split(params, ",") {
		param = strings.TrimSpace(param)
		if param == "" {
			continue
		}
		_, ty, ok := strings.Cut(param, ":")
		if !ok {
			// A parameter without a type is not this ABI, and matching it would
			// mean guessing at the signature instead of reading it.
			return "\x00malformed parameter: " + param
		}
		switch ty = strings.TrimSpace(ty); ty {
		case "u32":
			list = append(list, "i32")
		case "u64":
			list = append(list, "i64")
		default:
			list = append(list, "?"+ty)
		}
	}
	shown := "void"
	switch strings.TrimSpace(result) {
	case "":
	case "u32":
		shown = "i32"
	case "u64":
		shown = "i64"
	default:
		shown = "?" + strings.TrimSpace(result)
	}
	return "(" + strings.Join(list, ", ") + ") -> " + shown
}

// TestEveryABIDeclarationAgrees is the cross-language pin. The same interface is
// written down four times in this repository: the table host.go registers, the
// TypeScript list the in-app contract inspector validates uploads against, the
// extern block every Rust contract links through, and the off-chain stubs the
// SDK uses so cargo test can run a contract without the chain. Three of the four
// can be edited without the others noticing, and each one that drifts produces a
// different and misleading symptom — an unlinkable contract, an inspector that
// rejects a valid upload, or a test suite that passes off-chain and fails on
// chain. Compare all of them to what wazero actually registered.
func TestEveryABIDeclarationAgrees(t *testing.T) {
	registered := HostFunctionSignatures()

	src, err := os.ReadFile(sdkABIPath)
	require.NoError(t, err, "the Rust SDK moved; update sdkABIPath in this test")
	text := string(src)

	// The import module name is part of the ABI: wazero resolves env.db_read, and
	// an attribute on the wrong item is silently ignored (a #[link] on a module
	// rather than the extern block produces unresolved imports at link time).
	require.Equal(t, 1, strings.Count(text, `#[link(wasm_import_module = "env")]`),
		"the SDK must declare the host interface exactly once, as an extern block")
	require.Equal(t, 1, strings.Count(text, `extern "C" {`),
		"the SDK's host interface must be one extern block")

	block := text[strings.Index(text, `extern "C" {`):]
	if end := strings.Index(block, "\n    }"); end != -1 {
		block = block[:end]
	}

	imported := map[string]string{}
	for _, decl := range sdkExternABI.FindAllStringSubmatch(block, -1) {
		imported[decl[1]] = rustSignature(decl[2], decl[3])
	}
	require.Len(t, imported, len(documentedHostFunctions),
		"wasm/sdk/src/lib.rs must declare exactly the registered host functions")
	require.Equal(t, registered, imported,
		"the ABI a Rust contract links against must be the ABI x/wasm registers")

	// The off-chain doubles have to carry the same names and types, or a contract
	// that compiles and tests locally is building against an interface the chain
	// does not offer. The file declares `pub(crate) mod abi` twice: the wasm32
	// extern block above, then the host shim.
	parts := strings.Split(text, "pub(crate) mod abi")
	require.Len(t, parts, 3, "the SDK must declare mod abi exactly twice — extern for wasm32, shim for the host")
	stubs := map[string]string{}
	for _, decl := range sdkStubABI.FindAllStringSubmatch(parts[2], -1) {
		stubs[decl[1]] = rustSignature(decl[2], decl[3])
	}
	require.Equal(t, imported, stubs,
		"the off-chain host shim must mirror the wasm32 declarations, name for name and type for type")

	require.Equal(t, registered, frontendInspectorSignatures(t),
		"the contract inspector's copy of the ABI must match the table x/wasm registers")
}

// wasmTypeList turns "I32, I64" into ["i32","i64"], the way the inspector writes
// the same types as constants and the chain reports them in WAT form.
func wasmTypeList(csv string) []string {
	out := []string{}
	for _, token := range strings.Split(csv, ",") {
		switch token = strings.TrimSpace(token); token {
		case "":
		case "I32":
			out = append(out, "i32")
		case "I64":
			out = append(out, "i64")
		default:
			out = append(out, strings.ToLower(token))
		}
	}
	return out
}
