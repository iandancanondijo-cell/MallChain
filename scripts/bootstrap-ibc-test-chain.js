#!/usr/bin/env node
// Bootstrap a throwaway IBC test chain from the live genesis.
//
// The production binary strips the `init`/`keys`/`tx` command groups, so a
// second chain home cannot be created the usual way. This script copies the
// live genesis (the only known-good app_state for all 30 modules), swaps in a
// fresh ed25519 consensus key, renames the chain-id, points every listener at
// its own port, and funds a relayer account straight from genesis.
//
// It never touches blockchain_working: the live home is read-only input.
//
// usage:
//   node scripts/bootstrap-ibc-test-chain.js \
//     --home /home/elle_bryson/mallchain-ibc-a --chain-id mallchain-ibca-1 \
//     --p2p 26666 --rpc 26667 --proxy 26668 --api 1327 --grpc 9190 --pprof 6160 \
//     [--mnemonic-file <path>] [--relayer-address <mall1...>]
//
// Without --relayer-address the script generates/reads a mnemonic file and
// derives the address from it. Output prints addresses only, never secrets.

const fs = require('fs');
const path = require('path');
const { Ed25519, Random, Sha256 } = require('@cosmjs/crypto');
const { bech32 } = require('bech32');
const { DirectSecp256k1HdWallet } = require('@cosmjs/proto-signing');

const REPO = path.resolve(__dirname, '..');
const RELAYER_BALANCE = '1000000000000'; // 1e12 stake — fees are 0 on the test chain

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}

function requireArg(name) {
  const value = arg(name);
  if (!value) {
    console.error(`missing --${name}`);
    process.exit(1);
  }
  return value;
}

