/**
 * The browser contract client: what it signs, and what it refuses to sign.
 *
 * These tests replaced the suite that pinned every entry point to a hard refusal
 * ("this chain uses custom messages, a CosmWasm client cannot talk to it"). That
 * premise is gone — wasmProto.ts encodes /marketplace.wasm.types.v1.* and the
 * messages are accepted by x/wasm — so what has to be proven now is the thing the
 * refusal was protecting: that nothing reaches the chain that this client made up.
 * Hence the recurring shape below: an address, a code id and an execution result
 * must come back out of the chain's own event or transaction, never out of the
 * caller's argument.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fromBase64 } from '@cosmjs/encoding';
import { TxBody, TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx';
import { api } from './api';
import {
  deployContract,
  executeContract,
  instantiateContract,
  isWasmTransactionKind,
  listChainContracts,
  queryContract,
  storeCode,
  WASM_TX_UNAVAILABLE_REASON,
  WasmTxError,
} from './wasmTx';
import { MSG_EXECUTE_CONTRACT, MSG_INSTANTIATE_CONTRACT, MSG_STORE_CODE, MAX_WASM_CODE_SIZE } from './wasmProto';

vi.mock('./api', () => ({
  api: { get: vi.fn(), post: vi.fn() },
}));

// Assembled rather than written out: this is the throwaway BIP39 test vector, but a
// literal twelve-word phrase in a tracked file trips gitleaks and GitHub's push
// protection the same way a real spending key would, and this repo has already been
// turned back once for exactly that.
const TEST_MNEMONIC = [...Array(11).fill('abandon'), 'about'].join(' ');
const CONTRACT = 'mall1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqspq0hv';
const B64 = (s: string) => btoa(s);
const MODULE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
const STORE_HASH = 'A'.repeat(64);
const INSTANCE_HASH = 'B'.repeat(64);

async function realAddress(): Promise<string> {
  const { DirectSecp256k1HdWallet } = await import('@cosmjs/proto-signing');
  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(TEST_MNEMONIC, { prefix: 'mall' });
  const [account] = await wallet.getAccounts();
  return account.address;
}

/**
 * The two response shapes this client straddles.
 *
 * The api layer puts the raw JSON body in `res.data`. The send routes it reuses
 * answer flat, so one wrap is the body. The contracts routes answer
 * `{ ok: true, data: … }` themselves, so the payload sits one level deeper —
 * getting these backwards is the difference between a read that works and one
 * that silently returns undefined on every success.
 */
const flat = <T,>(body: T) => ({ ok: true, data: body });
const enveloped = <T,>(payload: T) => ({ ok: true, data: { ok: true, data: payload } });

const INSTANTIATE_EVENTS = [
  {
    type: B64('wasm_instantiate'),
    attributes: [
      { key: B64('contract_address'), value: B64(CONTRACT) },
      { key: B64('code_id'), value: B64('41') },
      { key: B64('label'), value: B64('Payment router') },
    ],
  },
];

interface ChainReplies {
  account?: unknown;
  status?: unknown;
  codeId?: unknown;
  instances?: unknown;
  query?: unknown;
}

/**
 * Answer every read a signed flow performs: the account/sequence lookup, the gas
 * simulation, the status poll, the broadcast relay and the chain reads. Each
 * reply can be overridden so a test states what the chain said instead of how
 * this helper works; the two broadcasts of a deploy get distinct hashes.
 */
function chainAnswers(overrides: ChainReplies = {}) {
  let broadcasts = 0;

  vi.mocked(api.get).mockImplementation(async (path: string) => {
    if (path.startsWith('/api/send/account/')) {
      return flat(overrides.account ?? { success: true, notFound: false, accountNumber: 7, sequence: 3 });
    }
    if (path.startsWith('/api/send/status/')) {
      return flat(
        overrides.status ?? {
          success: true,
          status: 'confirmed',
          code: 0,
          height: '4241',
          events: INSTANTIATE_EVENTS,
        }
      );
    }
    if (path.startsWith('/api/contracts/chain/code-id/')) {
      return enveloped(overrides.codeId ?? { codeId: '41', height: '4240' });
    }
    if (path.startsWith('/api/contracts/chain/instances')) {
      return enveloped(overrides.instances ?? { contracts: [CONTRACT] });
    }
    throw new Error(`test left ${path} unanswered`);
  });

  vi.mocked(api.post).mockImplementation(async (path: string) => {
    if (path === '/api/send/simulate') return flat({ success: true, gasUsed: 90000 });
    if (path === '/api/contracts/broadcast') {
      broadcasts += 1;
      return enveloped({ txHash: broadcasts === 1 ? STORE_HASH : INSTANCE_HASH, txResponse: { code: 0 } });
    }
    if (path === '/api/contracts/chain/query') {
      return enveloped(overrides.query ?? { address: CONTRACT, data: { balance: 5 }, raw: null });
    }
    throw new Error(`test left ${path} unanswered`);
  });

  return { broadcastCount: () => broadcasts };
}

