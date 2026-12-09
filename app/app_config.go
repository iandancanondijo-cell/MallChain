package app

import (
	"time"

	_ "marketplace/x/badge/module"
	badgemoduletypes "marketplace/x/badge/types"
	crosschainmoduletypes "marketplace/x/crosschain/types"
	dexmoduletypes "marketplace/x/dex/types"
	_ "marketplace/x/edu/module"
	edumoduletypes "marketplace/x/edu/types"
	governancemoduletypes "marketplace/x/governance/types"
	_ "marketplace/x/mallcoin/module"
	mallcoinmoduletypes "marketplace/x/mallcoin/types"
	_ "marketplace/x/mallpoints/module"
	mallpointsmoduletypes "marketplace/x/mallpoints/types"
	marketplacemoduletypes "marketplace/x/marketplace/types"
	_ "marketplace/x/mlcoin/module"
	mlcoinmoduletypes "marketplace/x/mlcoin/types"
	vaultmoduletypes "marketplace/x/vault/types"
	wasmmoduletypes "marketplace/x/wasm/types"
	wasmbridgemoduletypes "marketplace/x/wasmbridge/types"

	runtimev1alpha1 "cosmossdk.io/api/cosmos/app/runtime/v1alpha1"
	appv1alpha1 "cosmossdk.io/api/cosmos/app/v1alpha1"
	authmodulev1 "cosmossdk.io/api/cosmos/auth/module/v1"
	authzmodulev1 "cosmossdk.io/api/cosmos/authz/module/v1"
	bankmodulev1 "cosmossdk.io/api/cosmos/bank/module/v1"
	circuitmodulev1 "cosmossdk.io/api/cosmos/circuit/module/v1"
	consensusmodulev1 "cosmossdk.io/api/cosmos/consensus/module/v1"
	distrmodulev1 "cosmossdk.io/api/cosmos/distribution/module/v1"
	epochsmodulev1 "cosmossdk.io/api/cosmos/epochs/module/v1"
	evidencemodulev1 "cosmossdk.io/api/cosmos/evidence/module/v1"
	feegrantmodulev1 "cosmossdk.io/api/cosmos/feegrant/module/v1"
	genutilmodulev1 "cosmossdk.io/api/cosmos/genutil/module/v1"
	govmodulev1 "cosmossdk.io/api/cosmos/gov/module/v1"
	groupmodulev1 "cosmossdk.io/api/cosmos/group/module/v1"
	mintmodulev1 "cosmossdk.io/api/cosmos/mint/module/v1"
	nftmodulev1 "cosmossdk.io/api/cosmos/nft/module/v1"
	paramsmodulev1 "cosmossdk.io/api/cosmos/params/module/v1"
	slashingmodulev1 "cosmossdk.io/api/cosmos/slashing/module/v1"
	stakingmodulev1 "cosmossdk.io/api/cosmos/staking/module/v1"
	txconfigv1 "cosmossdk.io/api/cosmos/tx/config/v1"
	upgrademodulev1 "cosmossdk.io/api/cosmos/upgrade/module/v1"
	vestingmodulev1 "cosmossdk.io/api/cosmos/vesting/module/v1"
	"cosmossdk.io/depinject/appconfig"
	_ "cosmossdk.io/x/circuit" // import for side-effects
	circuittypes "cosmossdk.io/x/circuit/types"
	_ "cosmossdk.io/x/evidence" // import for side-effects
	evidencetypes "cosmossdk.io/x/evidence/types"
	"cosmossdk.io/x/feegrant"
	_ "cosmossdk.io/x/feegrant/module" // import for side-effects
	"cosmossdk.io/x/nft"
	_ "cosmossdk.io/x/nft/module" // import for side-effects
	_ "cosmossdk.io/x/upgrade"    // import for side-effects
	upgradetypes "cosmossdk.io/x/upgrade/types"
	"github.com/cosmos/cosmos-sdk/runtime"
	_ "github.com/cosmos/cosmos-sdk/x/auth/tx/config" // import for side-effects
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	_ "github.com/cosmos/cosmos-sdk/x/auth/vesting" // import for side-effects
	vestingtypes "github.com/cosmos/cosmos-sdk/x/auth/vesting/types"
	"github.com/cosmos/cosmos-sdk/x/authz"
	_ "github.com/cosmos/cosmos-sdk/x/authz/module" // import for side-effects
	_ "github.com/cosmos/cosmos-sdk/x/bank"         // import for side-effects
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	_ "github.com/cosmos/cosmos-sdk/x/consensus" // import for side-effects
	consensustypes "github.com/cosmos/cosmos-sdk/x/consensus/types"
	_ "github.com/cosmos/cosmos-sdk/x/distribution" // import for side-effects
	distrtypes "github.com/cosmos/cosmos-sdk/x/distribution/types"
	_ "github.com/cosmos/cosmos-sdk/x/epochs" // import for side-effects
	epochstypes "github.com/cosmos/cosmos-sdk/x/epochs/types"
	genutiltypes "github.com/cosmos/cosmos-sdk/x/genutil/types"
	_ "github.com/cosmos/cosmos-sdk/x/gov" // import for side-effects
	govtypes "github.com/cosmos/cosmos-sdk/x/gov/types"
	"github.com/cosmos/cosmos-sdk/x/group"
	_ "github.com/cosmos/cosmos-sdk/x/group/module" // import for side-effects
	_ "github.com/cosmos/cosmos-sdk/x/mint"         // import for side-effects
	minttypes "github.com/cosmos/cosmos-sdk/x/mint/types"
	_ "github.com/cosmos/cosmos-sdk/x/params" // import for side-effects
	paramstypes "github.com/cosmos/cosmos-sdk/x/params/types"
	_ "github.com/cosmos/cosmos-sdk/x/slashing" // import for side-effects
	slashingtypes "github.com/cosmos/cosmos-sdk/x/slashing/types"
	_ "github.com/cosmos/cosmos-sdk/x/staking" // import for side-effects
	stakingtypes "github.com/cosmos/cosmos-sdk/x/staking/types"
	icatypes "github.com/cosmos/ibc-go/v10/modules/apps/27-interchain-accounts/types"
	ibctransfertypes "github.com/cosmos/ibc-go/v10/modules/apps/transfer/types"
	ibcexported "github.com/cosmos/ibc-go/v10/modules/core/exported"
	"google.golang.org/protobuf/types/known/durationpb"
)