function isSectionHeader(line) {
  return /^\s*\[/.test(line);
}

// Replace `key = ...` lines but only inside [section]; keys outside it are
// left alone (app.toml has two `enable = false` lines in different sections).
function patchSection(text, section, replacements) {
  const lines = text.split('\n');
  let inSection = false;
  let applied = 0;
  for (let i = 0; i < lines.length; i++) {
    if (isSectionHeader(lines[i])) {
      inSection = lines[i].trim() === `[${section}]`;
      continue;
    }
    if (!inSection) continue;
    for (const [key, value] of Object.entries(replacements)) {
      const re = new RegExp(`^(\\s*)${key}\\s*=.*$`);
      if (re.test(lines[i])) {
        lines[i] = lines[i].replace(re, `$1${key} = ${value}`);
        applied++;
      }
    }
  }
  if (applied !== Object.keys(replacements).length) {
    throw new Error(`patchSection(${section}): applied ${applied}/${Object.keys(replacements).length}`);
  }
  return lines.join('\n');
}

function replaceUnique(text, pattern, replacement, label) {
  if (!pattern.test(text)) throw new Error(`could not find ${label}`);
  return text.replace(pattern, replacement);
}

async function main() {
  const home = requireArg('home');
  const chainId = requireArg('chain-id');
  const ports = {
    p2p: requireArg('p2p'),
    rpc: requireArg('rpc'),
    proxy: requireArg('proxy'),
    api: requireArg('api'),
    grpc: requireArg('grpc'),
    pprof: arg('pprof', '6060'),
  };

  const configDir = path.join(home, 'config');
  const dataDir = path.join(home, 'data');
  if (fs.existsSync(path.join(configDir, 'genesis.json'))) {
    throw new Error(`${home} already has a genesis — refusing to overwrite`);
  }
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const mnemonicFile = arg('mnemonic-file', path.join(REPO, '.ibc-relayer.mnemonic'));
  let relayerAddress = arg('relayer-address');
  if (!relayerAddress) {
    let mnemonic;
    if (fs.existsSync(mnemonicFile)) {
      mnemonic = fs.readFileSync(mnemonicFile, 'utf8').trim();
    } else {
      mnemonic = (await DirectSecp256k1HdWallet.generate(24, { prefix: 'mall' })).mnemonic;
      fs.writeFileSync(mnemonicFile, `${mnemonic}\n`, { mode: 0o600 });
      fs.chmodSync(mnemonicFile, 0o600);
    }
    const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, { prefix: 'mall' });
    [relayerAddress] = (await wallet.getAccounts()).map((a) => a.address);
  }

  // Fresh consensus + node identities. CometBFT's ed25519 private key is the
  // 32-byte seed followed by the 32-byte public key (64 bytes total).
  const consensus = await Ed25519.makeKeypair(Random.getBytes(32));
  const priv64 = new Uint8Array(64);
  priv64.set(consensus.privkey, 0);
  priv64.set(consensus.pubkey, 32);
  const privB64 = Buffer.from(priv64).toString('base64');
  const pubB64 = Buffer.from(consensus.pubkey).toString('base64');
  const consensusAddressBytes = new Sha256(consensus.pubkey).digest().slice(0, 20);
  const consensusAddress = Buffer.from(consensusAddressBytes)
    .toString('hex')
    .toUpperCase();
  const valconsAddress = bech32.encode('mallvalcons', bech32.toWords(consensusAddressBytes));

  fs.writeFileSync(
    path.join(configDir, 'priv_validator_key.json'),
    JSON.stringify({
      address: consensusAddress,
      pub_key: { type: 'tendermint/PubKeyEd25519', value: pubB64 },
      priv_key: { type: 'tendermint/PrivKeyEd25519', value: privB64 },
    }, null, 2),
    { mode: 0o600 }
  );

  // The live binary's start path loads the validator state file directly and
  // panics if it is missing, so seed a pristine one.
  fs.writeFileSync(
    path.join(dataDir, 'priv_validator_state.json'),
    JSON.stringify({ height: '0', round: 0, step: 0 }, null, 2),
    { mode: 0o600 }
  );

  const node = await Ed25519.makeKeypair(Random.getBytes(32));
  const nodePriv64 = new Uint8Array(64);
  nodePriv64.set(node.privkey, 0);
  nodePriv64.set(node.pubkey, 32);
  fs.writeFileSync(
    path.join(configDir, 'node_key.json'),
    JSON.stringify({
      priv_key: { type: 'tendermint/PrivKeyEd25519', value: Buffer.from(nodePriv64).toString('base64') },
    }, null, 2),
    { mode: 0o600 }
  );

  const liveGenesisPath = path.join(REPO, 'blockchain_working', 'config', 'genesis.json');
  const genesis = JSON.parse(fs.readFileSync(liveGenesisPath, 'utf8'));
  genesis.chain_id = chainId;
  genesis.genesis_time = new Date().toISOString();
  const app = genesis.app_state;
  if (!app.staking || !app.staking.validators || !app.staking.validators[0]) {
    throw new Error('live genesis has no staking validator to rebind');
  }
  // A fresh InitChain requires the top-level validator set to equal what
  // x/staking returns, and for exported genesis that is LastValidatorPowers —
  // the live file's own top-level power is stale, so derive it here.
  const lastPower = app.staking.last_validator_powers?.[0]?.power;
  if (!lastPower) throw new Error('live genesis has no last_validator_powers to mirror');
  // The SDK node reads validators from genesis.consensus.validators; the
  // top-level array is legacy. Keep both in sync.
  const validatorEntry = {
    address: consensusAddress,
    pub_key: { type: 'tendermint/PubKeyEd25519', value: pubB64 },
    power: String(lastPower),
    name: 'validator1',
  };
  genesis.validators = [validatorEntry];
  if (!genesis.consensus) throw new Error('live genesis has no consensus section');
  genesis.consensus.validators = [validatorEntry];
  app.staking.validators[0].consensus_pubkey = {
    '@type': '/cosmos.crypto.ed25519.PubKey',
    key: pubB64,
  };
  // The old consensus identity does not exist on this chain; seed fresh
  // signing state for the new one, otherwise slashing fails on the first
  // FinalizeBlock with "no validator signing info found".
  if (app.slashing) {
    app.slashing.signing_infos = [{
      address: valconsAddress,
      validator_signing_info: {
        address: valconsAddress,
        start_height: '0',
        index_offset: '0',
        jailed_until: '1970-01-01T00:00:00Z',
        tombstoned: false,
        missed_blocks_counter: '0',
      },
    }];
    app.slashing.missed_blocks = [{ address: valconsAddress, missed_blocks: [] }];
  }

  // Fund the relayer account from genesis. Fees on the test chain are 0, but a
  // balance keeps account lookups and any future fee bump painless.
  const accounts = app.auth.accounts;
  if (!accounts.some((a) => a.address === relayerAddress)) {
    const maxNumber = accounts.reduce((max, a) => {
      const n = Number.parseInt(a.account_number, 10);
      return Number.isFinite(n) && n > max ? n : max;
    }, 0);
    accounts.push({
      '@type': '/cosmos.auth.v1beta1.BaseAccount',
      address: relayerAddress,
      pub_key: null,
      account_number: String(maxNumber + 1),
      sequence: '0',
    });
  }
  if (!app.bank.balances.some((b) => b.address === relayerAddress)) {
    app.bank.balances.push({
      address: relayerAddress,
      coins: [{ denom: 'stake', amount: RELAYER_BALANCE }],
    });
  }

  fs.writeFileSync(path.join(configDir, 'genesis.json'), JSON.stringify(genesis, null, 2));

  let configToml = fs.readFileSync(path.join(REPO, 'blockchain_working', 'config', 'config.toml'), 'utf8');
  configToml = replaceUnique(configToml, /^proxy_app = .*$/m, `proxy_app = "tcp://127.0.0.1:${ports.proxy}"`, 'proxy_app');
  configToml = replaceUnique(configToml, /^moniker = .*$/m, `moniker = "ibctest-validator"`, 'moniker');
  configToml = replaceUnique(configToml, /^laddr = "tcp:\/\/127\.0\.0\.1:26657".*$/m, `laddr = "tcp://127.0.0.1:${ports.rpc}"`, 'rpc laddr');
  configToml = replaceUnique(configToml, /^pprof_laddr = .*$/m, `pprof_laddr = "localhost:${ports.pprof}"`, 'pprof_laddr');
  configToml = replaceUnique(configToml, /^laddr = "tcp:\/\/0\.0\.0\.0:26656".*$/m, `laddr = "tcp://0.0.0.0:${ports.p2p}"`, 'p2p laddr');
  configToml = replaceUnique(configToml, /^persistent_peers = .*$/m, 'persistent_peers = ""', 'persistent_peers');
  configToml = replaceUnique(configToml, /^addr_book_strict = .*$/m, 'addr_book_strict = false', 'addr_book_strict');
  configToml = replaceUnique(configToml, /^pex = .*$/m, 'pex = false', 'pex');
  fs.writeFileSync(path.join(configDir, 'config.toml'), configToml);

  let appToml = fs.readFileSync(path.join(REPO, 'blockchain_working', 'config', 'app.toml'), 'utf8');
  appToml = replaceUnique(appToml, /^minimum-gas-prices = .*$/m, 'minimum-gas-prices = "0stake"', 'minimum-gas-prices');
  appToml = replaceUnique(appToml, /^address = "tcp:\/\/localhost:1317".*$/m, `address = "tcp://127.0.0.1:${ports.api}"`, 'api address');
  appToml = patchSection(appToml, 'grpc', {
    enable: 'true',
    address: `"127.0.0.1:${ports.grpc}"`,
  });
  fs.writeFileSync(path.join(configDir, 'app.toml'), appToml);

  console.log(JSON.stringify({
    home,
    chainId,
    ports,
    relayerAddress,
    validatorConsensusAddress: consensusAddress,
    relayerBalance: RELAYER_BALANCE,
  }, null, 2));
}

main().catch((err) => {
  console.error(`FAILED: ${err.message}`);
  process.exit(1);
});
