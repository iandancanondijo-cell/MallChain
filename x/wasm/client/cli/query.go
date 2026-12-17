package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strconv"

	"github.com/spf13/cobra"

	"github.com/cosmos/cosmos-sdk/client"
	"github.com/cosmos/cosmos-sdk/client/flags"

	"marketplace/x/wasm/types"
)

func GetQueryCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "wasm",
		Short: "Wasm contract query subcommands",
	}

	cmd.AddCommand(
		CmdQueryContract(),
		CmdListContracts(),
		CmdGetCode(),
	)

	return cmd
}

func CmdQueryContract() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "contract [contract-address] [query-msg-or-file]",
		Short: "Query a wasm contract",
		Args:  cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			clientCtx, err := client.GetClientQueryContext(cmd)
			if err != nil {
				return err
			}

			query := []byte(args[1])
			if !json.Valid(query) {
				bz, err := os.ReadFile(args[1])
				if err != nil {
					return fmt.Errorf("query is neither inline JSON nor a readable file: %w", err)
				}
				if !json.Valid(bz) {
					return fmt.Errorf("%s does not contain valid JSON", args[1])
				}
				query = bz
			}

			res, err := types.NewQueryClient(clientCtx).Contract(context.Background(), &types.QueryContractRequest{
				ContractAddress: args[0],
				Query:           query,
			})
			if err != nil {
				return err
			}
			return clientCtx.PrintProto(res)
		},
	}

	flags.AddQueryFlagsToCmd(cmd)

	return cmd
}

func CmdListContracts() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "contracts",
		Short: "List all contracts",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			clientCtx, err := client.GetClientQueryContext(cmd)
			if err != nil {
				return err
			}

			res, err := types.NewQueryClient(clientCtx).AllContracts(context.Background(), &types.QueryAllContractsRequest{})
			if err != nil {
				return err
			}
			return clientCtx.PrintProto(res)
		},
	}

	flags.AddQueryFlagsToCmd(cmd)

	return cmd
}

func CmdGetCode() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "code [code-id]",
		Short: "Get contract code by ID",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if _, err := strconv.ParseUint(args[0], 10, 64); err != nil {
				return fmt.Errorf("invalid code id %q: %w", args[0], err)
			}
			return fmt.Errorf("the x/wasm query service exposes contracts, not raw code bytes; code %s cannot be fetched over the query RPC", args[0])
		},
	}

	flags.AddQueryFlagsToCmd(cmd)

	return cmd
}
