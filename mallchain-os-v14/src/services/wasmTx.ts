/**
 * Client-side signing + broadcast for the chain's contract engine.
 *
 * Same offline-signing pattern as marketplaceTx.ts: the node's REST port is
 * localhost-only and has no CORS, so the transaction is built and signed in the
 * browser against account_number/sequence fetched from the backend, then the
 * signed bytes go to /api/contracts/broadcast, which relays them.
 *
 * What this talks to is Mallchain's own wazero-backed x/wasm, not CosmWasm:
 * different type URLs (`/marketplace.wasm.types.v1.*`), a different host ABI, and
 * a module compiled against `cosmwasm_std` will not load here.
 *
 * Authorization, from x/wasm/keeper/keeper.go:
 *  - Anyone may store code; the id it returns is chain-issued, not chosen.
 *  - The instantiating account becomes the contract's admin and creator, and is
 *    the only one that may use the actions outside `transfer`, `approve` and
 *    `wasm_execute`.
 *  - `wasm_execute` is open to any account on purpose — that is what lets
 *    somebody tip a jar they did not deploy. It cannot move value the caller
 *    did not authorize: a host call acts as the contract, so an MLCNS transfer
 *    spends the contract's own balance and a transfer_from needs an allowance
 *    granted to that contract.
 */
import { DirectSecp256k1HdWallet, encodePubkey, makeAuthInfoBytes, makeSignDoc } from '@cosmjs/proto-signing';
import { calculateFee, GasPrice } from '@cosmjs/stargate';
import { toBase64, fromBase64 } from '@cosmjs/encoding';
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx';
import { SignMode } from 'cosmjs-types/cosmos/tx/signing/v1beta1/signing';
import { api } from './api';
import { chain } from './config';
import { estimateGas } from './gasEstimation';
import { waitForConfirmation } from './txConfirmation';
import {
  MSG_STORE_CODE,
  MSG_INSTANTIATE_CONTRACT,
  MSG_EXECUTE_CONTRACT,
  MAX_WASM_CODE_SIZE,
  createWasmRegistry,
  codeIdFromDuplicateError,
  type MsgStoreCodeValue,
  type MsgInstantiateContractValue,
  type MsgExecuteContractValue,
} from './wasmProto';

const PLACEHOLDER_GAS_LIMIT = 0;

/**
 * The contracts routes answer with their own `{ ok, data }` envelope, which the
 * api layer passes through untouched as `res.data`. Reading a field off
 * `res.data` directly therefore yields undefined on every success. (The send
 * routes this reuses are flat — see fetchAccountInfo.)
 */
type Envelope<T> = { ok?: boolean; data?: T };

export class WasmTxError extends Error {
  code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.name = 'WasmTxError';
    this.code = code;
  }
}

/**
 * The DevHub console declines contract transactions even though this client can
 * sign them. A one-line text command has nowhere to show which module is being
 * uploaded, which key signs it, or what the contract will be allowed to do, and
 * an upload is permanent: the code sits on the chain for good once the
 * transaction is in a block. Deploys and executions belong on the Contracts
 * page, which states all of that before the cipher wall opens.
 */
export const WASM_TX_UNAVAILABLE_REASON =
  'Contract transactions are not signed from the console: uploading or executing a module is permanent and needs the Contracts page, which shows what is being signed first. Nothing was signed or sent.';

const WASM_TRANSACTION_KINDS = new Set(['storeCode', 'instantiate', 'deploy', 'execute']);

export const isWasmTransactionKind = (kind: string): boolean => WASM_TRANSACTION_KINDS.has(kind);

function jsonBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

async function fetchAccountInfo(address: string): Promise<{ accountNumber: number; sequence: number }> {
  // Flat body ({ success, accountNumber, sequence, notFound }): this send route
  // predates the { ok, data } envelope every contracts route answers with.
  const res = await api.get<{ success: boolean; accountNumber: number; sequence: number; notFound?: boolean }>(
    `/api/send/account/${address}`
  );
  if (!res.ok || !res.data) {
    throw new WasmTxError(res.error || 'Failed to fetch account info from the chain');
  }
  if (res.data.notFound) {
    throw new WasmTxError(
      'This wallet has no on-chain history yet — it needs a small stake balance for gas first.',
      'NO_ON_CHAIN_HISTORY'
    );
  }
  return { accountNumber: res.data.accountNumber, sequence: res.data.sequence };
}

