package keeper

import (
	"context"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"marketplace/x/marketplace/types"
)

type msgServer struct {
	Keeper
}

func NewMsgServerImpl(k Keeper) types.MsgServer {
	return &msgServer{Keeper: k}
}

var _ types.MsgServer = msgServer{}

func (m msgServer) RegisterListing(ctx context.Context, msg *types.MsgRegisterListing) (*types.MsgRegisterListingResponse, error) {
	if err := msg.ValidateBasic(); err != nil {
		return nil, err
	}

	sdkCtx := sdk.UnwrapSDKContext(ctx)

	listing, err := m.Keeper.RegisterListing(sdkCtx, msg.Seller, msg.Kind, msg.Category, msg.Title, msg.ContentHash)
	if err != nil {
		return nil, err
	}

	return &types.MsgRegisterListingResponse{ListingId: listing.Id, Sku: listing.Sku}, nil
}

func (m msgServer) UpdateListing(ctx context.Context, msg *types.MsgUpdateListing) (*types.MsgUpdateListingResponse, error) {
	if err := msg.ValidateBasic(); err != nil {
		return nil, err
	}

	sdkCtx := sdk.UnwrapSDKContext(ctx)

	if _, err := m.Keeper.UpdateListing(sdkCtx, msg.Updater, msg.ListingId, msg.Title, msg.ContentHash); err != nil {
		return nil, err
	}

	return &types.MsgUpdateListingResponse{}, nil
}

func (m msgServer) RetireListing(ctx context.Context, msg *types.MsgRetireListing) (*types.MsgRetireListingResponse, error) {
	if err := msg.ValidateBasic(); err != nil {
		return nil, err
	}

	sdkCtx := sdk.UnwrapSDKContext(ctx)

	if _, err := m.Keeper.RetireListing(sdkCtx, msg.Signer, msg.ListingId); err != nil {
		return nil, err
	}

	return &types.MsgRetireListingResponse{}, nil
}

func (m msgServer) CreateEscrow(ctx context.Context, msg *types.MsgCreateEscrow) (*types.MsgCreateEscrowResponse, error) {
	if err := msg.ValidateBasic(); err != nil {
		return nil, err
	}

	sdkCtx := sdk.UnwrapSDKContext(ctx)

	escrowID, err := m.Keeper.CreateEscrow(sdkCtx, CreateEscrowParams{
		Buyer:                msg.Buyer,
		Seller:               msg.Seller,
		Amount:               msg.Amount,
		Denom:                msg.Denom,
		Description:          msg.Description,
		DisputeWindowSeconds: msg.DisputeWindowSeconds,
		ListingID:            msg.ListingId,
		ConfirmWindowSeconds: msg.ConfirmWindowSeconds,
		RefundWindowSeconds:  msg.RefundWindowSeconds,
		RequireFulfillment:   msg.RequireFulfillment,
	})
	if err != nil {
		return nil, err
	}

	return &types.MsgCreateEscrowResponse{EscrowId: escrowID}, nil
}

func (m msgServer) MarkFulfilled(ctx context.Context, msg *types.MsgMarkFulfilled) (*types.MsgMarkFulfilledResponse, error) {
	if err := msg.ValidateBasic(); err != nil {
		return nil, err
	}

	sdkCtx := sdk.UnwrapSDKContext(ctx)

	escrow, err := m.Keeper.MarkFulfilled(sdkCtx, msg.EscrowId, msg.Seller, msg.Note)
	if err != nil {
		return nil, err
	}

	return &types.MsgMarkFulfilledResponse{ConfirmDeadline: escrow.ConfirmDeadline}, nil
}

func (m msgServer) ReleaseFunds(ctx context.Context, msg *types.MsgReleaseFunds) (*types.MsgReleaseFundsResponse, error) {
	if err := msg.ValidateBasic(); err != nil {
		return nil, err
	}

	sdkCtx := sdk.UnwrapSDKContext(ctx)

	if err := m.Keeper.ReleaseFunds(sdkCtx, msg.EscrowId, msg.ReleaseBy); err != nil {
		return nil, err
	}

	return &types.MsgReleaseFundsResponse{}, nil
}

func (m msgServer) CollectAfterWindow(ctx context.Context, msg *types.MsgCollectAfterWindow) (*types.MsgCollectAfterWindowResponse, error) {
	if err := msg.ValidateBasic(); err != nil {
		return nil, err
	}

	sdkCtx := sdk.UnwrapSDKContext(ctx)

	if err := m.Keeper.CollectAfterWindow(sdkCtx, msg.EscrowId, msg.Seller); err != nil {
		return nil, err
	}

	return &types.MsgCollectAfterWindowResponse{}, nil
}

func (m msgServer) RefundBuyer(ctx context.Context, msg *types.MsgRefundBuyer) (*types.MsgRefundBuyerResponse, error) {
	if err := msg.ValidateBasic(); err != nil {
		return nil, err
	}

	sdkCtx := sdk.UnwrapSDKContext(ctx)

	if err := m.Keeper.RefundBuyer(sdkCtx, msg.EscrowId, msg.RequestedBy); err != nil {
		return nil, err
	}

	return &types.MsgRefundBuyerResponse{}, nil
}

func (m msgServer) ClaimRefund(ctx context.Context, msg *types.MsgClaimRefund) (*types.MsgClaimRefundResponse, error) {
	if err := msg.ValidateBasic(); err != nil {
		return nil, err
	}

	sdkCtx := sdk.UnwrapSDKContext(ctx)

	if err := m.Keeper.ClaimRefund(sdkCtx, msg.EscrowId, msg.Buyer); err != nil {
		return nil, err
	}

	return &types.MsgClaimRefundResponse{}, nil
}

func (m msgServer) OpenDispute(ctx context.Context, msg *types.MsgOpenDispute) (*types.MsgOpenDisputeResponse, error) {
	if err := msg.ValidateBasic(); err != nil {
		return nil, err
	}

	sdkCtx := sdk.UnwrapSDKContext(ctx)

	if err := m.Keeper.OpenDispute(sdkCtx, msg.EscrowId, msg.Opener); err != nil {
		return nil, err
	}

	return &types.MsgOpenDisputeResponse{}, nil
}
