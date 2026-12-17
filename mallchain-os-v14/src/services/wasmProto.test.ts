/**
 * The wire format for this chain's contract engine.
 *
 * These encoders are hand-rolled, so the only thing standing between them and a
 * rejected transaction is the field numbers matching
 * proto/marketplace/wasm/types/v1/tx.proto. Each case here states the bytes the
 * module's Go decoder expects, derived from the .proto rather than from what the
 * encoder happens to produce.
 */
import { describe, it, expect } from 'vitest';
import {
  MSG_STORE_CODE,
  MSG_INSTANTIATE_CONTRACT,
  MSG_EXECUTE_CONTRACT,
  MAX_WASM_CODE_SIZE,
  createWasmRegistry,
  decodeCodeIdFromDataBase64,
  codeIdFromDuplicateError,
} from './wasmProto';

const SENDER = 'mall1sender';
const CONTRACT = 'mall1contract';
const CODE = [0, 97, 115, 109, 1, 0, 0, 0];

const registry = createWasmRegistry();
const encode = (typeUrl: string, value: Record<string, unknown>) =>
  Array.from(registry.encode({ typeUrl, value } as never));

const utf8 = (s: string) => Array.from(new TextEncoder().encode(s));
const tag = (field: number, wireType: number) => (field << 3) | wireType;
const lenDelim = (field: number, payload: number[]) => [tag(field, 2), payload.length, ...payload];
const varint = (value: bigint): number[] => {
  const out: number[] = [];
  let current = value;
  while (current > 0x7fn) {
    out.push(Number((current & 0x7fn) | 0x80n));
    current >>= 7n;
  }
  out.push(Number(current));
  return out;
};
const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));

describe('the type URLs', () => {
  it('belong to this chain’s module, not to CosmWasm', () => {
    // The node runs its own wazero engine. A /cosmwasm.* type URL is not
    // registered here and the chain would reject it outright.
    for (const url of [MSG_STORE_CODE, MSG_INSTANTIATE_CONTRACT, MSG_EXECUTE_CONTRACT]) {
      expect(url.startsWith('/marketplace.wasm.types.v1.')).toBe(true);
      expect(url).not.toMatch(/cosmwasm/i);
      expect(registry.lookupType(url), url).toBeTruthy();
    }
  });

  it('keeps the standard messages available for the same signer', () => {
    // createWasmRegistry extends defaultRegistryTypes: one wallet, one registry,
    // so a contract page can send and stake without a second signing stack.
    expect(registry.lookupType('/cosmos.bank.v1beta1.MsgSend')).toBeTruthy();
    expect(registry.lookupType('/cosmos.staking.v1beta1.MsgDelegate')).toBeTruthy();
  });

  it('publishes the module’s own code-size ceiling', () => {
    expect(MAX_WASM_CODE_SIZE).toBe(256 * 1024);
  });
});

describe('MsgStoreCode', () => {
  it('encodes wasm_code=1 (bytes) then sender=2 (string)', () => {
    expect(encode(MSG_STORE_CODE, { wasmCode: Uint8Array.from(CODE), sender: SENDER })).toEqual([
      ...lenDelim(1, CODE),
      ...lenDelim(2, utf8(SENDER)),
    ]);
  });

  it('drops an empty module instead of writing a zero-length field', () => {
    // x/wasm rejects empty code; the client must not dress that up as a
    // well-formed message whose failure it cannot explain to the user.
    expect(encode(MSG_STORE_CODE, { wasmCode: new Uint8Array(), sender: SENDER })).toEqual(lenDelim(2, utf8(SENDER)));
  });
});

describe('MsgInstantiateContract', () => {
  it('encodes sender=1, code_id=2, label=3, init_msg=4 in field order', () => {
    const init = utf8('{"owner":"mall1abc"}');
    expect(
      encode(MSG_INSTANTIATE_CONTRACT, {
        sender: SENDER,
        codeId: '41',
        label: 'jar',
        initMsg: Uint8Array.from(init),
      })
    ).toEqual([
      ...lenDelim(1, utf8(SENDER)),
      ...[tag(2, 0), ...varint(41n)],
      ...lenDelim(3, utf8('jar')),
      ...lenDelim(4, init),
    ]);
  });

  it('carries a code id above 32 bits as a full varint', () => {
    // The classic hand-rolled-varint bug: JS bit operators truncate at 32 bits,
    // which would silently instantiate a different code.
    const big = '12345678901234';
    expect(
      encode(MSG_INSTANTIATE_CONTRACT, { sender: SENDER, codeId: big, label: '', initMsg: new Uint8Array() })
    ).toEqual([...lenDelim(1, utf8(SENDER)), ...[tag(2, 0), ...varint(BigInt(big))]]);
  });

  it('writes no funds or admin field, because this proto declares neither', () => {
    // A caller that passes them — from habit with CosmWasm — must not shift the
    // encoding: unknown keys never reach the wire.
    expect(
      encode(MSG_INSTANTIATE_CONTRACT, {
        sender: SENDER,
        codeId: '1',
        label: 'x',
        initMsg: new Uint8Array([7]),
        funds: [{ denom: 'stake', amount: '1000' }],
        admin: 'mall1admin',
      })
    ).toEqual([
      ...lenDelim(1, utf8(SENDER)),
      ...[tag(2, 0), 1],
      ...lenDelim(3, utf8('x')),
      ...lenDelim(4, [7]),
    ]);
  });

  it('leaves a zero code id off the wire rather than instantiating code 0', () => {
    // '0' is a truthy string, which is how a `if (value)` guard alone would put
    // field 2 on the wire and ask the chain for an id it never issued.
    expect(
      encode(MSG_INSTANTIATE_CONTRACT, {
        sender: SENDER,
        codeId: '0',
        label: 'x',
        initMsg: new Uint8Array([7]),
      })
    ).toEqual([...lenDelim(1, utf8(SENDER)), ...lenDelim(3, utf8('x')), ...lenDelim(4, [7])]);
  });
});