/**
 * Sign one wasm message and relay it.
 *
 * Returns the duplicate code id when the chain already holds these exact bytes:
 * StoreCode refuses to store them twice and names the existing id in the error,
 * which is the only way a re-deploy becomes recoverable instead of a dead end.
 */
async function signAndBroadcast(opts: {
  mnemonic: string;
  fromAddress: string;
  typeUrl: string;
  value: unknown;
}): Promise<{ txHash: string; codeId: string | null }> {
  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(opts.mnemonic, { prefix: chain.addressPrefix });
  const [account] = await wallet.getAccounts();
  if (account.address !== opts.fromAddress) {
    throw new WasmTxError('The stored recovery phrase does not match this wallet\'s address.');
  }

  const { accountNumber, sequence } = await fetchAccountInfo(opts.fromAddress);
  const registry = createWasmRegistry();
  const bodyBytes = registry.encodeTxBody({
    messages: [{ typeUrl: opts.typeUrl, value: opts.value }],
    memo: '',
  });
  const pubkey = encodePubkey({ type: 'tendermint/PubKeySecp256k1', value: toBase64(account.pubkey) });

  const placeholderFee = calculateFee(PLACEHOLDER_GAS_LIMIT, GasPrice.fromString(chain.gasPrice));
  const placeholderAuthInfo = makeAuthInfoBytes(
    [{ pubkey, sequence: BigInt(sequence) }],
    placeholderFee.amount,
    Number(placeholderFee.gas),
    undefined,
    undefined,
    SignMode.SIGN_MODE_DIRECT
  );
  const placeholderTx = TxRaw.encode({
    bodyBytes,
    authInfoBytes: placeholderAuthInfo,
    signatures: [new Uint8Array()],
  }).finish();

  const gasLimit = await estimateGas(toBase64(placeholderTx));
  const fee = calculateFee(gasLimit, GasPrice.fromString(chain.gasPrice));
  const authInfoBytes = makeAuthInfoBytes(
    [{ pubkey, sequence: BigInt(sequence) }],
    fee.amount,
    Number(fee.gas),
    undefined,
    undefined,
    SignMode.SIGN_MODE_DIRECT
  );

  const signDoc = makeSignDoc(bodyBytes, authInfoBytes, chain.chainId, accountNumber);
  const { signed, signature } = await wallet.signDirect(opts.fromAddress, signDoc);
  const txBytes = toBase64(
    TxRaw.encode({
      bodyBytes: signed.bodyBytes,
      authInfoBytes: signed.authInfoBytes,
      signatures: [fromBase64(signature.signature)],
    }).finish()
  );

  // Deliberately not broadcastWithRetry: a wasm tx that reached the mempool and
  // then lost its response would be re-broadcast as the same bytes, and a second
  // MsgStoreCode of the same module is a duplicate-code failure rather than a
  // retry. A network drop here is reported and the caller re-runs the deploy,
  // which recovers the id from that duplicate error instead.
  const res = await api.post<Envelope<{ txHash?: string }>>('/api/contracts/broadcast', { txBytes });
  const txHash = res.data?.data?.txHash;
  if (res.ok && txHash) return { txHash, codeId: null };

  // The broadcast relay answers 400 with the chain's raw_log as `error`, which is
  // where ErrDuplicateCode names the existing id.
  const reason = res.error || 'Contract transaction failed during broadcast';
  const alreadyStored = opts.typeUrl === MSG_STORE_CODE ? codeIdFromDuplicateError(reason) : null;
  if (alreadyStored) return { txHash: '', codeId: alreadyStored };
  throw new WasmTxError(reason);
}

/**
 * Upload a compiled module. Returns the chain-issued code id, either straight
 * out of a duplicate-store rejection or by asking the backend to read the id from
 * the confirmed transaction's ABCI response — x/wasm emits no event for a store,
 * so that response is the only place a first upload's id exists.
 */
