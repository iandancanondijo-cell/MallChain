package keeper

import (
	"context"
	"errors"
	"fmt"

	"cosmossdk.io/collections"
	sdk "github.com/cosmos/cosmos-sdk/types"

	"marketplace/x/mlcoin/types"
)

// ConversionWindowState is the on-chain record of whether the Mallpoints ->
// Mallcoin conversion window is open right now, and for whom.
//
// Before this existed, updateConversionWindows computed the dates, then
// threw the answer away: it stored a prose label in
// ActivityMetrics.CurrentPeriod and left the comment
// "this would need a cross-module call or event" in place, while x/mallpoints
// independently re-derived the same dates from its own ModuleIntervals copy.
// Two modules kept two calendars and nothing said which one won — so a params
// update on one side silently changed who could convert while the other side's
// published status kept saying something else.
//
// mlcoin is the module that already runs the calendar tick, so it publishes the
// state here and mallpoints asks. The dependency direction matters: mallpoints
// already holds an mlcoin keeper reference (its MlcoinKeeper expected-interface),
// while mlcoin must not hold a mallpoints reference — that pairing would create
// a keeper construction cycle depinject cannot satisfy. Publishing from mlcoin
// and reading from mallpoints is the only direction that closes the loop
// without an import cycle.
type ConversionWindowState struct {
	// BadgeWindowOpen is the monthly window for badge holders.
	BadgeWindowOpen bool `json:"badge_window_open"`
	// AllUsersWindowOpen is the once-a-year window for everyone else.
	AllUsersWindowOpen bool `json:"all_users_window_open"`
	// BadgeDayOfMonth / AllUsersMonth / AllUsersDayOfMonth record the schedule
	// the verdict came from, so a reader can tell "closed today" apart from
	// "configured to a day that never arrives".
	BadgeDayOfMonth    uint64 `json:"badge_day_of_month"`
	AllUsersMonth      uint64 `json:"all_users_month"`
	AllUsersDayOfMonth uint64 `json:"all_users_day_of_month"`
	// LastUpdateHeight/Time identify the tick that produced this verdict. A
	// stale stamp means the EndBlocker tick is not running, which is the
	// difference between an accurate "closed" and a frozen one.
	LastUpdateHeight int64 `json:"last_update_height"`
	LastUpdateTime   int64 `json:"last_update_time"`
}

// PositionLabel is the short human-readable period name, kept for the
// compatibility of anything that already reads ActivityMetrics.CurrentPeriod.
func (w ConversionWindowState) PositionLabel() string {
	switch {
	case w.BadgeWindowOpen:
		return fmt.Sprintf("badge_conversion_day_%d", w.BadgeDayOfMonth)
	case w.AllUsersWindowOpen:
		return fmt.Sprintf("all_users_conversion_%d_%d", w.AllUsersMonth, w.AllUsersDayOfMonth)
	default:
		return "closed"
	}
}

// updateConversionWindowState evaluates the conversion calendar and persists
// the verdict. Called from the EndBlocker conversion tick.
func (k Keeper) updateConversionWindowState(ctx context.Context) (ConversionWindowState, error) {
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	now := sdkCtx.BlockTime()

	intervals, err := k.GetModuleIntervals(ctx)
	if err != nil {
		return ConversionWindowState{}, err
	}

	// Resolve through EffectiveConversionDays: this record predates the fields,
	// so an un-migrated store reads back zeros, and zeros would publish a
	// permanently-closed window while x/mallpoints' own copy still allows the
	// 15th. Same fallback on both sides is what keeps the verdict trustworthy.
	badgeDay, nonBadgeMonth, nonBadgeDay := intervals.EffectiveConversionDays()

	state := ConversionWindowState{
		BadgeDayOfMonth:    badgeDay,
		AllUsersMonth:      nonBadgeMonth,
		AllUsersDayOfMonth: nonBadgeDay,
		LastUpdateHeight:   sdkCtx.BlockHeight(),
		LastUpdateTime:     now.Unix(),
	}

	// A zero day/month in params would never match any date, which reads as a
	// permanently closed window. Record it as configured rather than guessing.
	if badgeDay > 0 && uint64(now.Day()) == badgeDay {
		state.BadgeWindowOpen = true
	}
	if nonBadgeMonth > 0 &&
		uint64(now.Month()) == nonBadgeMonth &&
		uint64(now.Day()) == nonBadgeDay {
		state.AllUsersWindowOpen = true
	}

	if err := k.ConversionWindowStates.Set(ctx, state); err != nil {
		return ConversionWindowState{}, err
	}
	return state, nil
}

// GetConversionWindowState returns the published window state. A chain that has
// not yet run a conversion tick returns ErrNotFound, which callers must treat as
// "no verdict published" rather than "closed" — that distinction is why this
// returns an error instead of a zero value.
func (k Keeper) GetConversionWindowState(ctx context.Context) (ConversionWindowState, error) {
	state, err := k.ConversionWindowStates.Get(ctx)
	if err != nil {
		if errors.Is(err, collections.ErrNotFound) {
			return ConversionWindowState{}, collections.ErrNotFound
		}
		return ConversionWindowState{}, err
	}
	return state, nil
}

// ConversionWindowOpen answers the only question x/mallpoints actually has: may
// this holder convert right now. Returning the reason as a string alongside the
// boolean lets the converting module report WHY a window was closed instead of
// re-deriving the calendar a second time, which is what the duplicate date math
// in x/mallpoints was really doing.
//
// This is the cross-module call the conversion-window TODO said was missing. It
// runs in the legal dependency direction: mallpoints already depends on mlcoin.
//
// published=false means mlcoin has no verdict yet (no tick has run); the caller
// must fall back to its own schedule rather than treat silence as a refusal.
func (k Keeper) ConversionWindowOpen(ctx context.Context, hasBadge bool) (open bool, reason string, published bool) {
	state, err := k.GetConversionWindowState(ctx)
	if err != nil {
		if errors.Is(err, collections.ErrNotFound) {
			return false, "no conversion window published yet", false
		}
		return false, fmt.Sprintf("conversion window unreadable: %v", err), false
	}

	if hasBadge {
		if state.BadgeWindowOpen {
			return true, fmt.Sprintf("badge conversion day %d", state.BadgeDayOfMonth), true
		}
		return false, fmt.Sprintf("badge window closed, configured for day %d of the month", state.BadgeDayOfMonth), true
	}

	if state.AllUsersWindowOpen {
		return true, fmt.Sprintf("all-users conversion window %d/%d", state.AllUsersMonth, state.AllUsersDayOfMonth), true
	}
	return false, fmt.Sprintf("all-users window closed, configured for %d/%d", state.AllUsersMonth, state.AllUsersDayOfMonth), true
}

// EmitWindowDivergence reports a conversion-window disagreement between this
// module's published verdict and a caller's own schedule. The event shape lives
// in x/mlcoin/types (NewWindowDivergenceEvent) so x/mallpoints can emit the
// identical event for a divergence it notices, without importing this keeper
// package.
func EmitWindowDivergence(ctx context.Context, holder string, hasBadge bool, localOpen bool, mlcoinOpen bool, mlcoinPublished bool, mlcoinReason string) {
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	sdkCtx.EventManager().EmitEvent(
		types.NewWindowDivergenceEvent(holder, hasBadge, localOpen, mlcoinOpen, mlcoinPublished, mlcoinReason),
	)
}