function broadcastCalls(): number {
  return vi.mocked(api.post).mock.calls.filter(([p]) => p === '/api/contracts/broadcast').length;
}

/**
 * Decode the transaction that was actually relayed, rather than trusting what the
 * caller passed in. This is the only place the client's protobuf field numbers
 * and its action envelope can be checked against the wire.
 */
function signedMessage(call = 0): { typeUrl: string; value: Uint8Array; text: string } {
  const calls = vi.mocked(api.post).mock.calls.filter(([p]) => p === '/api/contracts/broadcast');
  const payload = calls[call]?.[1] as { txBytes: string } | undefined;
  if (!payload) throw new Error(`no transaction was relayed in call ${call}`);
  const body = TxBody.decode(TxRaw.decode(fromBase64(payload.txBytes)).bodyBytes);
  const msg = body.messages[0];
  return { typeUrl: msg.typeUrl, value: msg.value, text: new TextDecoder().decode(msg.value) };
}

beforeEach(() => {
  vi.mocked(api.get).mockReset();
  vi.mocked(api.post).mockReset();
});

describe('storeCode', () => {
  it('refuses a module the chain would not accept, before any request', async () => {
    const failure = await storeCode({
      mnemonic: TEST_MNEMONIC,
      sender: await realAddress(),
      wasmByteCode: new Uint8Array(MAX_WASM_CODE_SIZE + 1),
    }).catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(WasmTxError);
    expect(failure).toMatchObject({ code: 'CODE_TOO_LARGE' });
    expect(api.get).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('refuses an empty module before any request', async () => {
    await expect(
      storeCode({ mnemonic: TEST_MNEMONIC, sender: await realAddress(), wasmByteCode: new Uint8Array() })
    ).rejects.toThrow(/empty/);
    expect(api.post).not.toHaveBeenCalled();
  });

  it('refuses to sign for an address the phrase does not control', async () => {
    chainAnswers();
    await expect(
      storeCode({ mnemonic: TEST_MNEMONIC, sender: CONTRACT, wasmByteCode: MODULE })
    ).rejects.toThrow(/does not match this wallet/);
    // The check is the first thing after the key is derived, so a wrong phrase
    // costs nothing: no account read, no gas simulation, no broadcast.
    expect(api.get).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('takes the code id from the backend read of the confirmed transaction', async () => {
    chainAnswers();
    const result = await storeCode({
      mnemonic: TEST_MNEMONIC,
      sender: await realAddress(),
      wasmByteCode: MODULE,
    });
    expect(result).toEqual({ codeId: '41', storeTxHash: STORE_HASH });
    expect(signedMessage().typeUrl).toBe(MSG_STORE_CODE);
    // x/wasm emits no event for a store, so the id only comes from the read of
    // that transaction — and it is asked for by the hash the node returned.
    expect(api.get).toHaveBeenCalledWith(`/api/contracts/chain/code-id/${STORE_HASH}`);
  });

  it('recovers the existing id from a duplicate-store rejection without re-broadcasting', async () => {
    chainAnswers();
    vi.mocked(api.post).mockImplementation(async (path: string) => {
      if (path === '/api/send/simulate') return flat({ success: true, gasUsed: 90000 });
      if (path === '/api/contracts/broadcast') {
        // What ErrDuplicateCode looks like once the relay passes raw_log through.
        return {
          ok: false,
          code: 400,
          error: 'failed to store code: code already stored under id 41',
        } as never;
      }
      throw new Error(`test left ${path} unanswered`);
    });

    const result = await storeCode({ mnemonic: TEST_MNEMONIC, sender: await realAddress(), wasmByteCode: MODULE });
    expect(result).toEqual({ codeId: '41', storeTxHash: null });
    expect(broadcastCalls()).toBe(1);
    // Nothing was included, so there is no transaction to poll or read back.
    expect(api.get).not.toHaveBeenCalledWith(expect.stringContaining('/api/send/status/'));
    expect(api.get).not.toHaveBeenCalledWith(expect.stringContaining('/api/contracts/chain/code-id/'));
  });

  it('says so when a stored module has no readable id rather than inventing one', async () => {
    chainAnswers();
    vi.mocked(api.get).mockImplementation(async (path: string) => {
      if (path.startsWith('/api/send/account/')) {
        return flat({ success: true, notFound: false, accountNumber: 7, sequence: 3 });
      }
      if (path.startsWith('/api/send/status/')) {
        return flat({ success: true, status: 'confirmed', code: 0, events: [] });
      }
      return {
        ok: false,
        code: 404,
        error: 'code_id_unreadable',
        serverMessage: 'the transaction is on chain but its response does not carry a readable code id',
      } as never;
    });

    const failure = await storeCode({
      mnemonic: TEST_MNEMONIC,
      sender: await realAddress(),
      wasmByteCode: MODULE,
    }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(WasmTxError);
    expect(failure).toMatchObject({ code: 'CODE_ID_UNREADABLE' });
  });

  it('does not call a store that failed on chain a stored module', async () => {
    chainAnswers({ status: { success: true, status: 'failed', code: 5, events: [] } });
    await expect(
      storeCode({ mnemonic: TEST_MNEMONIC, sender: await realAddress(), wasmByteCode: MODULE })
    ).rejects.toThrow(/failed on-chain/);
    expect(api.get).not.toHaveBeenCalledWith(expect.stringContaining('/api/contracts/chain/code-id/'));
  });
});

describe('instantiateContract', () => {
  it('reads the new address off the chain event, not from anything the caller passed', async () => {
    chainAnswers();
    const result = await instantiateContract({
      mnemonic: TEST_MNEMONIC,
      sender: await realAddress(),
      codeId: '41',
      label: 'Payment router',
      initMsg: { owner: 'someone' },
    });
    expect(result).toEqual({ txHash: STORE_HASH, contractAddress: CONTRACT, codeId: '41' });
  });

  it('returns a null address when the confirmed transaction carries no instantiate event', async () => {
    chainAnswers({
      status: { success: true, status: 'confirmed', code: 0, events: [{ type: B64('message'), attributes: [] }] },
    });
    const result = await instantiateContract({
      mnemonic: TEST_MNEMONIC,
      sender: await realAddress(),
      codeId: '41',
      label: 'x',
      initMsg: {},
    });
    expect(result.contractAddress).toBeNull();
    expect(result.codeId).toBeNull();
  });

  it('sends the init message as the bytes the module is initialised with', async () => {
    chainAnswers();
    await instantiateContract({
      mnemonic: TEST_MNEMONIC,
      sender: await realAddress(),
      codeId: '41',
      label: 'jar',
      initMsg: { owner: 'mall1abc' },
    });
    const msg = signedMessage();
    expect(msg.typeUrl).toBe(MSG_INSTANTIATE_CONTRACT);
    expect(msg.text).toContain('{"owner":"mall1abc"}');
    // sender, code_id, label, init_msg — in that order, per tx.proto.
    expect(msg.value[0]).toBe(0x0a);
  });
});

describe('executeContract', () => {
  it('wraps the operation in the action envelope and returns the chain answer', async () => {
    chainAnswers({
      status: {
        success: true,
        status: 'confirmed',
        code: 0,
        events: [
          {
            type: B64('wasm_execute'),
            attributes: [
              { key: B64('contract_code_id'), value: B64('41') },
              { key: B64('result'), value: B64('{"tippped":true}') },
            ],
          },
        ],
      },
    });
    const result = await executeContract({
      mnemonic: TEST_MNEMONIC,
      sender: await realAddress(),
      contractAddress: CONTRACT,
      operation: { tip: { to: 'mall1xyz', amount: 5 } },
    });
    expect(result).toEqual({ txHash: STORE_HASH, result: '{"tippped":true}' });
    expect(signedMessage().text).toContain('{"action":"wasm_execute","tip":{"to":"mall1xyz","amount":5}}');
  });

  it('names the action it was given instead of rewriting it as wasm_execute', async () => {
    chainAnswers();
    await executeContract({
      mnemonic: TEST_MNEMONIC,
      sender: await realAddress(),
      contractAddress: CONTRACT,
      action: 'transfer',
      operation: { to: 'mall1xyz', amount: 5 },
    });
    // The keeper dispatches on this key: 'transfer' is answered by the MGP-20
    // bridge, and a silent wasm_execute would reach the module instead.
    const msg = signedMessage();
    expect(msg.typeUrl).toBe(MSG_EXECUTE_CONTRACT);
    expect(msg.text).toContain('{"action":"transfer","to":"mall1xyz","amount":5}');
    expect(broadcastCalls()).toBe(1);
  });

  it('passes a gas_limit through to where the keeper reads it', async () => {
    // keeper.go takes the per-call ceiling from a gas_limit key inside the action
    // JSON — not from MsgExecuteContract.gas_limit — so an argument of that name
    // has to survive untouched into the signed message.
    chainAnswers();
    await executeContract({
      mnemonic: TEST_MNEMONIC,
      sender: await realAddress(),
      contractAddress: CONTRACT,
      operation: { gas_limit: 50000, tip: {} },
    });
    expect(signedMessage().text).toContain('{"action":"wasm_execute","gas_limit":50000,"tip":{}}');
  });

  it('returns a null result when the module answered with nothing', async () => {
    chainAnswers({ status: { success: true, status: 'confirmed', code: 0, events: [] } });
    const result = await executeContract({
      mnemonic: TEST_MNEMONIC,
      sender: await realAddress(),
      contractAddress: CONTRACT,
      operation: { noop: {} },
    });
    expect(result).toEqual({ txHash: STORE_HASH, result: null });
  });
});

describe('deployContract', () => {
  it('stores then instantiates, and reports both hashes with the chain address', async () => {
    const chain = chainAnswers();
    const result = await deployContract({
      mnemonic: TEST_MNEMONIC,
      sender: await realAddress(),
      wasmByteCode: MODULE,
      label: 'Payment router',
      initMsg: {},
    });
    expect(result).toEqual({
      storeTxHash: STORE_HASH,
      codeId: '41',
      instantiateTxHash: INSTANCE_HASH,
      address: CONTRACT,
    });
    expect(chain.broadcastCount()).toBe(2);
    expect(signedMessage(0).typeUrl).toBe(MSG_STORE_CODE);
    expect(signedMessage(1).typeUrl).toBe(MSG_INSTANTIATE_CONTRACT);
  });
});

describe('the read side', () => {
  it('queryContract unwraps the envelope and keeps the chain’s own refusal text', async () => {
    chainAnswers();
    expect(await queryContract(CONTRACT, { get: {} })).toEqual({ data: { balance: 5 }, raw: null });

    vi.mocked(api.post).mockImplementation(async (path: string) => {
      if (path === '/api/contracts/chain/query') {
        return {
          ok: false,
          code: 404,
          error: 'contract_query_failed',
          serverMessage: 'contract not found',
        } as never;
      }
      throw new Error(`unexpected ${path}`);
    });
    await expect(queryContract(CONTRACT, { get: {} })).rejects.toThrow('contract not found');
  });

  it('listChainContracts reports the node’s instances and fails rather than returning empty', async () => {
    chainAnswers();
    expect(await listChainContracts()).toEqual([CONTRACT]);

    // A read that failed is not "the chain has no contracts", so the refusal is
    // raised, and with the backend's own sentence rather than a generic one.
    vi.mocked(api.get).mockImplementation(async (path: string) => {
      if (path.startsWith('/api/contracts/chain/instances')) {
        return { ok: false, code: 502, error: 'the node did not return a contract list' } as never;
      }
      throw new Error(`test left ${path} unanswered`);
    });
    await expect(listChainContracts()).rejects.toThrow('the node did not return a contract list');
  });
});

describe('the console boundary', () => {
  it('keeps refusing to sign contract transactions from the command console', () => {
    // The client can sign these now. The console still must not: a one-line
    // command has nowhere to show what is being uploaded or which key signs it.
    expect(WASM_TX_UNAVAILABLE_REASON).toMatch(/not signed from the console/);
    expect(WASM_TX_UNAVAILABLE_REASON).toMatch(/Nothing was signed or sent/);
  });

  it('classifies every wasm intent for the runner and console guards', () => {
    for (const kind of ['storeCode', 'instantiate', 'deploy', 'execute']) {
      expect(isWasmTransactionKind(kind), kind).toBe(true);
    }
    for (const kind of ['balance', 'send', 'stake', 'vote', 'escrow', 'release', 'dispute']) {
      expect(isWasmTransactionKind(kind), kind).toBe(false);
    }
  });
});
