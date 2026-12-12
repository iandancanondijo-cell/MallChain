#!/usr/bin/env node
/**
 * Sign (and optionally broadcast) an x/wasm MsgStoreCode from the ops side.
 *
 * The browser path (mallchain-os-v14/src/services/wasmTx.ts) signs in the page
 * and relays through the backend; nothing on the ops side could sign the
 * message at all, so no contract had ever been stored (REST
 * /marketplace/wasm/v1/contracts answers []). This script is that missing
 * path — the same message bytes, the same SIGN_MODE_DIRECT signature, built
 * here instead of a browser.
 *
 * The chain runs Mallchain's own wazero-backed x/wasm — type URLs are
 * /marketplace.wasm.types.v1.*, NOT cosmwasm.*. A module compiled for wasmd
 * will not load here; use modules from x/wasm/keeper/testdata or ones built
 * against this chain's host ABI.
 *
 * Usage:
 *   WASM_SIGNER_MNEMONIC="..." node scripts/wasm-store-code.js module.wasm           # simulate only
 *   WASM_SIGNER_MNEMONIC="..." node scripts/wasm-store-code.js module.wasm --broadcast
 *
 * The mnemonic is read from the environment and never printed. Without
 * --broadcast the signed transaction goes to the node's /simulate endpoint,
 * which runs it against state and reports gas without committing anything:
 * that proves the signature, the encoding and the authorization path without
 * making a permanent on-chain store. A store is irreversible — the code sits
 * on the chain for good — so --broadcast must be explicit.
 */
const fs = require('fs');
const path = require('path');
const { DirectSecp256k1HdWallet, Registry, encodePubkey, makeAuthInfoBytes, makeSignDoc } = require('@cosmjs/proto-signing');
const { defaultRegistryTypes } = require('@cosmjs/stargate');
const { toBase64, fromBase64 } = require('@cosmjs/encoding');
const { TxRaw } = require('cosmjs-types/cosmos/tx/v1beta1/tx');
const { SignMode } = require('cosmjs-types/cosmos/tx/signing/v1beta1/signing');

const CHAIN_REST = (process.env.CHAIN_REST_URL || 'http://127.0.0.1:1317').replace(/\/$/, '');
const CHAIN_ID = process.env.CHAIN_ID || 'mallchain-1';
const ADDRESS_PREFIX = process.env.CHAIN_PREFIX || 'mall';
const BASE_DENOM = process.env.CHAIN_BASE_DENOM || 'stake';
const GAS_PRICE = process.env.GAS_PRICE || `0.01${BASE_DENOM}`;
const GAS_MULTIPLIER = Number(process.env.WASM_GAS_MULTIPLIER || 1.4);
const MSG_STORE_CODE = '/marketplace.wasm.types.v1.MsgStoreCode';
// x/wasm/keeper MaxWasmCodeSize, mirrored from wasmProto.ts so the failure
// happens here instead of after a signature.
const MAX_WASM_CODE_SIZE = 256 * 1024;

// --- protobuf wire encoding (mirrors mallchain-os-v14/src/services/wasmProto.ts) ---

function encodeVarint(value) {
  let current = typeof value === 'bigint' ? value : BigInt(value);
  const bytes = [];
  while (current > 0x7fn) {
    bytes.push(Number((current & 0x7fn) | 0x80n));
    current >>= 7n;
  }
  bytes.push(Number(current));
  return Uint8Array.from(bytes);
}

