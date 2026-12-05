#!/usr/bin/env python3
"""Build an isolated, throwaway chain home to dry-run MsgBurnMallcoin.

Nothing here touches the live node: a new chain-id, a freshly generated
validator key, a freshly generated node key, a separate home and separate
ports. The genesis starts from the live genesis so every marketplace module
initialises exactly as it does in production, then one funded account is
added whose mnemonic the backend can sign a real burn with.

Usage: burn-dryrun-genesis.py <identity.json> <live home> <dry-run home>
"""
import copy
import json
import os
import re
import sys
from datetime import datetime, timezone

DRY_CHAIN_ID = "burn-dryrun-1"
DRY_RPC = "28657"
DRY_P2P = "28656"
DRY_API = "1337"

# The throwaway account: enough stake to pay gas, and a MLCNS ledger balance
# big enough that a 30%-of-a-sale burn is a meaningful number.
STAKE_FOR_GAS = "500000000"        # 500 stake (10^6 per stake)
MLCNS_BALANCE = "1000000000000"    # 1,000,000 MLCNS in base units


def main(identity_path, live_home, dry_home):
    identity = json.load(open(identity_path))
    acct = identity["account"]
    val = identity["validator"]

    live_cfg = os.path.join(live_home, "config")
    genesis = json.load(open(os.path.join(live_cfg, "genesis.json")))
    g = copy.deepcopy(genesis)

    g["chain_id"] = DRY_CHAIN_ID
    g["genesis_time"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    g["app_hash"] = ""

    app = g["app_state"]

    # --- auth: register the account so GetAccount/sequence resolution works
    accounts = app["auth"]["accounts"]
    numbers = [int(a.get("account_number", 0)) for a in accounts]
    accounts.append({
        "@type": "/cosmos.auth.v1beta1.BaseAccount",
        "address": acct["address"],
        "pub_key": {"@type": "/cosmos.crypto.secp256k1.PubKey", "key": acct["pubkeyBase64"]},
        "account_number": str(max(numbers) + 1),
        "sequence": "0",
    })

    # --- bank: gas money, and keep the recorded supply honest
    balances = app["bank"]["balances"]
    balances.append({"address": acct["address"], "coins": [{"denom": "stake", "amount": STAKE_FOR_GAS}]})
    for coin in app["bank"].get("supply", []):
        if coin["denom"] == "stake":
            coin["amount"] = str(int(coin["amount"]) + int(STAKE_FOR_GAS))

    # --- mlcoin: the ledger balance the burn debits, in base units
    ml = app["mlcoin"]
    ml["wallet_balance_map"].append({
        "index": acct["address"],
        "address": acct["address"],
        "balance": MLCNS_BALANCE,
        "locked": "0",
        "unlock_time": "0",
    })
    ml["emission_state"]["circulating"] = MLCNS_BALANCE
    ml["emission_state"]["burned_total"] = "0"

    # --- staking: the new consensus key signs this throwaway network
    if app["staking"]["validators"]:
        app["staking"]["validators"][0]["consensus_pubkey"]["key"] = val["pubKeyBase64"]
        app["staking"]["validators"][0]["description"]["moniker"] = "burndry"
        app["staking"]["validators"][0]["description"]["details"] = "isolated MsgBurnMallcoin dry-run validator"

    # CometBFT's own genesis validator set (top-level `consensus.validators`)
    # must agree with what the staking module reports during InitChain, or the
    # handshake fails with "genesisValidators[0] != req.Validators[0]".
    for cmt_val in g["consensus"]["validators"]:
        cmt_val["pub_key"]["value"] = val["pubKeyBase64"]
        cmt_val["address"] = val["addressHex"]
        cmt_val["name"] = "burndry"

    # x/slashing keeps a signing record per consensus address. The live
    # genesis carries the live validator's, and the dry-run validator is a
    # different key, so the first EndBlocker would panic with
    # "no validator signing info found" and halt consensus.
    start_height = str(int(g.get("initial_height", 1)) - 1)
    old_cons = None
    for entry in app["slashing"].get("signing_infos", []):
        info = entry.get("validator_signing_info") or {}
        old_cons = old_cons or entry.get("address") or info.get("address")
        entry["address"] = val["consensusAddress"]
        if info:
            info["address"] = val["consensusAddress"]
            info["start_height"] = start_height

    # Retag the chain-id everywhere it appears inside module state, and take
    # the old consensus address with it (evidence and the marketplace modules
    # can hold copies that are not worth chasing field by field).
    text = json.dumps(g).replace("mallchain-1", DRY_CHAIN_ID)
    if old_cons and old_cons != val["consensusAddress"]:
        text = text.replace(old_cons, val["consensusAddress"])
    g = json.loads(text)

    os.makedirs(os.path.join(dry_home, "config"), exist_ok=True)
    os.makedirs(os.path.join(dry_home, "data"), exist_ok=True)
    with open(os.path.join(dry_home, "config", "genesis.json"), "w") as fh:
        json.dump(g, fh, indent=2)

    # --- validator + node keys for the dry-run network
    # CometBFT's FilePV/NodeKey JSON is the legacy amino-style envelope:
    # {"address": HEX, "pub_key": {"type": "tendermint/PubKeyEd25519", "value": B64}}
    # (the `pub_key_ed25519` form is only used in the JSON *hashes*, not here).
    pv = {
        "address": val["addressHex"],
        "pub_key": {"type": "tendermint/PubKeyEd25519", "value": val["pubKeyBase64"]},
        "priv_key": {"type": "tendermint/PrivKeyEd25519", "value": val["privKeyBase64"]},
    }
    with open(os.path.join(dry_home, "config", "priv_validator_key.json"), "w") as fh:
        json.dump(pv, fh, indent=2)
    nk = {"priv_key": {"type": "tendermint/PrivKeyEd25519", "value": identity["node"]["privKeyBase64"]}}
    with open(os.path.join(dry_home, "config", "node_key.json"), "w") as fh:
        json.dump(nk, fh, indent=2)

    # --- config.toml: separate ports, no peering at all
    cfg = open(os.path.join(live_cfg, "config.toml")).read()
    cfg = cfg.replace('laddr = "tcp://127.0.0.1:26657"', f'laddr = "tcp://127.0.0.1:{DRY_RPC}"')
    cfg = cfg.replace('laddr = "tcp://0.0.0.0:26656"', f'laddr = "tcp://127.0.0.1:{DRY_P2P}"')
    cfg = re.sub(r'^moniker = .*$', 'moniker = "burndry"', cfg, flags=re.M)
    cfg = re.sub(r'^seeds = .*$', 'seeds = ""', cfg, flags=re.M)
    cfg = re.sub(r'^persistent_peers = .*$', 'persistent_peers = ""', cfg, flags=re.M)
    cfg = re.sub(r'^pex = .*$', 'pex = false', cfg, flags=re.M)
    cfg = re.sub(r'^addr_book_strict = .*$', 'addr_book_strict = false', cfg, flags=re.M)
    cfg = re.sub(r'^allow_duplicate_ip = .*$', 'allow_duplicate_ip = false', cfg, flags=re.M)
    with open(os.path.join(dry_home, "config", "config.toml"), "w") as fh:
        fh.write(cfg)

    # --- app.toml: REST on its own port, gRPC off (it contends with the API)
    app_cfg = open(os.path.join(live_cfg, "app.toml")).read()
    app_cfg = app_cfg.replace('address = "tcp://localhost:1317"', f'address = "tcp://127.0.0.1:{DRY_API}"')
    app_cfg = app_cfg.replace('address = "localhost:9090"', 'address = "localhost:9290"')
    app_cfg = re.sub(r'^(\[grpc\][\s\S]{0,400}?)enabled = true', r'\1enabled = false', app_cfg, count=1)
    with open(os.path.join(dry_home, "config", "app.toml"), "w") as fh:
        fh.write(app_cfg)

    print(f"dry-run home: {dry_home}")
    print(f"chain-id    : {g['chain_id']}")
    print(f"burn signer : {acct['address']}  ({int(MLCNS_BALANCE) // 10**6:,} MLCNS ledger, {int(STAKE_FOR_GAS) / 10**6:,} stake)")
    print(f"ports       : rpc {DRY_RPC}, p2p {DRY_P2P}, api {DRY_API}")
    print(f"consensus   : {val['consensusAddress']}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2], sys.argv[3])
