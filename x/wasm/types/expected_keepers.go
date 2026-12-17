package types

import (
	"context"

	wasmbridgetypes "marketplace/x/wasmbridge/types"
)

// WasmBridgeKeeper defines the expected interface for the wasm bridge module.
//
// The full MGP-20 surface, not just the two methods the first host functions
// used: HandleTransferFrom/QueryAllowance are what let a contract act on funds
// a user approved it to spend (escrow, subscriptions, tips pulled from an
// allowance), which is the point of an ERC-20-shaped token standard.
type WasmBridgeKeeper interface {
	HandleTransfer(ctx context.Context, msg wasmbridgetypes.MGP20TransferMsg) error
	HandleApprove(ctx context.Context, msg wasmbridgetypes.MGP20ApproveMsg) error
	HandleTransferFrom(ctx context.Context, msg wasmbridgetypes.MGP20TransferFromMsg) error
	QueryBalance(ctx context.Context, address string) (uint64, error)
	QueryAllowance(ctx context.Context, owner, spender string) (uint64, error)
}
