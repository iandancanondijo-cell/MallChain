package app

import (
	"context"
	"fmt"

	storetypes "cosmossdk.io/store/types"
	upgradetypes "cosmossdk.io/x/upgrade/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/module"

	crosschainmoduletypes "marketplace/x/crosschain/types"
)

// Chain upgrades (governance-approved software-upgrade proposals) need a
// handler registered for the plan's exact name *before* the chain reaches
// the scheduled upgrade height — without one, x/upgrade halts the node at
// that height with "UPGRADE ... NEEDED" and refuses to proceed, which is
// the safe failure mode but means no in-place upgrade has ever actually
// been prepared or tested for this chain.
//
// TEMPLATE — not a real upgrade. "v2" is a placeholder name so this
// compiles and has test coverage; nothing currently schedules a v2 plan.
// When a real upgrade is planned:
//  1. Copy this pattern under a new name matching the exact plan name the
//     governance proposal will use.
//  2. Add real logic to the handler below — e.g. app.BadgeKeeper.SetParams(...)
//     for a new param, or nothing at all if the upgrade only bumps consensus
//     version with no state changes.
//  3. If any module's store layout changed (added/renamed a module), add a
//     case for the new plan name in setupUpgradeStoreLoaders below with its
//     storetypes.StoreUpgrades — a bare version bump with no store changes
//     needs no entry there.
//  4. Delete the old template registration once the upgrade has actually
//     happened on every network that needs it (mainnet included) — keeping
//     handlers for upgrades already past their height around forever is
//     dead weight, not safety.
const upgradeNameV2 = "v2"

// upgradeNameCrosschainICS20 is a prepared, unscheduled migration for chains
// that already contain crosschain v1 state but do not yet contain its custody
// module account. It repairs legacy Mallcoin pricing state before the new
// pricing code runs. The crosschain KV store already exists in the supported
// legacy binary, so this plan must not mark it as Added: doing so resets the
// store's expected initial version and makes IAVL reject its existing history.
const upgradeNameCrosschainICS20 = "crosschain-ics20-v2"

func (app *App) setupUpgradeHandlers() {
	app.UpgradeKeeper.SetUpgradeHandler(
		upgradeNameV2,
		func(ctx context.Context, _ upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
			// No state migration needed for this template — a real upgrade
			// with new module state would call the relevant keeper's
			// migration/init logic here before returning the version map.
			return app.ModuleManager.RunMigrations(ctx, app.Configurator(), fromVM)
		},
	)
	app.UpgradeKeeper.SetUpgradeHandler(
		upgradeNameCrosschainICS20,
		func(ctx context.Context, _ upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
			return app.applyCrosschainICS20Upgrade(ctx, fromVM)
		},
	)
}

// applyCrosschainICS20Upgrade performs the state corrections before consensus
// migrations. Account preparation deliberately runs first: an address collision
// must abort without changing prices or activity counters. Pricing normalization
// then clamps a depressed legacy quote and resets stale lifetime activity so the
// first empty pricing tick cannot ratchet the repaired quote upward.
func (app *App) applyCrosschainICS20Upgrade(ctx context.Context, fromVM module.VersionMap) (module.VersionMap, error) {
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	if err := app.ensureCrosschainModuleAccount(sdkCtx); err != nil {
		return nil, fmt.Errorf("prepare crosschain custody account: %w", err)
	}
	if err := app.MlcoinKeeper.NormalizePricingState(sdkCtx); err != nil {
		return nil, fmt.Errorf("normalize Mallcoin pricing state: %w", err)
	}
	return app.ModuleManager.RunMigrations(ctx, app.Configurator(), fromVM)
}

// ensureCrosschainModuleAccount is idempotent and refuses to overwrite an
// unrelated account at the deterministic crosschain module address. The bridge
// needs a normal module account with no mint/burn authority: ICS-20 owns token
// escrow, voucher burning, and refunds.
func (app *App) ensureCrosschainModuleAccount(ctx sdk.Context) error {
	address, permissions := app.AuthKeeper.GetModuleAddressAndPermissions(crosschainmoduletypes.ModuleName)
	if address.Empty() {
		return fmt.Errorf("crosschain module account is not configured")
	}
	if len(permissions) != 0 {
		return fmt.Errorf("crosschain module account must not have mint or burn permissions")
	}

	account := app.AuthKeeper.GetAccount(ctx, address)
	if account == nil {
		moduleAccount := app.AuthKeeper.GetModuleAccount(ctx, crosschainmoduletypes.ModuleName)
		if moduleAccount == nil || !moduleAccount.GetAddress().Equals(address) {
			return fmt.Errorf("failed to create crosschain module account")
		}
		return nil
	}

	moduleAccount, ok := account.(sdk.ModuleAccountI)
	if !ok || moduleAccount.GetName() != crosschainmoduletypes.ModuleName {
		return fmt.Errorf("address %s is occupied by an account other than the crosschain module account", address)
	}
	return nil
}

// setupUpgradeStoreLoaders wires baseapp's store loader to add/rename/delete
// KVStore keys at the exact height a store-changing upgrade takes effect.
// Without this, adding a new module in an upgrade would panic on restart
// ("store does not exist") because nothing ever told baseapp's multistore to
// mount it — SetUpgradeHandler alone only runs in-state migrations, it does
// not touch the underlying store layout.
//
// This must run before app.Load() (see the call site in app.go) since it
// configures *how* the multistore loads, not something that can be patched
// in afterward.
//
// Safe to call unconditionally on every startup: ReadUpgradeInfoFromDisk
// returns a zero-value Plan (Name="", Height=0) when no upgrade has ever
// been applied on this node, which matches no case below and leaves
// baseapp's default store loader untouched.
func (app *App) setupUpgradeStoreLoaders() {
	upgradeInfo, err := app.UpgradeKeeper.ReadUpgradeInfoFromDisk()
	if err != nil {
		panic(fmt.Sprintf("failed to read upgrade info from disk: %s", err))
	}

	if app.UpgradeKeeper.IsSkipHeight(upgradeInfo.Height) {
		return
	}

	storeUpgrades := storeUpgradesForUpgrade(upgradeInfo.Name)
	if storeUpgrades != nil {
		app.SetStoreLoader(upgradetypes.UpgradeStoreLoader(upgradeInfo.Height, storeUpgrades))
	}
}

func storeUpgradesForUpgrade(name string) *storetypes.StoreUpgrades {
	switch name {
	case upgradeNameCrosschainICS20:
		// The supported legacy binary already mounts the crosschain store.
		// Marking it Added here sets an IAVL initial version above its existing
		// first version and prevents the upgraded node from loading at all.
		// A future upgrade for a chain predating the module needs a distinct
		// plan name and an explicit Added entry for that chain topology.
		return nil
	default:
		return nil
	}
}
