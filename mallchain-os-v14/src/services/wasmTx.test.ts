import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  deployContract,
  executeContract,
  instantiateContract,
  isWasmTransactionKind,
  storeCode,
  WASM_CLIENT_INCOMPATIBLE,
  WASM_TX_UNAVAILABLE_REASON,
  WasmTxError,
} from './wasmTx';

const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the browser WASM transaction boundary', () => {
  test.each([
    ['storeCode', () => storeCode({ mnemonic: 'not a real phrase', sender: 'mall1sender', wasmByteCode: new Uint8Array([0, 97, 115, 109]) })],
    ['instantiateContract', () => instantiateContract({ mnemonic: 'not a real phrase', sender: 'mall1sender', codeId: '1', label: 'counter', initMsg: {} })],
    ['executeContract', () => executeContract({ mnemonic: 'not a real phrase', sender: 'mall1sender', contractAddress: 'mall1contract', executeMsg: {} })],
    ['deployContract', () => deployContract({ mnemonic: 'not a real phrase', sender: 'mall1sender', wasmByteCode: new Uint8Array([0, 97, 115, 109]), label: 'counter', initMsg: {} })],
  ])('%s refuses before any network access', async (_name, invoke) => {
    const failure = await invoke().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(WasmTxError);
    expect(failure).toMatchObject({
      name: 'WasmTxError',
      code: WASM_CLIENT_INCOMPATIBLE,
      message: WASM_TX_UNAVAILABLE_REASON,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('classifies every legacy WASM intent for the runner and console guards', () => {
    for (const kind of ['storeCode', 'instantiate', 'deploy', 'execute']) {
      expect(isWasmTransactionKind(kind), kind).toBe(true);
    }
    for (const kind of ['balance', 'send', 'stake', 'vote', 'escrow', 'release', 'dispute']) {
      expect(isWasmTransactionKind(kind), kind).toBe(false);
    }
  });
});
