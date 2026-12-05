/**
 * Fail-closed boundary for browser WASM transactions.
 *
 * Mallchain's x/wasm module uses marketplace.wasm.types.v1 protobuf messages
 * and a custom memory/entry-point ABI. The old browser client encoded standard
 * cosmwasm.wasm.v1 messages, so a successful signature could still be rejected
 * by the chain. These entry points deliberately retain their public signatures
 * for existing callers, but cannot read an account, unlock a key, estimate gas,
 * sign, or broadcast until a compatible client is implemented and verified.
 */
export const WASM_CLIENT_INCOMPATIBLE = 'WASM_CLIENT_INCOMPATIBLE';

export const WASM_TX_UNAVAILABLE_REASON =
  'Browser WASM deployment and execution are unavailable: this chain uses custom marketplace.wasm.types.v1 messages and a custom contract ABI, not standard CosmWasm. No transaction was signed or sent.';

const WASM_TRANSACTION_KINDS = new Set(['storeCode', 'instantiate', 'deploy', 'execute']);

export const isWasmTransactionKind = (kind: string): boolean => WASM_TRANSACTION_KINDS.has(kind);

export class WasmTxError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = 'WasmTxError';
    this.code = code;
  }
}

function unavailable(): WasmTxError {
  return new WasmTxError(WASM_TX_UNAVAILABLE_REASON, WASM_CLIENT_INCOMPATIBLE);
}

export interface StoreCodeResult {
  txHash: string;
  codeId: string;
}

/** Unavailable in the browser until the custom message schema is supported. */
export async function storeCode(_opts: {
  mnemonic: string;
  sender: string;
  wasmByteCode: Uint8Array;
}): Promise<StoreCodeResult> {
  throw unavailable();
}

export interface InstantiateResult {
  txHash: string;
  address: string;
}

/** Unavailable in the browser until the custom message schema is supported. */
export async function instantiateContract(_opts: {
  mnemonic: string;
  sender: string;
  codeId: string;
  label: string;
  initMsg: Record<string, unknown>;
  funds?: Array<{ denom: string; amount: string }>;
  admin?: string;
}): Promise<InstantiateResult> {
  throw unavailable();
}

/** Unavailable in the browser until the custom message schema is supported. */
export async function executeContract(_opts: {
  mnemonic: string;
  sender: string;
  contractAddress: string;
  executeMsg: Record<string, unknown>;
  funds?: Array<{ denom: string; amount: string }>;
}): Promise<{ txHash: string }> {
  throw unavailable();
}

/** Unavailable in the browser; neither half of the old two-step flow can run. */
export async function deployContract(_opts: {
  mnemonic: string;
  sender: string;
  wasmByteCode: Uint8Array;
  label: string;
  initMsg: Record<string, unknown>;
  funds?: Array<{ denom: string; amount: string }>;
}): Promise<{ storeTxHash: string; codeId: string; instantiateTxHash: string; address: string }> {
  throw unavailable();
}
