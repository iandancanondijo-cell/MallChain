package cli

import (
	"encoding/json"
	"os"

	"github.com/spf13/cobra"

	"github.com/cosmos/cosmos-sdk/client"
	"github.com/cosmos/cosmos-sdk/client/flags"
	"github.com/cosmos/cosmos-sdk/client/tx"
	sdk "github.com/cosmos/cosmos-sdk/types"

	"marketplace/x/crosschain/types"
)

func CmdInitiateBridgeTransfer() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "initiate-bridge-transfer [recipient] [amount] [destination-chain]",
		Short: "Initiate a cross-chain bridge transfer",
		Args:  cobra.ExactArgs(3),
		RunE: func(cmd *cobra.Command, args []string) (err error) {
			argRecipient := args[0]
			argAmount := args[1]
			argDestinationChain := args[2]

			clientCtx, err := client.GetClientTxContext(cmd)
			if err != nil {
				return err
			}

			amount, err := sdk.ParseCoinNormalized(argAmount)
			if err != nil {
				return err
			}

			msg := types.NewMsgInitiateBridgeTransfer(
				clientCtx.GetFromAddress().String(),
				argRecipient,
				argDestinationChain,
				amount,
			)

			return tx.GenerateOrBroadcastTxCLI(clientCtx, cmd.Flags(), msg)
		},
	}

	flags.AddTxFlagsToCmd(cmd)

	return cmd
}

func CmdSetChainRoute() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "set-chain-route [destination-chain] [route-file]",
		Short: "Configure an authority-approved ICS-20 chain route",
		Args:  cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			clientCtx, err := client.GetClientTxContext(cmd)
			if err != nil {
				return err
			}
			route, err := parseRouteFromFile(args[1])
			if err != nil {
				return err
			}
			msg := types.NewMsgSetChainRoute(clientCtx.GetFromAddress().String(), args[0], route)
			return tx.GenerateOrBroadcastTxCLI(clientCtx, cmd.Flags(), msg)
		},
	}
	flags.AddTxFlagsToCmd(cmd)
	return cmd
}

func CmdUpdateParams() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "update-params [params-file]",
		Short: "Update the module parameters",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) (err error) {
			argParamsFile := args[0]

			clientCtx, err := client.GetClientTxContext(cmd)
			if err != nil {
				return err
			}

			params, err := parseParamsFromFile(argParamsFile)
			if err != nil {
				return err
			}

			msg := types.NewMsgUpdateParams(
				clientCtx.GetFromAddress().String(),
				params,
			)

			return tx.GenerateOrBroadcastTxCLI(clientCtx, cmd.Flags(), msg)
		},
	}

	flags.AddTxFlagsToCmd(cmd)

	return cmd
}

func parseParamsFromFile(filePath string) (types.Params, error) {
	var params types.Params

	bz, err := os.ReadFile(filePath)
	if err != nil {
		return params, err
	}

	err = json.Unmarshal(bz, &params)
	return params, err
}

func parseRouteFromFile(filePath string) (types.ChainRoute, error) {
	var route types.ChainRoute
	bz, err := os.ReadFile(filePath)
	if err != nil {
		return route, err
	}
	err = json.Unmarshal(bz, &route)
	return route, err
}
