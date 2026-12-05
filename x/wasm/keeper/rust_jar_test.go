package keeper_test

import (
	_ "embed"
	"encoding/json"
	"errors"
	"testing"

	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/require"

	wasmkeeper "marketplace/x/wasm/keeper"
	wasmbridgetypes "marketplace/x/wasmbridge/types"
)

// rustJarWasm is the mgp20-jar contract from wasm/contracts/mgp20, compiled by
// wasm/build.sh. Every other module in this package is a hand-written WAT
// fixture, which is the wrong shape of evidence for the question "could a
// developer actually build a contract for this chain?". A WAT module declares
// its imports; it never has to resolve them through a real toolchain, an
// allocator and a linker, and it never hits the code size cap on its own. This
// one is a #![no_std] cdylib for wasm32-unknown-unknown, so its runs here cover
// allocate, the region codec in both directions, every env.* signature it
// imports, and StoreCode's 256 KiB limit.
//
//go:embed testdata/rust_mgp20_jar.wasm
var rustJarWasm []byte

// The recipients the contract's own Rust suite uses, so a leg that lands on the
// chain can be matched against the arithmetic already proven off-chain.
const (
	jarAlice = "mall1kygh2sp4yp0chd42sg3rpm5qwer02cu0ulgxaw"
	jarBob   = "mall13gfn23xkd9jslxdzssz8z8sdeatcg0gzrks8sh"
	jarCarol = "mall1cccccccccccccccccccccccccccccccccccccccccccccccccccc"
)

// errAllowanceGone stands in for x/mlcoin refusing a pull, which is what happens
// when the tipper never approved the jar.
var errAllowanceGone = errors.New("insufficient allowance")

// jarReply is the shape mgp20-jar answers with. Decoding it, instead of matching
// substrings, keeps these tests honest about the JSON the contract really emits
// — the same bytes a front-end will have to parse.
type jarReply struct {
	Ok        bool   `json:"ok"`
	Error     string `json:"error"`
	Operation string `json:"operation"`
	From      string `json:"from"`
	To        string `json:"to"`
	Amount    uint64 `json:"amount"`
	Moved     uint64 `json:"moved"`
	LegsSent  uint64 `json:"legs_sent"`
	Paid      uint64 `json:"paid"`
	TotalOut  uint64 `json:"total_out"`
	Contract  string `json:"contract"`
	Sender    string `json:"sender"`
	Name      string `json:"name"`
	Owner     string `json:"owner"`
	Spender   string `json:"spender"`
	Key       string `json:"key"`
	Value     *string `json:"value"`
	Allowance uint64  `json:"allowance"`
	Balance   uint64  `json:"balance"`
	Legs      []struct {
		To     string `json:"to"`
		Amount uint64 `json:"amount"`
		Sent   bool   `json:"sent"`
	} `json:"legs"`
}

func decodeJarReply(t *testing.T, raw string) jarReply {
	t.Helper()
	var reply jarReply
	require.NoErrorf(t, json.Unmarshal([]byte(raw), &reply),
		"the contract must answer with its reply object, got: %s", raw)
	return reply
}

// deployJar stores the Rust module and instantiates it with a real init message.
// deploy() passes "{}", which this contract rejects as a nameless jar; the init
// message is itself part of what is under test.
func deployJar(t *testing.T, k wasmkeeper.Keeper, ctx sdk.Context, initMsg string) string {
	t.Helper()

	codeID, err := k.StoreCode(ctx, rustJarWasm)
	require.NoError(t, err, "the compiled jar must validate and fit under MaxWasmCodeSize")

	addr, err := k.InstantiateContract(ctx, hostTestSender, codeID, "rust-jar", []byte(initMsg))
	require.NoError(t, err, "_instantiate must run against the real host")
	return addr
}

// executeJar sends an operation through the keeper envelope the module expects
// and decodes the contract's reply. A refusal arrives here as a reply, not as an
// error: the difference matters to whoever calls it, because an error means the
// execution never completed while {"ok":false} means it completed and said no.
func executeJar(t *testing.T, k wasmkeeper.Keeper, ctx sdk.Context, sender, addr, operation string) jarReply {
	t.Helper()

	result, err := k.ExecuteContract(ctx, sender, addr, []byte(`{"action":"wasm_execute",`+operation+`}`))
	require.NoError(t, err, "operation %s must reach the contract", operation)
	return decodeJarReply(t, result)
}

func queryJar(t *testing.T, k wasmkeeper.Keeper, ctx sdk.Context, addr, query string) jarReply {
	t.Helper()

	result, err := k.QueryContract(ctx, addr, []byte(`{"query":"wasm_query",`+query+`}`))
	require.NoError(t, err)
	return decodeJarReply(t, string(result))
}