export async function storeCode(opts: {
  mnemonic: string;
  sender: string;
  wasmByteCode: Uint8Array;
}): Promise<{ codeId: string; storeTxHash: string | null }> {
  if (!opts.wasmByteCode.length) throw new WasmTxError('The contract module is empty.');
  if (opts.wasmByteCode.length > MAX_WASM_CODE_SIZE) {
    throw new WasmTxError(
      `This module is ${opts.wasmByteCode.length} bytes; x/wasm stores at most ${MAX_WASM_CODE_SIZE}.`,
      'CODE_TOO_LARGE'
    );
  }

  const value: MsgStoreCodeValue = { wasmCode: opts.wasmByteCode, sender: opts.sender };
  const { txHash, codeId } = await signAndBroadcast({
    mnemonic: opts.mnemonic,
    fromAddress: opts.sender,
    typeUrl: MSG_STORE_CODE,
    value,
  });
  if (codeId) return { codeId, storeTxHash: null };

  await waitForConfirmation(txHash);
  const read = await api.get<Envelope<{ codeId?: string }>>(
    `/api/contracts/chain/code-id/${encodeURIComponent(txHash)}`
  );
  const resolved = read.data?.data?.codeId;
  if (!resolved) {
    throw new WasmTxError(
      'The module was stored, but its code id could not be read back from the chain. Deploy the same module again to reuse it, or record the transaction hash for support.',
      'CODE_ID_UNREADABLE'
    );
  }
  return { codeId: resolved, storeTxHash: txHash };
}

export interface InstantiateResult {
  txHash: string;
  contractAddress: string | null;
  codeId: string | null;
}

/**
 * Create an instance of stored code. The address comes from the chain's own
 * `wasm_instantiate` event, so it is never a value this client proposed. There
 * are no funds or admin fields to pass: MsgInstantiateContract carries sender,
 * code id, label and init message only, and the instantiating account is the
 * admin by construction.
 */
export async function instantiateContract(opts: {
  mnemonic: string;
  sender: string;
  codeId: string;
  label: string;
  initMsg: unknown;
}): Promise<InstantiateResult> {
  const value: MsgInstantiateContractValue = {
    sender: opts.sender,
    codeId: opts.codeId,
    label: opts.label,
    initMsg: jsonBytes(opts.initMsg),
  };
  const { txHash } = await signAndBroadcast({
    mnemonic: opts.mnemonic,
    fromAddress: opts.sender,
    typeUrl: MSG_INSTANTIATE_CONTRACT,
    value,
  });
  const confirmation = await waitForConfirmation(txHash);
  return {
    txHash,
    contractAddress: readEventAttr(confirmation.events, 'wasm_instantiate', 'contract_address'),
    codeId: readEventAttr(confirmation.events, 'wasm_instantiate', 'code_id'),
  };
}

/**
 * Run a contract action.
 *
 * x/wasm dispatches on the `action` key of the message JSON: `wasm_execute`
 * hands the whole object to the module's own entry point, while `transfer` and
 * `approve` are answered by the keeper against the MGP-20 bridge. `operation`
 * holds that action's fields at top level either way, so a jar tip is
 * `{ action: 'wasm_execute', operation: { tip: { to, amount } } }` and a bridge
 * transfer is `{ action: 'transfer', operation: { to, amount } }`.
 *
 * There is deliberately no gas option here. keeper.go reads the per-call ceiling
 * from a `gas_limit` key inside the action JSON — the uint64 field 4 of
 * MsgExecuteContract is not what the engine executes against — and clamps it to
 * the module's DefaultGasLimit. Since `operation` is spread into that JSON, a
 * caller who needs a lower ceiling can write it where the chain reads it; a
 * parameter here that only touched the proto field would be a knob that does
 * nothing.
 *
 * The `result` attribute of the chain's `wasm_execute` event is what the module
 * answered, so it is read back rather than assumed.
 */
