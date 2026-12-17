package keeper

import (
	"context"
	"encoding/json"
	"errors"

	"cosmossdk.io/collections"

	"marketplace/x/wasm/types"
)

func (k Keeper) GetParams(ctx context.Context) (types.Params, error) {
	bz, err := k.Params.Get(ctx)
	if err != nil {
		if errors.Is(err, collections.ErrNotFound) {
			return types.DefaultParams(), nil
		}
		return types.Params{}, err
	}
	if len(bz) == 0 {
		return types.DefaultParams(), nil
	}
	var params types.Params
	if err := json.Unmarshal(bz, &params); err != nil {
		return types.Params{}, err
	}
	return params, nil
}

func (k Keeper) SetParams(ctx context.Context, params types.Params) error {
	if err := params.Validate(); err != nil {
		return err
	}
	bz, err := json.Marshal(params)
	if err != nil {
		return err
	}
	return k.Params.Set(ctx, bz)
}

// GetAuthority returns the address allowed to execute MsgUpdateParams — the
// governance module account.
func (k Keeper) GetAuthority() string {
	return k.authority
}
