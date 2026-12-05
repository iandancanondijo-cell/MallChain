/* eslint-env node */
/* global require, process, __dirname */
// Generates the identities for an isolated, throwaway chain used to dry-run
// MsgBurnMallcoin: one funded account whose mnemonic the backend can sign
// with, plus a fresh validator consensus key and p2p node key.
//
// Nothing here touches the live chain: the dry-run network gets its own
// chain-id, its own validator key and its own home directory.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DirectSecp256k1HdWallet } = require('@cosmjs/proto-signing');
const { toBech32 } = require('@cosmjs/encoding');

const OUT = process.argv[2] || '/tmp/burndry-identity.json';
const PREFIX = 'mall';

function ed25519Raw() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privDer = privateKey.export({ type: 'pkcs8', format: 'der' });
  const pubDer = publicKey.export({ type: 'spki', format: 'der' });
  // Fixed DER headers: PKCS8 Ed25519 private = 16-byte header + 0x04 0x20 + seed;
  // SPKI Ed25519 public = 12-byte header + 0x03 0x21 0x00 + point.
  const seed = Buffer.from(privDer.subarray(privDer.length - 32));
  const pub = Buffer.from(pubDer.subarray(pubDer.length - 32));
  // CometBFT's ed25519 PrivKey is the 64-byte seed||pubkey concatenation
  // (crypto/ed25519/ed25519.go panics on a bare 32-byte seed: "Expected
  // ed25519 PrivKey to include concatenated pubkey bytes"), which is what
  // priv_validator_key.json and node_key.json must carry.
  return { seed, pub, priv: Buffer.concat([seed, pub]) };
}

function consensusAddress(pub) {
  const sha = crypto.createHash('sha256').update(pub).digest().subarray(0, 20);
  return {
    hex: sha.toString('hex').toUpperCase(),
    bech32: toBech32(`${PREFIX}valcons`, sha),
  };
}

(async () => {
  // cosmjs' generate() takes the entropy SIZE IN BYTES, and @cosmjs/crypto's
  // EnglishMnemonic only accepts 16/20/24 of them (128/160/192 bits -> 12/15/18
  // words, and 24 here). The phrase is exposed as the wallet's `mnemonic`
  // property; serializeWithEncryptionKey would need argon2, which Jest/ESM
  // resolution can't load here, so the property is the usable route.
  const wallet = await DirectSecp256k1HdWallet.generate(24, { prefix: PREFIX });
  const [account] = await wallet.getAccounts();
  const mnemonic = wallet.mnemonic;

  const validator = ed25519Raw();
  const nodeKey = ed25519Raw();
  const val = consensusAddress(validator.pub);

  const out = {
    account: {
      address: account.address,
      pubkeyBase64: Buffer.from(account.pubkey).toString('base64'),
      mnemonic,
    },
    validator: {
      pubKeyBase64: validator.pub.toString('base64'),
      privKeyBase64: validator.priv.toString('base64'),
      addressHex: val.hex,
      consensusAddress: val.bech32,
    },
    node: {
      pubKeyBase64: nodeKey.pub.toString('base64'),
      privKeyBase64: nodeKey.priv.toString('base64'),
    },
  };

  fs.writeFileSync(OUT, JSON.stringify(out, null, 2), { mode: 0o600 });
  console.log(`wrote ${OUT}`);
  console.log('account', out.account.address);
  console.log('validator consensus', out.validator.consensusAddress);
})().catch((e) => {
  console.error('identity generation failed:', e.message);
  process.exit(1);
});