function concatBytes(...arrays) {
  const total = arrays.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

// MsgStoreCode { bytes wasm_code = 1; string sender = 2; }
function encodeMsgStoreCode(msg) {
  const parts = [];
  if (msg.wasmCode && msg.wasmCode.length) {
    parts.push(encodeVarint((1 << 3) | 2), encodeVarint(msg.wasmCode.length), msg.wasmCode);
  }
  if (msg.sender) {
    const s = new TextEncoder().encode(msg.sender);
    parts.push(encodeVarint((2 << 3) | 2), encodeVarint(s.length), s);
  }
  return concatBytes(...parts);
}

const MsgStoreCodeType = {
  create(base = {}) {
    return { wasmCode: new Uint8Array(), sender: '', ...base };
  },
  encode(message) {
    return { finish: () => encodeMsgStoreCode(message) };
  },
  fromPartial(object = {}) {
    return { wasmCode: new Uint8Array(), sender: '', ...object };
  },
  decode() {
    throw new Error('decode is not implemented in this client helper');
  },
};

function createWasmRegistry() {
  return new Registry([
    ...defaultRegistryTypes,
    [MSG_STORE_CODE, MsgStoreCodeType],
  ]);
}

// MsgStoreCodeResponse { uint64 code_id = 1; } arrives in the tx's ABCI data
// (base64) as exactly `08 <varint>` — field 1, wire type 0.
function decodeCodeIdFromDataBase64(dataBase64) {
  if (!dataBase64) return null;
  let bytes;
  try {
    bytes = Uint8Array.from(Buffer.from(dataBase64, 'base64'));
  } catch {
    return null;
  }
  if (bytes.length < 2 || bytes[0] !== 0x08) return null;
  let value = 0n;
  let shift = 0n;
  for (let i = 1; i < bytes.length; i += 1) {
    const byte = bytes[i];
    value |= BigInt(byte & 0x7fn) << shift;
    if ((byte & 0x80) === 0) return value > 0n ? value.toString() : null;
    shift += 7n;
  }
  return null;
}

function codeIdFromDuplicateError(message) {
  const match = /code already stored under id (\d+)/i.exec(message || '');
  return match ? match[1] : null;
}

// --- chain access ---

async function fetchAccount(address) {
  const res = await fetch(`${CHAIN_REST}/cosmos/auth/v1beta1/accounts/${encodeURIComponent(address)}`);
  if (!res.ok) throw new Error(`account query failed: HTTP ${res.status}`);
  const { account } = await res.json();
  if (!account || account.account_number === undefined) {
    throw new Error('account not found on chain — it needs a stake balance for gas first');
  }
  return { accountNumber: Number(account.account_number), sequence: Number(account.sequence || 0) };
}

async function simulate(txBytesBase64) {
  const res = await fetch(`${CHAIN_REST}/cosmos/tx/v1beta1/simulate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tx_bytes: txBytesBase64 }),
  });
  const body = await res.json();
  if (body.code && body.code !== 0) {
    throw new Error(`simulate rejected the tx: ${body.message || body.raw_log || JSON.stringify(body)}`);
  }
  return body.gas_info || body;
}

async function broadcast(txBytesBase64) {
  const res = await fetch(`${CHAIN_REST}/cosmos/tx/v1beta1/txs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tx_bytes: txBytesBase64, mode: 'BROADCAST_MODE_SYNC' }),
  });
  const body = await res.json();
  const txResponse = body.tx_response || body;
  return txResponse;
}

function gasPriceFromString(str) {
  const match = /^(\d+(?:\.\d+)?)(.+)$/.exec(str.trim());
  if (!match) throw new Error(`unparseable GAS_PRICE: ${str}`);
  return { amount: match[1], denom: match[2] };
}

function feeFor(gas) {
  const { amount, denom } = gasPriceFromString(GAS_PRICE);
  const total = BigInt(Math.ceil(Number(gas) * Number(amount) * GAS_MULTIPLIER));
  return [{ denom, amount: total.toString() }];
}

// --- main ---

