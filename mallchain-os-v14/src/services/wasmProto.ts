/**
 * Minimal protobuf encoders for the x/wasm contract messages, mirrored from
 * proto/marketplace/wasm/types/v1/tx.proto (field numbers must stay in sync).
 * Same hand-rolled-varint approach as marketplaceProto.ts — these are flat
 * messages with no nested/repeated fields, so a full protobuf runtime isn't
 * needed.
 *
 * Note the package: `marketplace.wasm.types.v1`, NOT `cosmwasm.*`. This chain
 * runs its own wazero-based engine, so a CosmWasm `.wasm` module will not load
 * here and the type URLs are different. The `bytes` fields (wasm_code,
 * init_msg, msg) are what the messages carry real payloads in.
 */
import { Registry, type GeneratedType } from '@cosmjs/proto-signing';
import { defaultRegistryTypes } from '@cosmjs/stargate';

function encodeVarint(value: number | bigint): Uint8Array {
  let current = typeof value === 'bigint' ? value : BigInt(value);
  const bytes: number[] = [];
  while (current > 0x7fn) {
    bytes.push(Number((current & 0x7fn) | 0x80n));
    current >>= 7n;
  }
  bytes.push(Number(current));
  return Uint8Array.from(bytes);
}

function utf8ToBytes(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const array of arrays) total += array.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const array of arrays) {
    out.set(array, offset);
    offset += array.length;
  }
  return out;
}

function encodeStringField(fieldNumber: number, value: string): Uint8Array {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const bytes = utf8ToBytes(value);
  return concatBytes(tag, encodeVarint(bytes.length), bytes);
}

function encodeBytesField(fieldNumber: number, value: Uint8Array): Uint8Array {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  return concatBytes(tag, encodeVarint(value.length), value);
}

function encodeUint64Field(fieldNumber: number, value: number | string | bigint): Uint8Array {
  const tag = encodeVarint((fieldNumber << 3) | 0);
  return concatBytes(tag, encodeVarint(typeof value === 'string' ? BigInt(value) : value));
}

export const MSG_STORE_CODE = '/marketplace.wasm.types.v1.MsgStoreCode';
export const MSG_INSTANTIATE_CONTRACT = '/marketplace.wasm.types.v1.MsgInstantiateContract';
export const MSG_EXECUTE_CONTRACT = '/marketplace.wasm.types.v1.MsgExecuteContract';

/**
 * Hard limits enforced by x/wasm/keeper, duplicated here so a deploy fails in
 * the browser before it costs a fee. MaxWasmCodeSize is the MsgStoreCode body
 * cap; the per-call execution ceiling lives in the module's GasConfig and is
 * clamped chain-side, so gasLimit above DefaultGasLimit is accepted but cut
 * down rather than rejected.
 */
export const MAX_WASM_CODE_SIZE = 256 * 1024;

export interface MsgStoreCodeValue {
  /** The compiled module. Must be non-empty and at most MAX_WASM_CODE_SIZE bytes. */
  wasmCode: Uint8Array;
  sender: string;
}

export interface MsgInstantiateContractValue {
  sender: string;
  codeId: string;
  label: string;
  /** UTF-8 JSON handed to the contract's init entry point. */
  initMsg: Uint8Array;
}

export interface MsgExecuteContractValue {
  sender: string;
  contractAddress: string;
  /** UTF-8 JSON, always carrying an `action` key (see keeper.ExecuteContract). */
  msg: Uint8Array;
  gasLimit: string;
}

// wasm_code=1 (bytes), sender=2 (string).
function encodeMsgStoreCode(msg: Partial<MsgStoreCodeValue>): Uint8Array {
  const parts: Uint8Array[] = [];
  if (msg.wasmCode?.length) parts.push(encodeBytesField(1, msg.wasmCode));
  if (msg.sender) parts.push(encodeStringField(2, msg.sender));
  return concatBytes(...parts);
}