// TestRustJarWritesItsRecordsThroughTheHost is the storage round trip in its
// useful form: a name with an apostrophe and a space, an address, and two
// counters, all passed as regions to storage_set and read back through the
// keeper rather than from the contract's own reply. That is what proves the host
// wrote them into this contract's state namespace.
func TestRustJarWritesItsRecordsThroughTheHost(t *testing.T) {
	bridge := &mockWasmBridgeKeeper{balance: 5_000_000}
	k, ctx := newWasmTestKeeperWithBridge(t, bridge)

	addr := deployJar(t, k, ctx, `{"name":"Kip's tip jar","owner":"`+jarAlice+`"}`)

	require.Equal(t, []byte("Kip's tip jar"), readState(t, k, ctx, addr, "name"))
	require.Equal(t, []byte(jarAlice), readState(t, k, ctx, addr, "owner"))
	require.Equal(t, uint64(0), readUint64(t, k, ctx, addr, "paid"))
	require.Equal(t, uint64(0), readUint64(t, k, ctx, addr, "total_out"))

	// InstantiateContract writes the admin record itself, before _instantiate
	// runs, into the same namespace the contract reads through storage_get. That
	// is what keeps a jar whose owner record is lost from being stuck forever.
	require.Equal(t, []byte(hostTestSender), readState(t, k, ctx, addr, "admin"))
}

// TestRustJarFallsBackToTheKeeperAdminRecord covers the owner() fallback the
// off-chain suite cannot reach, because off-chain there is no admin record: with
// the owner key cleared, the jar answers to the account that instantiated it.
func TestRustJarFallsBackToTheKeeperAdminRecord(t *testing.T) {
	bridge := &mockWasmBridgeKeeper{balance: 5_000_000}
	k, ctx := newWasmTestKeeperWithBridge(t, bridge)
	addr := deployJar(t, k, ctx, `{"name":"orphan","owner":"`+jarAlice+`"}`)
	require.NoError(t, k.SetContractState(ctx, addr, "owner", []byte("")))

	reply := executeJar(t, k, ctx, hostTestSender, addr, `"pay":{"to":"`+jarBob+`","amount":100}`)

	require.True(t, reply.Ok, "a jar with no owner record must still answer to its creator, got: %s", reply.Error)
	require.Equal(t,
		[]wasmbridgetypes.MGP20TransferMsg{{From: addr, To: jarBob, Amount: 100}},
		bridge.transfers)
}

// TestRustJarTipDrawsFromTheSignersAllowance is the everyday path the tipping
// gateway needs: someone who did not deploy the jar tips its creator, and the
// money moves out of the tipper's own allowance to this contract. Two separate
// guarantees are in play and both have to hold: the contract has to be told who
// actually signed, and the keeper has to let a stranger ask at all.
func TestRustJarTipDrawsFromTheSignersAllowance(t *testing.T) {
	bridge := &mockWasmBridgeKeeper{balance: 5_000_000}
	k, ctx := newWasmTestKeeperWithBridge(t, bridge)
	addr := deployJar(t, k, ctx, `{"name":"stream","owner":"`+jarAlice+`"}`)

	reply := executeJar(t, k, ctx, jarCarol, addr, `"tip":{"to":"`+jarAlice+`","amount":250}`)

	require.True(t, reply.Ok, "a tip from any account is the point of a tip jar, got: %s", reply.Error)

	// get_sender reported the transaction signer — not the jar's creator, not the
	// contract — which is the only thing stopping a tip being charged to whoever
	// happened to deploy the jar.
	require.Equal(t, jarCarol, reply.From)
	require.Equal(t, jarAlice, reply.To)
	require.Equal(t, uint64(250), reply.Amount)

	// The pull names the signer as the owner of the funds and this contract as
	// the spender, so x/mlcoin only honours it against an allowance jarCarol
	// granted to this address.
	require.Equal(t,
		[]wasmbridgetypes.MGP20TransferFromMsg{{Owner: jarCarol, Spender: addr, Recipient: jarAlice, Amount: 250}},
		bridge.pulls)
	require.Empty(t, bridge.transfers, "a tip is drawn from the tipper, not paid out of the jar")

	require.Equal(t, uint64(1), reply.Paid)
	require.Equal(t, uint64(250), reply.TotalOut)
	require.Equal(t, uint64(1), readUint64(t, k, ctx, addr, "paid"))
	require.Equal(t, uint64(250), readUint64(t, k, ctx, addr, "total_out"))
}