var (
	moduleAccPerms = []*authmodulev1.ModuleAccountPermission{
		{Account: authtypes.FeeCollectorName},
		{Account: distrtypes.ModuleName},
		{Account: minttypes.ModuleName, Permissions: []string{authtypes.Minter}},
		{Account: stakingtypes.BondedPoolName, Permissions: []string{authtypes.Burner, stakingtypes.ModuleName}},
		{Account: stakingtypes.NotBondedPoolName, Permissions: []string{authtypes.Burner, stakingtypes.ModuleName}},
		{Account: govtypes.ModuleName, Permissions: []string{authtypes.Burner}},
		{Account: nft.ModuleName},
		{Account: ibctransfertypes.ModuleName, Permissions: []string{authtypes.Minter, authtypes.Burner}},
		{Account: icatypes.ModuleName},
		// governance burns a passed proposal's deposit (see
		// x/governance/keeper/proposal_execution.go's ExecuteTreasuryTransfer).
		{Account: governancemoduletypes.ModuleName, Permissions: []string{authtypes.Burner}},
		// mlcoin's EndBlocker (end_blocker.go's DistributeFees) sends
		// accumulated fees from this module's own account to stakers/
		// treasury — SendCoinsFromModuleToAccount PANICS (not just errors)
		// if the sender module account isn't registered here, which is
		// exactly what crashed chain replay at height 12000 the first time
		// DistributeFees ever had a nonzero amount to send (this module's
		// EndBlocker was itself only wired up in an earlier fix this
		// session — see module/module.go's EndBlock).
		{Account: mlcoinmoduletypes.ModuleName, Permissions: []string{authtypes.Minter, authtypes.Burner}},
		// dex, marketplace and crosschain move bank coins inside their own
		// handlers (swap settlement, escrow custody, bridge mint/release).
		// They were missing from this list, so authtypes.GetModuleAddress
		// returned nil for them and every one of those handlers panicked on
		// the nil module account — recovered by baseapp, so the transaction
		// simply failed with an internal error after the sender paid gas.
		// The backend refuses to relay these messages until a node carrying
		// them has been observed on a live block (see
		// backend/src/services/chainCapability.js).
		{Account: dexmoduletypes.ModuleName},
		{Account: marketplacemoduletypes.ModuleName},
		{Account: crosschainmoduletypes.ModuleName, Permissions: []string{authtypes.Minter, authtypes.Burner}},
	}

	blockAccAddrs = []string{
		authtypes.FeeCollectorName,
		distrtypes.ModuleName,
		minttypes.ModuleName,
		stakingtypes.BondedPoolName,
		stakingtypes.NotBondedPoolName,
		nft.ModuleName,
	}

	appConfig = appconfig.Compose(&appv1alpha1.Config{
		Modules: []*appv1alpha1.ModuleConfig{
			{
				Name: runtime.ModuleName,
				Config: appconfig.WrapAny(&runtimev1alpha1.Module{
					AppName: Name,
					PreBlockers: []string{
						upgradetypes.ModuleName,
						authtypes.ModuleName,
					},
					BeginBlockers: []string{
						minttypes.ModuleName,
						distrtypes.ModuleName,
						slashingtypes.ModuleName,
						evidencetypes.ModuleName,
						stakingtypes.ModuleName,
						authz.ModuleName,
						epochstypes.ModuleName,
						ibcexported.ModuleName,
						mallcoinmoduletypes.ModuleName,
						mlcoinmoduletypes.ModuleName,
						mallpointsmoduletypes.ModuleName,
						badgemoduletypes.ModuleName,
						// vault, wasm, wasmbridge, and edu implement
						// appmodule.HasBeginBlocker (no-op bodies, but the
						// interface is satisfied), so SetOrderBeginBlockers
						// requires them listed too — same reasoning as
						// InitGenesis/EndBlockers above.
						edumoduletypes.ModuleName,
						vaultmoduletypes.ModuleName,
						wasmmoduletypes.ModuleName,
						wasmbridgemoduletypes.ModuleName,
					},
					EndBlockers: []string{
						govtypes.ModuleName,
						stakingtypes.ModuleName,
						feegrant.ModuleName,
						group.ModuleName,
						mallcoinmoduletypes.ModuleName,
						mlcoinmoduletypes.ModuleName,
						mallpointsmoduletypes.ModuleName,
						badgemoduletypes.ModuleName,
						// crosschain (bridge-timeout enforcement) and governance
						// (proposal tallying/execution) are registered manually
						// in registerCustomModules() (app/custom_modules.go), but
						// still must be listed here: runtime.App.Load() calls
						// ModuleManager.SetOrderEndBlockers(a.config.EndBlockers...)
						// using this static list, and it panics
						// ("all modules must be defined") if any module already
						// present in ModuleManager.Modules that implements
						// appmodule.HasEndBlocker is missing from it.
						crosschainmoduletypes.ModuleName,
						governancemoduletypes.ModuleName,
						// vault, wasm, wasmbridge, and edu implement
						// appmodule.HasEndBlocker too (no-op bodies).
						edumoduletypes.ModuleName,
						vaultmoduletypes.ModuleName,
						wasmmoduletypes.ModuleName,
						wasmbridgemoduletypes.ModuleName,
					},
					OverrideStoreKeys: []*runtimev1alpha1.StoreKeyConfig{
						{
							ModuleName: authtypes.ModuleName,
							KvStoreKey: "acc",
						},
					},
					InitGenesis: []string{
						consensustypes.ModuleName,
						authtypes.ModuleName,
						banktypes.ModuleName,
						distrtypes.ModuleName,
						stakingtypes.ModuleName,
						slashingtypes.ModuleName,
						govtypes.ModuleName,
						minttypes.ModuleName,
						genutiltypes.ModuleName,
						evidencetypes.ModuleName,
						authz.ModuleName,
						feegrant.ModuleName,
						vestingtypes.ModuleName,
						nft.ModuleName,
						group.ModuleName,
						upgradetypes.ModuleName,
						circuittypes.ModuleName,
						epochstypes.ModuleName,
						ibcexported.ModuleName,
						ibctransfertypes.ModuleName,
						icatypes.ModuleName,
						mallcoinmoduletypes.ModuleName,
						mlcoinmoduletypes.ModuleName,
						mallpointsmoduletypes.ModuleName,
						badgemoduletypes.ModuleName,
						edumoduletypes.ModuleName,
						// Same requirement as EndBlockers above, for modules
						// registered manually in registerCustomModules() that
						// implement HasGenesis/HasABCIGenesis. (wasmbridge and
						// wasm's genesis methods don't trip this check, but are
						// listed anyway for completeness/consistency.)
						crosschainmoduletypes.ModuleName,
						dexmoduletypes.ModuleName,
						governancemoduletypes.ModuleName,
						marketplacemoduletypes.ModuleName,
						wasmbridgemoduletypes.ModuleName,
						wasmmoduletypes.ModuleName,
						vaultmoduletypes.ModuleName,
					},
				}),
			},
			// Standard module configs...
			{Name: authtypes.ModuleName, Config: appconfig.WrapAny(&authmodulev1.Module{
				Bech32Prefix: AccountAddressPrefix,
				ModuleAccountPermissions: moduleAccPerms,
				EnableUnorderedTransactions: true,
			})},
			{Name: vestingtypes.ModuleName, Config: appconfig.WrapAny(&vestingmodulev1.Module{})},
			{Name: banktypes.ModuleName, Config: appconfig.WrapAny(&bankmodulev1.Module{
				BlockedModuleAccountsOverride: blockAccAddrs,
			})},
			{Name: stakingtypes.ModuleName, Config: appconfig.WrapAny(&stakingmodulev1.Module{})},
			{Name: slashingtypes.ModuleName, Config: appconfig.WrapAny(&slashingmodulev1.Module{})},
			{Name: "tx", Config: appconfig.WrapAny(&txconfigv1.Config{})},
			{Name: genutiltypes.ModuleName, Config: appconfig.WrapAny(&genutilmodulev1.Module{})},
			{Name: authz.ModuleName, Config: appconfig.WrapAny(&authzmodulev1.Module{})},
			{Name: upgradetypes.ModuleName, Config: appconfig.WrapAny(&upgrademodulev1.Module{})},
			{Name: distrtypes.ModuleName, Config: appconfig.WrapAny(&distrmodulev1.Module{})},
			{Name: evidencetypes.ModuleName, Config: appconfig.WrapAny(&evidencemodulev1.Module{})},
			{Name: minttypes.ModuleName, Config: appconfig.WrapAny(&mintmodulev1.Module{})},
			{Name: group.ModuleName, Config: appconfig.WrapAny(&groupmodulev1.Module{
				MaxExecutionPeriod: durationpb.New(time.Second * 1209600),
				MaxMetadataLen:     255,
			})},
			{Name: nft.ModuleName, Config: appconfig.WrapAny(&nftmodulev1.Module{})},
			{Name: feegrant.ModuleName, Config: appconfig.WrapAny(&feegrantmodulev1.Module{})},
			{Name: govtypes.ModuleName, Config: appconfig.WrapAny(&govmodulev1.Module{})},
			{Name: consensustypes.ModuleName, Config: appconfig.WrapAny(&consensusmodulev1.Module{})},
			{Name: circuittypes.ModuleName, Config: appconfig.WrapAny(&circuitmodulev1.Module{})},
			{Name: paramstypes.ModuleName, Config: appconfig.WrapAny(&paramsmodulev1.Module{})},
			{Name: epochstypes.ModuleName, Config: appconfig.WrapAny(&epochsmodulev1.Module{})},
			{Name: mallcoinmoduletypes.ModuleName, Config: appconfig.WrapAny(&mallcoinmoduletypes.Module{})},
			{Name: mlcoinmoduletypes.ModuleName, Config: appconfig.WrapAny(&mlcoinmoduletypes.Module{})},
			{Name: mallpointsmoduletypes.ModuleName, Config: appconfig.WrapAny(&mallpointsmoduletypes.Module{})},
			{Name: badgemoduletypes.ModuleName, Config: appconfig.WrapAny(&badgemoduletypes.Module{})},
			{Name: edumoduletypes.ModuleName, Config: appconfig.WrapAny(&edumoduletypes.Module{})},
			// Note: crosschain, governance, dex, marketplace, wasmbridge, wasm,
			// and vault are all registered manually in registerCustomModules()
			// (app/custom_modules.go). The others here predate/don't use the
			// app-config-v2 depinject Module config pattern; vault's own
			// module.pb.go doesn't carry a valid cosmos.app.v1alpha1.module
			// extension (a pre-existing defect, not something regenerating it
			// fixes — see x/vault/module/module.go's IsOnePerModuleType comment),
			// which makes depinject.appconfig.Compose() panic unconditionally
			// for the whole app the moment x/vault/module is registered via
			// appconfig.Register, regardless of whether it's listed here.
		},
	})
)