// sender=1, code_id=2, label=3, init_msg=4.
function encodeMsgInstantiateContract(msg: Partial<MsgInstantiateContractValue>): Uint8Array {
  const parts: Uint8Array[] = [];
  if (msg.sender) parts.push(encodeStringField(1, msg.sender));
  if (isPositiveUint64(msg.codeId)) parts.push(encodeUint64Field(2, msg.codeId!));
  if (msg.label) parts.push(encodeStringField(3, msg.label));
  if (msg.initMsg?.length) parts.push(encodeBytesField(4, msg.initMsg));
  return concatBytes(...parts);
}

/**
 * proto3 leaves a zero scalar off the wire, which is what gogoproto does here
 * too. A '0' arrives as a truthy string, so a plain `if (value)` guard would
 * write a field the chain's own encoding would omit.
 */
function isPositiveUint64(value?: string | number | bigint): boolean {
  if (value === undefined || value === null || value === '') return false;
  try {
    return BigInt(value) > 0n;
  } catch {
    return false;
  }
}

// sender=1, contract_address=2, msg=3, gas_limit=4.
function encodeMsgExecuteContract(msg: Partial<MsgExecuteContractValue>): Uint8Array {
  const parts: Uint8Array[] = [];
  if (msg.sender) parts.push(encodeStringField(1, msg.sender));
  if (msg.contractAddress) parts.push(encodeStringField(2, msg.contractAddress));
  if (msg.msg?.length) parts.push(encodeBytesField(3, msg.msg));
  if (isPositiveUint64(msg.gasLimit)) parts.push(encodeUint64Field(4, msg.gasLimit!));
  return concatBytes(...parts);
}

function makeType<T extends object>(defaults: T, encodeFn: (msg: Partial<T>) => Uint8Array) {
  return {
    create(base: Partial<T> = {}): T {
      return { ...defaults, ...base };
    },
    encode(message: T) {
      return { finish: () => encodeFn(message) };
    },
    fromPartial(object: Partial<T> = {}): T {
      return { ...defaults, ...object };
    },
    decode(): T {
      throw new Error('decode is not implemented in this client helper');
    },
  };
}

const MsgStoreCodeType = makeType<MsgStoreCodeValue>(
  { wasmCode: new Uint8Array(), sender: '' },
  encodeMsgStoreCode
);
const MsgInstantiateContractType = makeType<MsgInstantiateContractValue>(
  { sender: '', codeId: '0', label: '', initMsg: new Uint8Array() },
  encodeMsgInstantiateContract
);
const MsgExecuteContractType = makeType<MsgExecuteContractValue>(
  { sender: '', contractAddress: '', msg: new Uint8Array(), gasLimit: '0' },
  encodeMsgExecuteContract
);

export function createWasmRegistry(): Registry {
  return new Registry([
    ...defaultRegistryTypes,
    [MSG_STORE_CODE, MsgStoreCodeType as unknown as GeneratedType],
    [MSG_INSTANTIATE_CONTRACT, MsgInstantiateContractType as unknown as GeneratedType],
    [MSG_EXECUTE_CONTRACT, MsgExecuteContractType as unknown as GeneratedType],
  ]);
}

/**
 * MsgStoreCodeResponse { uint64 code_id = 1; } as it arrives in the
 * transaction's ABCI `data` field (base64). The module emits no event for a
 * store, so this is the only channel the code id travels on for a first deploy.
 *
 * A protobuf message here is exactly `08 <varint>` — field 1, wire type 0 — so
 * anything else is not a code-id response and returns null rather than a guess.
 */
export function decodeCodeIdFromDataBase64(dataBase64?: string | null): string | null {
  if (!dataBase64) return null;
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(dataBase64), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  if (bytes.length < 2 || bytes[0] !== 0x08) return null;
  let value = 0n;
  let shift = 0n;
  for (let i = 1; i < bytes.length; i += 1) {
    const byte = bytes[i];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return value > 0n ? value.toString() : null;
    shift += 7n;
  }
  return null;
}

/**
 * The store-code rejection x/wasm returns when the same bytes are already on
 * the chain: ErrDuplicateCode carries the existing id in its message, which is
 * what makes a re-deploy recoverable instead of a dead end.
 */
export function codeIdFromDuplicateError(message?: string | null): string | null {
  const match = /code already stored under id (\d+)/i.exec(message || '');
  return match ? match[1] : null;
}