// TestRustJarKeepsTheJarOwnersMoneyPathsClosed is the other half of the same
// permission: the stranger who may tip may not pay out of the jar, split it,
// hand it over, change its allowances or rewrite its config. By this point the
// keeper has already let the call through, so what is under test is that the
// contract's own gate holds — which is the model every contract chain uses, and
// the reason the host can stay out of it.
func TestRustJarKeepsTheJarOwnersMoneyPathsClosed(t *testing.T) {
	bridge := &mockWasmBridgeKeeper{balance: 5_000_000}
	k, ctx := newWasmTestKeeperWithBridge(t, bridge)
	addr := deployJar(t, k, ctx, `{"name":"vault","owner":"`+jarAlice+`"}`)

	for _, operation := range []string{
		`"pay":{"to":"` + jarBob + `","amount":1}`,
		`"split":{"to":["` + jarBob + `"],"amount":1}`,
		`"approve":{"spender":"` + jarBob + `","amount":1}`,
		`"set_owner":{"owner":"` + jarBob + `"}`,
		`"store":{"key":"fee","value":"2"}`,
		`"forget":{"key":"fee"}`,
	} {
		reply := executeJar(t, k, ctx, jarCarol, addr, operation)
		require.False(t, reply.Ok, "%s must not succeed for a stranger", operation)
		require.Equal(t, "only the jar owner may do this", reply.Error)
	}

	require.Empty(t, bridge.transfers)
	require.Empty(t, bridge.approvals)
	require.Empty(t, bridge.pulls)

	// The gate runs before the write, so a refusal cannot leave half a config
	// behind: cfg:fee was never stored, and a query reports it as absent rather
	// than as an empty string.
	require.Nil(t, queryJar(t, k, ctx, addr, `"get":{"key":"fee"}`).Value)
}

// TestRustJarSplitAddsUp proves the split arithmetic on the chain rather than
// only off-chain: 250 divided three ways pays 84, 83, 83, and the three legs are
// what x/wasmbridge was actually asked to move.
func TestRustJarSplitAddsUp(t *testing.T) {
	bridge := &mockWasmBridgeKeeper{balance: 5_000_000}
	k, ctx := newWasmTestKeeperWithBridge(t, bridge)
	addr := deployJar(t, k, ctx, `{"name":"team"}`)

	reply := executeJar(t, k, ctx, hostTestSender, addr,
		`"split":{"to":["`+jarAlice+`","`+jarBob+`","`+jarCarol+`"],"amount":250}`)

	require.True(t, reply.Ok, "split refused: %s", reply.Error)
	require.Equal(t,
		[]wasmbridgetypes.MGP20TransferMsg{
			{From: addr, To: jarAlice, Amount: 84},
			{From: addr, To: jarBob, Amount: 83},
			{From: addr, To: jarCarol, Amount: 83},
		},
		bridge.transfers, "one leg per recipient, in order, from the jar's own balance")

	require.Equal(t, uint64(250), reply.Moved)
	require.Equal(t, uint64(3), reply.LegsSent)
	require.Len(t, reply.Legs, 3)
	for _, leg := range reply.Legs {
		require.True(t, leg.Sent, "leg to %s reported unsent", leg.To)
	}
	var legs uint64
	for _, leg := range reply.Legs {
		legs += leg.Amount
	}
	require.Equal(t, uint64(250), legs, "the legs the contract reports must add up to the amount")
	require.Equal(t, uint64(250), readUint64(t, k, ctx, addr, "total_out"))
}

// TestRustJarAnswersABadMessageInsteadOfMovingNothing: validation runs before
// authorization and before any host call, so a typo'd address is named as what
// it is and costs the caller nothing on the token side.
func TestRustJarAnswersABadMessageInsteadOfMovingNothing(t *testing.T) {
	bridge := &mockWasmBridgeKeeper{balance: 5_000_000}
	k, ctx := newWasmTestKeeperWithBridge(t, bridge)
	addr := deployJar(t, k, ctx, `{"name":"typos","owner":"`+jarAlice+`"}`)

	for _, testCase := range []struct {
		operation string
		errorText string
	}{
		{`"tip":{"to":"kip@example.com","amount":250}`, `"to" is not a wallet address`},
		{`"tip":{"to":"` + jarAlice + `","amount":0}`, `"amount" must be greater than zero`},
		{`"split":{"to":[],"amount":10}`, `"to" must hold at least one address`},
		{`"explode":{}`, "unknown operation: explode"},
	} {
		reply := executeJar(t, k, ctx, jarCarol, addr, testCase.operation)
		require.False(t, reply.Ok)
		require.Equal(t, testCase.errorText, reply.Error)
	}

	require.Empty(t, bridge.pulls)
	require.Empty(t, bridge.transfers)
	require.Equal(t, uint64(0), readUint64(t, k, ctx, addr, "total_out"))
}