export async function executeContract(opts: {
  mnemonic: string;
  sender: string;
  contractAddress: string;
  action?: string;
  /** e.g. `{ tip: { to, amount } }` for the MGP-20 jar. */
  operation: Record<string, unknown>;
}): Promise<{ txHash: string; result: string | null }> {
  const value: MsgExecuteContractValue = {
    sender: opts.sender,
    contractAddress: opts.contractAddress,
    msg: jsonBytes({ action: opts.action ?? 'wasm_execute', ...opts.operation }),
    gasLimit: '0',
  };
  const { txHash } = await signAndBroadcast({
    mnemonic: opts.mnemonic,
    fromAddress: opts.sender,
    typeUrl: MSG_EXECUTE_CONTRACT,
    value,
  });
  const confirmation = await waitForConfirmation(txHash);
  return { txHash, result: readEventAttr(confirmation.events, 'wasm_execute', 'result') };
}

/**
 * Store, then instantiate, then hand both transaction hashes back. The record is
 * written by the caller (POST /api/contracts/deploy) from these values only:
 * neither the address nor the code id in here is one the browser invented.
 */
export async function deployContract(opts: {
  mnemonic: string;
  sender: string;
  wasmByteCode: Uint8Array;
  label: string;
  initMsg: unknown;
}): Promise<{ storeTxHash: string | null; codeId: string; instantiateTxHash: string; address: string | null }> {
  const { codeId, storeTxHash } = await storeCode(opts);
  const instantiated = await instantiateContract({
    mnemonic: opts.mnemonic,
    sender: opts.sender,
    codeId,
    label: opts.label,
    initMsg: opts.initMsg,
  });
  return {
    storeTxHash,
    codeId: instantiated.codeId ?? codeId,
    instantiateTxHash: instantiated.txHash,
    address: instantiated.contractAddress,
  };
}

/**
 * Read-only query against an instance, proxied by the backend because the node's
 * REST port answers no browser directly. A contract-side refusal arrives as
 * `serverMessage` (the chain's own sentence), not as a transport error.
 *
 * `query` is the query body verbatim: `{ get: {} }` reaches the module (the
 * backend defaults the envelope to `{"query":"wasm_query",…}`), while
 * `{ query: "balance", address }` or `{ query: "owner" }` are answered by the
 * keeper itself and keep their own `query` key.
 */
export async function queryContract(
  address: string,
  query: Record<string, unknown> = {}
): Promise<{ data: unknown; raw: string | null }> {
  const res = await api.post<Envelope<{ data: unknown; raw: string | null }>>('/api/contracts/chain/query', {
    address,
    query,
  });
  if (!res.ok) {
    throw new WasmTxError(res.serverMessage || res.error || 'The contract did not answer that query');
  }
  return { data: res.data?.data?.data ?? null, raw: res.data?.data?.raw ?? null };
}

/** Which instances the chain actually has, independent of local records. */
export async function listChainContracts(): Promise<string[]> {
  const res = await api.get<Envelope<{ contracts?: string[] }>>('/api/contracts/chain/instances');
  if (!res.ok) {
    throw new WasmTxError(res.error || 'The node did not return a contract list');
  }
  return res.data?.data?.contracts ?? [];
}

/**
 * Event attributes arrive base64-encoded from both the LCD and CometBFT. A
 * value that decodes to something with control characters in it was not base64
 * to begin with, so the raw string is returned instead of garbage.
 */
function decodeAttr(raw: string): string {
  try {
    const decoded = atob(raw);
    // eslint-disable-next-line no-control-regex
    if (/[\x00-\x08\x0e-\x1f]/.test(decoded)) return raw;
    return decoded;
  } catch {
    return raw;
  }
}

function readEventAttr(
  events: Array<{ type: string; attributes: Array<{ key: string; value: string }> }> | undefined,
  eventType: string,
  attrKey: string
): string | null {
  for (const ev of events || []) {
    if (decodeAttr(ev.type) !== eventType) continue;
    for (const attr of ev.attributes || []) {
      if (decodeAttr(attr.key) === attrKey) return decodeAttr(attr.value);
    }
  }
  return null;
}
