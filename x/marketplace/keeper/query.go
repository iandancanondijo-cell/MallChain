package keeper

import (
	"context"

	"cosmossdk.io/collections"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"marketplace/x/marketplace/types"
)

var _ types.QueryServer = queryServer{}

// NewQueryServerImpl returns an implementation of the QueryServer interface
// for the provided Keeper.
func NewQueryServerImpl(k Keeper) types.QueryServer {
	return queryServer{k}
}

type queryServer struct {
	k Keeper
}

func (q queryServer) Escrow(ctx context.Context, req *types.QueryEscrowRequest) (*types.QueryEscrowResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "invalid request")
	}

	escrow, err := q.k.Escrows.Get(sdk.UnwrapSDKContext(ctx), req.EscrowId)
	if err != nil {
		if err == collections.ErrNotFound {
			return nil, status.Error(codes.NotFound, "escrow not found")
		}
		return nil, status.Error(codes.Internal, err.Error())
	}

	return &types.QueryEscrowResponse{Escrow: escrow}, nil
}

func (q queryServer) Escrows(ctx context.Context, req *types.QueryEscrowsRequest) (*types.QueryEscrowsResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "invalid request")
	}

	escrows, err := q.k.GetAllEscrows(sdk.UnwrapSDKContext(ctx))
	if err != nil {
		return nil, status.Error(codes.Internal, err.Error())
	}

	return &types.QueryEscrowsResponse{Escrows: escrows}, nil
}

// Listing resolves either code form — the primary listing id or the sku — so a
// buyer who was given one can look it up without knowing which they have.
func (q queryServer) Listing(ctx context.Context, req *types.QueryListingRequest) (*types.QueryListingResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "invalid request")
	}

	listing, err := q.k.GetListing(sdk.UnwrapSDKContext(ctx), req.Code)
	if err != nil {
		if err == collections.ErrNotFound {
			return nil, status.Errorf(codes.NotFound, "listing %s not found", req.Code)
		}
		return nil, status.Error(codes.Internal, err.Error())
	}

	return &types.QueryListingResponse{Listing: listing}, nil
}

func (q queryServer) Listings(ctx context.Context, req *types.QueryListingsRequest) (*types.QueryListingsResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "invalid request")
	}

	all, err := q.k.GetAllListings(sdk.UnwrapSDKContext(ctx))
	if err != nil {
		return nil, status.Error(codes.Internal, err.Error())
	}

	matched := make([]types.Listing, 0, len(all))
	for _, listing := range all {
		if req.Seller != "" && listing.Seller != req.Seller {
			continue
		}
		if req.Kind != types.ListingKind_LISTING_KIND_UNSPECIFIED && listing.Kind != req.Kind {
			continue
		}
		if !req.IncludeRetired && listing.State == types.ListingState_LISTING_STATE_RETIRED {
			continue
		}
		matched = append(matched, listing)
	}

	limit := req.Limit
	if limit == 0 {
		limit = defaultListingPageLimit
	}
	if limit > maxListingPageLimit {
		limit = maxListingPageLimit
	}

	start := clampOffset(req.Offset, uint64(len(matched)))
	end := start + limit
	if end > uint64(len(matched)) {
		end = uint64(len(matched))
	}

	return &types.QueryListingsResponse{Listings: matched[start:end], Total: uint64(len(matched))}, nil
}

func (q queryServer) ListingSeq(ctx context.Context, _ *types.QueryListingSeqRequest) (*types.QueryListingSeqResponse, error) {
	seq, err := q.k.ListingSeq.Peek(sdk.UnwrapSDKContext(ctx))
	if err != nil {
		return nil, status.Error(codes.Internal, err.Error())
	}
	return &types.QueryListingSeqResponse{Seq: seq}, nil
}

// The module walks its own store rather than keeping a search index, so a page
// is bounded to keep a query from returning the whole catalog in one message.
const (
	defaultListingPageLimit = 50
	maxListingPageLimit     = 200
)

func clampOffset(offset, length uint64) uint64 {
	if offset > length {
		return length
	}
	return offset
}