// TestRustJarReportsARefusalFromTheTokenKeeper: a tip the ledger will not pay has
// to come back as a refusal, not as a success that recorded a pull. This is the
// difference between "the contract believes it paid" and "the ledger moved", and
// it is the failure mode a user would otherwise never hear about.
func TestRustJarReportsARefusalFromTheTokenKeeper(t *testing.T) {
	bridge := &mockWasmBridgeKeeper{pullErr: errAllowanceGone}
	k, ctx := newWasmTestKeeperWithBridge(t, bridge)
	addr := deployJar(t, k, ctx, `{"name":"unapproved","owner":"`+jarAlice+`"}`)

	reply := executeJar(t, k, ctx, jarCarol, addr, `"tip":{"to":"`+jarAlice+`","amount":250}`)

	require.False(t, reply.Ok)
	require.Contains(t, reply.Error, "approve this jar for at least the tip amount")
	require.Len(t, bridge.pulls, 1, "the pull was attempted and refused, not invented")
	require.Equal(t, uint64(0), readUint64(t, k, ctx, addr, "paid"),
		"a refused transfer must not advance the jar's counters")
	require.Equal(t, uint64(0), readUint64(t, k, ctx, addr, "total_out"))
}

// TestRustJarQueryReadsStateAndCarriesNoSigner is the read half of the same
// module: _query runs through the same host and the same region codec, answers
// from state the execution really wrote, and does it with no signer and without
// moving anything.
func TestRustJarQueryReadsStateAndCarriesNoSigner(t *testing.T) {
	bridge := &mockWasmBridgeKeeper{balance: 5_000_000, allowance: 900}
	k, ctx := newWasmTestKeeperWithBridge(t, bridge)
	addr := deployJar(t, k, ctx, `{"name":"reading"}`)

	reply := executeJar(t, k, ctx, hostTestSender, addr, `"store":{"key":"fee","value":"5"}`)
	require.True(t, reply.Ok, "store refused: %s", reply.Error)
	executeJar(t, k, ctx, hostTestSender, addr, `"tip":{"to":"`+jarBob+`","amount":40}`)

	movesBefore := len(bridge.transfers) + len(bridge.approvals) + len(bridge.pulls)

	stored := queryJar(t, k, ctx, addr, `"get":{"key":"fee"}`)
	require.True(t, stored.Ok)
	require.Equal(t, "cfg:fee", stored.Key, "config keys are namespaced in the store, not in the caller's head")
	require.NotNil(t, stored.Value)
	require.Equal(t, "5", *stored.Value)

	// The jar's own summary: name from the store, balance from x/mlcoin, counters
	// read back as u64. An empty sender is the honest answer for an
	// unauthenticated query, and it is also what proves _query ran to completion
	// instead of erroring out early.
	summary := queryJar(t, k, ctx, addr, `"summary":{}`)
	require.True(t, summary.Ok)
	require.Equal(t, addr, summary.Contract)
	require.Equal(t, "reading", summary.Name)
	require.Equal(t, hostTestSender, summary.Owner)
	require.Empty(t, summary.Sender)
	require.Equal(t, uint64(5_000_000), summary.Balance)
	require.Equal(t, uint64(1), summary.Paid)
	require.Equal(t, uint64(40), summary.TotalOut)

	allowance := queryJar(t, k, ctx, addr, `"allowance_from":{"owner":"`+jarCarol+`"}`)
	require.True(t, allowance.Ok)
	require.Equal(t, uint64(900), allowance.Allowance)

	require.Equal(t, movesBefore, len(bridge.transfers)+len(bridge.approvals)+len(bridge.pulls),
		"a query must not move tokens or change allowances")
	require.Equal(t, uint64(1), readUint64(t, k, ctx, addr, "paid"))
}

// TestRustJarUnknownQueryIsNamed keeps the read surface from failing silently: an
// operation the contract does not implement is reported, rather than answered
// with an empty object a front-end would render as "no data".
func TestRustJarUnknownQueryIsNamed(t *testing.T) {
	bridge := &mockWasmBridgeKeeper{}
	k, ctx := newWasmTestKeeperWithBridge(t, bridge)
	addr := deployJar(t, k, ctx, `{"name":"queries"}`)

	reply := queryJar(t, k, ctx, addr, `"ledger":{}`)
	require.False(t, reply.Ok)
	require.Equal(t, "unknown query: ledger", reply.Error)
}
