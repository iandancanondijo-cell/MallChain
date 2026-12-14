#!/usr/bin/env node
// Generates a fresh mall-prefix wallet for key rotation (2026-12-12).
// The mnemonic is written ONLY to the given file (created 0600) and is never
// printed to stdout/stderr — output carries the derived address alone.
const fs = require('fs');
const { DirectSecp256k1HdWallet } = require('@cosmjs/proto-signing');
const { Bip39, Random } = require('@cosmjs/crypto');

async function main() {
  const [label, outFile] = process.argv.slice(2);
  if (!label || !outFile) {
    console.error('usage: node scripts/rotation-generate-wallet.js <label> <out-file>');
    process.exit(1);
  }
  if (fs.existsSync(outFile)) {
    console.error(`refusing to overwrite existing ${outFile}`);
    process.exit(1);
  }
  const mnemonic = Bip39.encode(Random.getBytes(32)).toString();
  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, { prefix: 'mall' });
  const [account] = await wallet.getAccounts();
  fs.writeFileSync(outFile, `${mnemonic}\n`, { mode: 0o600 });
  fs.chmodSync(outFile, 0o600);
  console.log(JSON.stringify({ label, address: account.address, file: outFile, words: mnemonic.split(' ').length }));
}

main().catch((e) => { console.error(`FAILED: ${e.message}`); process.exit(1); });