async function main() {
  const args = process.argv.slice(2);
  const doBroadcast = args.includes('--broadcast');
  const file = args.find((a) => !a.startsWith('--'));
  if (!file) {
    console.error('usage: WASM_SIGNER_MNEMONIC="..." node scripts/wasm-store-code.js <module.wasm> [--broadcast]');
    process.exit(2);
  }
  const mnemonic = process.env.WASM_SIGNER_MNEMONIC;
  if (!mnemonic) {
    console.error('WASM_SIGNER_MNEMONIC is not set — pass the signer phrase via the environment, never as an argument.');
    process.exit(2);
  }

  const wasmCode = new Uint8Array(fs.readFileSync(path.resolve(file)));
  if (!wasmCode.length) throw new Error(`${file} is empty`);
  if (wasmCode.length > MAX_WASM_CODE_SIZE) {
    throw new Error(`${file} is ${wasmCode.length} bytes; x/wasm stores at most ${MAX_WASM_CODE_SIZE}`);
  }

  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, { prefix: ADDRESS_PREFIX });
  const [account] = await wallet.getAccounts();
  const sender = account.address;
  console.log(`signer : ${sender}`);
  console.log(`module : ${path.resolve(file)} (${wasmCode.length} bytes)`);

  const { accountNumber, sequence } = await fetchAccount(sender);
  console.log(`account: number=${accountNumber} sequence=${sequence}`);

  const registry = createWasmRegistry();
  const bodyBytes = registry.encodeTxBody({
    messages: [{ typeUrl: MSG_STORE_CODE, value: { wasmCode, sender } }],
    memo: '',
  });
  const pubkey = encodePubkey({ type: 'tendermint/PubKeySecp256k1', value: toBase64(account.pubkey) });

  // Placeholder-signature tx purely to let the node estimate gas, exactly like
  // wasmTx.ts does in the browser.
  const zeroFee = feeFor(100000);
  const placeholderAuthInfo = makeAuthInfoBytes(
    [{ pubkey, sequence: BigInt(sequence) }],
    zeroFee,
    100000,
    undefined,
    undefined,
    SignMode.SIGN_MODE_DIRECT
  );
  const placeholderTx = TxRaw.encode({
    bodyBytes,
    authInfoBytes: placeholderAuthInfo,
    signatures: [new Uint8Array()],
  }).finish();
  const sim = await simulate(toBase64(placeholderTx));
  const estimated = sim.gas_info?.gas_used ?? sim.gas_used ?? 100000;
  const gasLimit = Math.ceil(Number(estimated) * GAS_MULTIPLIER);
  console.log(`gas    : used=${estimated} limit=${gasLimit}`);

  const authInfoBytes = makeAuthInfoBytes(
    [{ pubkey, sequence: BigInt(sequence) }],
    feeFor(gasLimit),
    gasLimit,
    undefined,
    undefined,
    SignMode.SIGN_MODE_DIRECT
  );
  const signDoc = makeSignDoc(bodyBytes, authInfoBytes, CHAIN_ID, accountNumber);
  const { signed, signature } = await wallet.signDirect(sender, signDoc);
  const signedTx = TxRaw.encode({
    bodyBytes: signed.bodyBytes,
    authInfoBytes: signed.authInfoBytes,
    signatures: [fromBase64(signature.signature)],
  });

  if (!doBroadcast) {
    // Re-simulate with the REAL signature: the node executes the auth checks
    // (sig verification included) against state. Nothing is committed.
    const simSigned = await simulate(toBase64(signedTx.finish()));
    const gasUsed = simSigned.gas_info?.gas_used ?? simSigned.gas_used;
    console.log('SIMULATE OK — the node accepted the signed MsgStoreCode (nothing was committed).');
    console.log(`signed-tx gas used: ${gasUsed}`);
    console.log('re-run with --broadcast to store the module permanently.');
    return;
  }

  const txResponse = await broadcast(toBase64(signedTx.finish()));
  const code = Number(txResponse.code ?? 1);
  if (code !== 0) {
    const duplicate = codeIdFromDuplicateError(txResponse.raw_log);
    if (duplicate) {
      console.log(`ALREADY STORED — this exact module exists as code id ${duplicate}.`);
      return;
    }
    throw new Error(`broadcast failed (code ${code}): ${txResponse.raw_log || 'unknown error'}`);
  }
  const codeId = decodeCodeIdFromDataBase64(txResponse.data);
  console.log(`BROADCAST OK — tx ${txResponse.txhash} at height ${txResponse.height}`);
  console.log(`code id: ${codeId ?? '(not decodable from ABCI data — read it from /marketplace/wasm/v1/contracts after instantiating)'}`);
}

main().catch((err) => {
  console.error(`FAIL: ${err.message || err}`);
  process.exit(1);
});