describe('MsgExecuteContract', () => {
  it('encodes sender=1, contract_address=2, msg=3, gas_limit=4', () => {
    const msg = utf8('{"action":"wasm_execute","tip":{}}');
    expect(
      encode(MSG_EXECUTE_CONTRACT, {
        sender: SENDER,
        contractAddress: CONTRACT,
        msg: Uint8Array.from(msg),
        gasLimit: '2000000',
      })
    ).toEqual([
      ...lenDelim(1, utf8(SENDER)),
      ...lenDelim(2, utf8(CONTRACT)),
      ...lenDelim(3, msg),
      ...[tag(4, 0), ...varint(2000000n)],
    ]);
  });

  it('omits a gas limit of zero so the module applies its own default', () => {
    const bytes = encode(MSG_EXECUTE_CONTRACT, {
      sender: SENDER,
      contractAddress: CONTRACT,
      msg: Uint8Array.from(utf8('{}')),
      gasLimit: '0',
    });
    expect(bytes).toEqual([...lenDelim(1, utf8(SENDER)), ...lenDelim(2, utf8(CONTRACT)), ...lenDelim(3, utf8('{}'))]);
  });
});

describe('the code id read back from a store transaction', () => {
  it('reads MsgStoreCodeResponse{uint64 code_id = 1} out of base64', () => {
    expect(decodeCodeIdFromDataBase64(b64([0x08, 41]))).toBe('41');
    expect(decodeCodeIdFromDataBase64(b64([0x08, 0xe8, 0x01]))).toBe('232');
    expect(decodeCodeIdFromDataBase64(b64([0x08, ...varint(BigInt('9007199254740993'))]))).toBe('9007199254740993');
  });

  it('reads the id out of the TxMsgData Any wrapper the chain actually emits', () => {
    const any = [
      ...lenDelim(1, utf8('/marketplace.wasm.types.v1.MsgStoreCodeResponse')),
      ...lenDelim(2, [0x08, 41]),
    ];
    expect(decodeCodeIdFromDataBase64(b64(lenDelim(2, any)))).toBe('41');
    // Captured from a real store on the local test chain (code_id = 1).
    expect(
      decodeCodeIdFromDataBase64('EjUKLy9tYXJrZXRwbGFjZS53YXNtLnR5cGVzLnYxLk1zZ1N0b3JlQ29kZVJlc3BvbnNlEgIIAQ==')
    ).toBe('1');
  });

  it('ignores a wrapped response for a different message', () => {
    const any = [
      ...lenDelim(1, utf8('/marketplace.wasm.types.v1.MsgInstantiateContractResponse')),
      ...lenDelim(2, [0x08, 41]),
    ];
    expect(decodeCodeIdFromDataBase64(b64(lenDelim(2, any)))).toBeNull();
  });

  it('refuses anything that is not a code-id message rather than guessing', () => {
    expect(decodeCodeIdFromDataBase64(undefined)).toBeNull();
    expect(decodeCodeIdFromDataBase64(null)).toBeNull();
    expect(decodeCodeIdFromDataBase64('')).toBeNull();
    // A bare tag with no value byte.
    expect(decodeCodeIdFromDataBase64(b64([0x08]))).toBeNull();
    // Not field 1 / not a varint: some other response message.
    expect(decodeCodeIdFromDataBase64(b64([0x12, 0x01, 0x2a]))).toBeNull();
    // code_id = 0 is not an id the chain ever issues.
    expect(decodeCodeIdFromDataBase64(b64([0x08, 0x00]))).toBeNull();
    // A varint whose continuation bit runs off the end of the message.
    expect(decodeCodeIdFromDataBase64(b64([0x08, 0x80]))).toBeNull();
    expect(decodeCodeIdFromDataBase64('not base64 at all !!')).toBeNull();
  });
});

describe('the duplicate-store rejection', () => {
  it('recovers the existing id from the keeper’s own sentence', () => {
    // ErrDuplicateCode is the only reason a re-upload of identical bytes can
    // succeed at all, and the id travels inside its message text.
    expect(codeIdFromDuplicateError('failed to store code: code already stored under id 41')).toBe('41');
    expect(codeIdFromDuplicateError('Code already stored under id 7')).toBe('7');
  });

  it('stays null for every other rejection', () => {
    expect(codeIdFromDuplicateError('out of gas')).toBeNull();
    expect(codeIdFromDuplicateError('unauthorized')).toBeNull();
    expect(codeIdFromDuplicateError(undefined)).toBeNull();
    expect(codeIdFromDuplicateError('code already stored under id')).toBeNull();
  });
});
