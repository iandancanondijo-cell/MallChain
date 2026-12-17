const request = require('supertest');
const express = require('express');

// The caller identity has to vary between requests for a two-party flow, so
// middleware/auth is mocked against this object rather than a fixed user id.
const who = { userId: 'user1' };

jest.mock('../models/Contract', () => ({
  find: jest.fn(),
  create: jest.fn(),
  findById: jest.fn(),
  findOneAndDelete: jest.fn(),
}));
jest.mock('../models/user', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));
jest.mock('../services/notificationEngine', () => ({ notify: jest.fn().mockResolvedValue({}) }));
// A fake blind index keeps the share lookup assertable without the real
// HMAC keys, and a fake decrypt stands in for the stored-encrypted wallet.
jest.mock('../utils/fieldEncryption', () => ({
  blindIndex: (addr) => `blind:${addr}`,
  decryptField: (stored) => (typeof stored === 'string' ? stored.replace(/^enc:/, '') : stored),
}));
jest.mock('../middleware/auth', () =>
  jest.fn((req, res, next) => {
    req.user = { _id: who.userId };
    next();
  })
);
jest.mock('axios', () => ({ post: jest.fn(), get: jest.fn() }));

const axios = require('axios');
const Contract = require('../models/Contract');
const User = require('../models/user');
const { notify } = require('../services/notificationEngine');
const contractsRoutes = require('../routes/contracts');

const PEER_ADDRESS = 'mall1qv8pjfp08fz4qkmxw97g0y5a4zemajw5d9nlcy';
const OWNER_ADDRESS = 'mall1qvdrzjzlw6x6fw7jayqpwtj9t3ec4gdchnnmtc';
const CONTRACT_ADDRESS = 'mall1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
// A cosmos tx hash is 64 hex characters. The routes under test now check that
// shape and ask the node about the transaction itself, so a fixture has to look
// like what a real broadcast returns — '0xREAL' would only ever have exercised
// the placeholder path this file exists to retire.
const REAL_HASH = 'A'.repeat(64);
const STORE_HASH = 'B'.repeat(64);

/**
 * What the LCD's GET /cosmos/tx/v1beta1/txs/<hash> answers for a transaction
 * that is really on the chain. `events` is only filled in for instantiations,
 * because that is where the contract address comes from; `data` is only filled
 * in for a store, because that is where its code id comes from.
 */
function lcdTx({ code = 0, height = '4241', hash = REAL_HASH, events, data } = {}) {
  return {
    data: {
      tx_response: {
        txhash: hash,
        code,
        height: String(height),
        ...(code !== 0 ? { raw_log: 'out of gas' } : {}),
        ...(events ? { events } : {}),
        ...(data ? { data } : {}),
      },
    },
  };
}

/** Both node tx endpoints send event attribute keys AND values base64-encoded. */
const b64 = (value) => Buffer.from(String(value), 'utf8').toString('base64');

/**
 * What CometBFT's /tx?hash= answers for a MsgStoreCode that succeeded. x/wasm
 * emits no event for a store, so the new code id travels only in this ABCI
 * `data` field — the proto-marshalled MsgStoreCodeResponse, which for the single
 * field it carries is `08 <varint>`.
 */
function storeData(codeId) {
  const bytes = [0x08];
  let v = BigInt(codeId);
  for (;;) {
    const low = Number(v & 0x7fn);
    v >>= 7n;
    bytes.push(v > 0n ? low | 0x80 : low);
    if (v === 0n) break;
  }
  return Buffer.from(bytes).toString('base64');
}

/** The TxMsgData.msg_responses wrapper cosmos-sdk v0.53 actually emits. */
function wrappedStoreData(codeId, typeUrl = '/marketplace.wasm.types.v1.MsgStoreCodeResponse') {
  const varint = (n) => {
    const out = [];
    let v = BigInt(n);
    for (;;) {
      const low = Number(v & 0x7fn);
      v >>= 7n;
      out.push(v > 0n ? low | 0x80 : low);
      if (v === 0n) return out;
    }
  };
  const lenField = (field, payload) => [(field << 3) | 2, ...varint(payload.length), ...payload];
  const response = [...Buffer.from(storeData(codeId), 'base64')];
  const any = [...lenField(1, [...Buffer.from(typeUrl, 'utf8')]), ...lenField(2, response)];
  return Buffer.from(lenField(2, any)).toString('base64');
}

/**
 * What the chain really emits for MsgInstantiateContract: a `wasm_instantiate`
 * event carrying `contract_address`, `code_id` and `label`
 * (x/wasm/keeper/keeper.go:175-183). This is x/wasm written for this chain, not
 * CosmWasm, so there is no `instantiate` event and no `_contract_address` key,
 * and a reader that looked for those would find nothing and fall back to the
 * caller's claim — which is the whole thing this route must not do.
 */
function instantiateEvents({ address = CONTRACT_ADDRESS, codeId = '41', label = 'settlement-rail' } = {}) {
  const attr = (key, value) => ({ key: b64(key), value: b64(value) });
  return [
    {
      type: b64('wasm_instantiate'),
      attributes: [
        attr('contract_address', address),
        ...(codeId ? [attr('code_id', codeId)] : []),
        ...(label ? [attr('label', label)] : []),
      ],
    },
    { type: b64('message'), attributes: [attr('action', 'instantiate_contract'), attr('module', 'wasm')] },
  ];
}

/**
 * What CometBFT's /tx?hash= answers for a transaction it has. The route falls
 * back to this endpoint when the LCD cannot give an answer, because this chain's
 * LCD panics on some custom message types (services/mallcoinTxBuilder.js:71
 * documents it, services/explorerService.js:219 works around it the same way),
 * and an unrelated decode failure must not be reported as a fake deployment.
 */
function rpcTx({ code = 0, height = '4241', events = [], data } = {}) {
  return {
    data: {
      result: {
        height: String(height),
        tx_result: { code, events, ...(data ? { data } : {}) },
      },
    },
  };
}

// The ways each endpoint can answer. A transaction only counts as missing when
// both say it is missing; either one refusing to answer is the node being
// unreachable, which is a different verdict and a different status code.
const LCD_MISSING = { __throw: { response: { status: 404 } } };
const LCD_PANIC = { __throw: { response: { status: 500 } } };
const LCD_UNREACHABLE = { __throw: new Error('connect ECONNREFUSED 127.0.0.1:1317') };
const RPC_MISSING = { data: { error: { code: -32603, data: `tx (${REAL_HASH}) not found` } } };
const RPC_UNREACHABLE = { __throw: new Error('socket hang up') };

/**
 * Answer the route's two lookups independently, dispatched on the URL, so a test
 * can state what each endpoint said rather than what one mock returned.
 */
function nodeLookups({ rest, rpc } = {}) {
  axios.get.mockImplementation(async (url) => {
    const isLcd = String(url).includes('/cosmos/tx/v1beta1/txs/');
    const answer = isLcd ? rest : rpc;
    if (answer === undefined) throw new Error(`test left the ${isLcd ? 'LCD' : 'RPC'} lookup unanswered`);
    if (answer.__throw) throw answer.__throw;
    return answer;
  });
}

/**
 * The same dispatch, but keyed on which transaction is being asked about, so a
 * deploy backed by two transactions can be given a different receipt for each
 * rather than the same body twice.
 */
function txByHash({ rest = {}, rpc = {} } = {}) {
  axios.get.mockImplementation(async (url) => {
    const isLcd = String(url).includes('/cosmos/tx/v1beta1/txs/');
    const hash = isLcd
      ? decodeURIComponent(String(url).split('/txs/')[1] || '')
      : decodeURIComponent((String(url).match(/hash=0x([0-9a-fA-F]+)/) || [])[1] || '');
    const answer = (isLcd ? rest : rpc)[hash.toUpperCase()];
    if (answer === undefined) throw new Error(`test left ${hash} unanswered on the ${isLcd ? 'LCD' : 'RPC'}`);
    if (answer.__throw) throw answer.__throw;
    return answer;
  });
}


/**
 * A Contract document the way mongoose hands one back: mutable fields, a save
 * that records it was called, and toObject for the response.
 */
function doc(over = {}) {
  const d = {
    _id: 'c1',
    userId: 'user1',
    name: 'Escrow',
    type: 'wasm',
    code: '(module)',
    address: 'mall1contractaddr',
    txs: 0,
    status: 'active',
    counterpartyAddress: '',
    counterpartyUserId: null,
    offerStatus: '',
    offerNote: '',
    offeredAt: null,
    respondedAt: null,
    saves: 0,
    save() { d.saves += 1; return Promise.resolve(d); },
    toObject() {
      const { save, saves, toObject, ...rest } = d;
      return rest;
    },
    ...over,
  };
  return d;
}

/** User.findOne(...).select(...).lean() and User.find(...).select(...).lean() */
function chainable(value) {
  const q = { select: jest.fn(() => q), lean: jest.fn(() => Promise.resolve(value)) };
  return q;
}

let app;
beforeAll(() => {
  app = express();
  app.use(express.json());
  app.use('/api/contracts', contractsRoutes);
});

beforeEach(() => {
  jest.clearAllMocks();
  who.userId = 'user1';
  notify.mockResolvedValue({});
});

describe('contracts routes', () => {
  test("GET / lists only the caller's contracts, persisted (not lost on restart)", async () => {
    Contract.find.mockReturnValue({
      sort: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([{ _id: 'c1', name: 'Escrow' }]),
    });

    const res = await request(app).get('/api/contracts');

    expect(res.status).toBe(200);
    expect(Contract.find).toHaveBeenCalledWith({ userId: 'user1' });
    expect(res.body.data).toEqual([{ _id: 'c1', name: 'Escrow' }]);
  });

  test('POST /deploy creates a real Contract document scoped to the caller', async () => {
    Contract.create.mockResolvedValue(doc());

    const res = await request(app).post('/api/contracts/deploy').send({ name: 'Escrow', type: 'wasm', code: '(module)' });

    expect(res.status).toBe(200);
    expect(Contract.create).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user1', name: 'Escrow' }));
  });

  test('a deploy that never broadcast anything is recorded with no address and no hash', async () => {
    // The route used to put '0x' + randomBytes(20) in `address` here. That
    // string is indistinguishable from a real contract wherever it is shown, so
    // the record looked like a deployment that had happened.
    Contract.create.mockResolvedValue(doc({ address: null, txHash: null }));

    const res = await request(app).post('/api/contracts/deploy').send({ name: 'Draft', type: 'wasm', code: '(module)' });

    expect(res.status).toBe(200);
    expect(Contract.create).toHaveBeenCalledWith(expect.objectContaining({ address: null, txHash: null }));
    expect(axios.get).not.toHaveBeenCalled();
    expect(res.body.data.address).toBeNull();
  });

  test('the deploy address comes from the chain event, not from what the caller claimed', async () => {
    Contract.create.mockResolvedValue(doc({ address: CONTRACT_ADDRESS, txHash: REAL_HASH }));
    axios.get.mockResolvedValue(lcdTx({ events: instantiateEvents() }));

    const res = await request(app)
      .post('/api/contracts/deploy')
      .send({ name: 'Escrow', type: 'wasm', code: '(module)', txHash: REAL_HASH, address: OWNER_ADDRESS, label: 'my-label' });

    expect(res.status).toBe(200);
    expect(axios.get).toHaveBeenCalledWith(
      expect.stringContaining(`/cosmos/tx/v1beta1/txs/${REAL_HASH}`),
      expect.objectContaining({ timeout: expect.any(Number) })
    );
    // OWNER_ADDRESS is a real account address the caller wished the contract
    // had; the chain says otherwise, and the chain wins. The code id and label
    // are taken from the same event rather than from the request body.
    expect(Contract.create).toHaveBeenCalledWith(
      expect.objectContaining({ address: CONTRACT_ADDRESS, txHash: REAL_HASH, codeId: '41', label: 'settlement-rail' })
    );
  });

  test('event attributes that arrive already decoded are read the same way', async () => {
    // The route cannot assume one node build's encoding: CometBFT /tx base64s
    // attribute keys and values, a REST layer in front of it may hand them back
    // as text, and both have to yield the same address rather than one of them
    // silently falling through to the caller's claim.
    Contract.create.mockResolvedValue(doc());
    axios.get.mockResolvedValue(
      lcdTx({ events: [{ type: 'wasm_instantiate', attributes: [{ key: 'contract_address', value: CONTRACT_ADDRESS }] }] })
    );

    const res = await request(app)
      .post('/api/contracts/deploy')
      .send({ name: 'Escrow', type: 'wasm', code: '(module)', txHash: REAL_HASH });

    expect(res.status).toBe(200);
    expect(Contract.create).toHaveBeenCalledWith(expect.objectContaining({ address: CONTRACT_ADDRESS }));
  });

  test('a confirmed instantiate whose event carries no address records none', async () => {
    // The transaction is really there but its wasm_instantiate event has no
    // readable contract_address. Keeping the caller's string would be the
    // fabrication this route was rewritten to stop.
    Contract.create.mockResolvedValue(doc());
    axios.get.mockResolvedValue(lcdTx({ events: [{ type: b64('message'), attributes: [{ key: b64('action'), value: b64('instantiate_contract') }] }] }));

    const res = await request(app)
      .post('/api/contracts/deploy')
      .send({ name: 'Escrow', type: 'wasm', code: '(module)', txHash: REAL_HASH, address: CONTRACT_ADDRESS });

    expect(res.status).toBe(200);
    expect(Contract.create).toHaveBeenCalledWith(expect.objectContaining({ address: null, txHash: REAL_HASH }));
  });

  test('the store transaction fills in a code id the instantiate event does not carry', async () => {
    // MsgStoreCode emits no event, so its id is only in that transaction's ABCI
    // data (field 1, varint). Here it is 300, which needs two varint bytes, so a
    // reader that only took bytes[1] would record 44.
    Contract.create.mockResolvedValue(doc());
    txByHash({
      rest: {
        [STORE_HASH]: lcdTx({ hash: STORE_HASH, height: '4240', data: storeData(300) }),
        [REAL_HASH]: lcdTx({ hash: REAL_HASH, events: instantiateEvents({ codeId: null, label: null }) }),
      },
    });

    const res = await request(app)
      .post('/api/contracts/deploy')
      .send({ name: 'Escrow', type: 'wasm', code: '(module)', storeTxHash: STORE_HASH, txHash: REAL_HASH, label: 'settlement-rail' });

    expect(res.status).toBe(200);
    expect(Contract.create).toHaveBeenCalledWith(
      expect.objectContaining({ storeTxHash: STORE_HASH, codeId: '300', label: 'settlement-rail' })
    );
  });

  test('the instantiate event wins over the store transaction where the two disagree', async () => {
    // Two receipts for one record can name different codes if a client paired
    // the wrong store hash. The instance's own event describes this contract, so
    // that is what the record carries; the disagreement is a warning, not a
    // refusal, because both transactions really happened.
    Contract.create.mockResolvedValue(doc());
    txByHash({
      rest: {
        [STORE_HASH]: lcdTx({ hash: STORE_HASH, data: storeData(7) }),
        [REAL_HASH]: lcdTx({ hash: REAL_HASH, events: instantiateEvents({ codeId: '41' }) }),
      },
    });

    const res = await request(app)
      .post('/api/contracts/deploy')
      .send({ name: 'Escrow', type: 'wasm', code: '(module)', storeTxHash: STORE_HASH, txHash: REAL_HASH });

    expect(res.status).toBe(200);
    expect(Contract.create).toHaveBeenCalledWith(expect.objectContaining({ codeId: '41', storeTxHash: STORE_HASH }));
  });

  test('a store transaction the node does not have stops the whole deploy', async () => {
    txByHash({
      rest: { [STORE_HASH]: LCD_MISSING, [REAL_HASH]: lcdTx({ hash: REAL_HASH, events: instantiateEvents() }) },
      rpc: { [STORE_HASH]: { data: { error: { code: -32603, data: `tx (${STORE_HASH}) not found` } } } },
    });

    const res = await request(app)
      .post('/api/contracts/deploy')
      .send({ name: 'Escrow', type: 'wasm', code: '(module)', storeTxHash: STORE_HASH, txHash: REAL_HASH });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/does not have that store transaction/);
    expect(Contract.create).not.toHaveBeenCalled();
  });

  test('a store transaction that failed on-chain is refused by name', async () => {
    txByHash({ rest: { [STORE_HASH]: lcdTx({ hash: STORE_HASH, code: 3 }) } });

    const res = await request(app)
      .post('/api/contracts/deploy')
      .send({ name: 'Escrow', type: 'wasm', code: '(module)', storeTxHash: STORE_HASH });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/store transaction failed on-chain \(code 3\)/);
    expect(Contract.create).not.toHaveBeenCalled();
  });

  test('a deploy hash that is not on the chain records nothing', async () => {
    nodeLookups({ rest: LCD_MISSING, rpc: RPC_MISSING });

    const res = await request(app)
      .post('/api/contracts/deploy')
      .send({ name: 'Escrow', type: 'wasm', code: '(module)', txHash: REAL_HASH });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/the node does not have that instantiation transaction/);
    expect(Contract.create).not.toHaveBeenCalled();
  });

  test('a deployment the LCD cannot decode is still recorded when the RPC has it', async () => {
    // The panic is a limitation of this chain's REST GetTx, not evidence about
    // the transaction, so treating it as "not on the chain" would refuse real
    // deployments. Both lookups have to say no before the claim does.
    nodeLookups({ rest: LCD_PANIC, rpc: rpcTx({ height: '332512' }) });
    Contract.create.mockResolvedValue(doc({ address: null, txHash: REAL_HASH }));

    const res = await request(app)
      .post('/api/contracts/deploy')
      .send({ name: 'Escrow', type: 'wasm', code: '(module)', txHash: REAL_HASH });

    expect(res.status).toBe(200);
    expect(Contract.create).toHaveBeenCalledWith(expect.objectContaining({ txHash: REAL_HASH }));
  });

  test('an instantiation the chain rejected is refused, not recorded as active', async () => {
    axios.get.mockResolvedValue(lcdTx({ code: 5, height: '4242' }));

    const res = await request(app)
      .post('/api/contracts/deploy')
      .send({ name: 'Escrow', type: 'wasm', code: '(module)', txHash: REAL_HASH });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/failed on-chain \(code 5\)/);
    expect(Contract.create).not.toHaveBeenCalled();
  });

  test('a deployment is not recorded while the node cannot be asked about it', async () => {
    nodeLookups({ rest: LCD_UNREACHABLE, rpc: RPC_UNREACHABLE });

    const res = await request(app)
      .post('/api/contracts/deploy')
      .send({ name: 'Escrow', type: 'wasm', code: '(module)', txHash: REAL_HASH });

    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/could not be reached/);
    expect(Contract.create).not.toHaveBeenCalled();
  });

  test('a made-up address shape is refused instead of stored', async () => {
    const res = await request(app)
      .post('/api/contracts/deploy')
      .send({ name: 'Escrow', type: 'wasm', code: '(module)', address: '0x471b17cf5b4d1e0d5a8e0d4b9a6d5e6c1f1a5f11' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/contract address/);
    expect(Contract.create).not.toHaveBeenCalled();
  });

  test('GET /:id 403s when the contract belongs to someone else', async () => {
    Contract.findById.mockResolvedValue(doc({ userId: 'someoneElse' }));

    const res = await request(app).get('/api/contracts/c1');

    expect(res.status).toBe(403);
  });

  test('GET /:id is readable by the account it was shared with', async () => {
    Contract.findById.mockResolvedValue(doc({ userId: 'owner2', counterpartyUserId: 'user1', offerStatus: 'offered' }));

    const res = await request(app).get('/api/contracts/c1');

    expect(res.status).toBe(200);
    expect(res.body.data.party).toBe('counterparty');
  });

  test('DELETE /:id only deletes contracts owned by the caller', async () => {
    Contract.findOneAndDelete.mockResolvedValue({ _id: 'c1' });

    const res = await request(app).delete('/api/contracts/c1');

    expect(res.status).toBe(200);
    expect(Contract.findOneAndDelete).toHaveBeenCalledWith({ _id: 'c1', userId: 'user1' });
  });
});

describe('GET /chain/instances', () => {
  test('hands back the node\'s own list of instantiated addresses', async () => {
    axios.get.mockResolvedValue({ data: { contracts: [CONTRACT_ADDRESS, PEER_ADDRESS] } });

    const res = await request(app).get('/api/contracts/chain/instances');

    expect(res.status).toBe(200);
    // x/wasm on this chain, not CosmWasm: the REST path is the marketplace one.
    expect(axios.get).toHaveBeenCalledWith(
      expect.stringContaining('/marketplace/wasm/v1/contracts'),
      expect.objectContaining({ timeout: expect.any(Number) })
    );
    expect(res.body.data.contracts).toEqual([CONTRACT_ADDRESS, PEER_ADDRESS]);
  });

  test('a node that answers with no list is a 502, not an empty chain', async () => {
    axios.get.mockResolvedValue({ data: {} });

    const res = await request(app).get('/api/contracts/chain/instances');

    expect(res.status).toBe(502);
    expect(res.body.error).toBe('the node did not return a contract list');
  });

  test('the chain\'s own refusal is passed through as the error', async () => {
    axios.get.mockRejectedValue({ response: { data: { message: 'Not Implemented' } } });

    const res = await request(app).get('/api/contracts/chain/instances');

    expect(res.status).toBe(502);
    expect(res.body.error).toBe('Not Implemented');
  });
});

describe('POST /chain/query', () => {
  /** The base64 query body the route actually put on the node URL. */
  function sentQuery() {
    const params = axios.get.mock.calls[0][1].params;
    return JSON.parse(Buffer.from(params.query, 'base64').toString('utf8'));
  }

  test('a contract query is sent as base64 and defaults to the contract\'s own entry point', async () => {
    axios.get.mockResolvedValue({ data: { response: b64('{"balance":5}') } });

    const res = await request(app)
      .post('/api/contracts/chain/query')
      .send({ address: CONTRACT_ADDRESS, query: { get: { balance_of: 'mall1abc' } } });

    expect(res.status).toBe(200);
    expect(axios.get).toHaveBeenCalledWith(
      expect.stringContaining(`/marketplace/wasm/v1/contract/${CONTRACT_ADDRESS}`),
      expect.anything()
    );
    expect(sentQuery()).toEqual({ query: 'wasm_query', get: { balance_of: 'mall1abc' } });
    expect(res.body.data).toEqual({ address: CONTRACT_ADDRESS, data: { balance: 5 }, raw: null });
  });

  test('a query the caller names itself keeps that name, which is how the keeper queries stay reachable', async () => {
    axios.get.mockResolvedValue({ data: { response: b64('{"balance":"1000"}') } });

    const res = await request(app)
      .post('/api/contracts/chain/query')
      .send({ address: CONTRACT_ADDRESS, query: { query: 'balance', address: 'mall1abc' } });

    expect(res.status).toBe(200);
    expect(sentQuery()).toEqual({ query: 'balance', address: 'mall1abc' });
  });

  test('an answer that is not JSON is still an answer, handed back as text', async () => {
    axios.get.mockResolvedValue({ data: { response: b64('no such query: nope') } });

    const res = await request(app).post('/api/contracts/chain/query').send({ address: CONTRACT_ADDRESS, query: { get: {} } });

    expect(res.body.data).toEqual({ address: CONTRACT_ADDRESS, data: null, raw: 'no such query: nope' });
  });

  test('a node that answers with no response field is an empty answer, not a failure', async () => {
    axios.get.mockResolvedValue({ data: {} });

    const res = await request(app).post('/api/contracts/chain/query').send({ address: CONTRACT_ADDRESS, query: { get: {} } });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ address: CONTRACT_ADDRESS, data: null, raw: null });
  });

  test('a contract the chain does not have is a 404 carrying the chain sentence', async () => {
    axios.get.mockRejectedValue({ response: { status: 404, data: { message: 'contract not found' } } });

    const res = await request(app).post('/api/contracts/chain/query').send({ address: CONTRACT_ADDRESS, query: { get: {} } });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('contract_query_failed');
    expect(res.body.message).toBe('contract not found');
  });

  test('an address that is not an address never reaches the node', async () => {
    const res = await request(app).post('/api/contracts/chain/query').send({ address: '0x471b17cf5b4d1e0d' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/valid contract address/);
    expect(axios.get).not.toHaveBeenCalled();
  });

  test('a query body that is not an object is refused before the node is asked', async () => {
    const res = await request(app).post('/api/contracts/chain/query').send({ address: CONTRACT_ADDRESS, query: [1, 2] });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('query must be a JSON object');
    expect(axios.get).not.toHaveBeenCalled();
  });
});

describe('GET /chain/code-id/:txHash', () => {
  test('the code id is read out of the store transaction\'s ABCI data', async () => {
    // Lower case in, because that is what a client that pasted a hash brings, and
    // the node only knows the upper case form.
    axios.get.mockResolvedValue(lcdTx({ hash: STORE_HASH, height: '4240', data: storeData(41) }));

    const res = await request(app).get(`/api/contracts/chain/code-id/${STORE_HASH.toLowerCase()}`);

    expect(res.status).toBe(200);
    expect(axios.get).toHaveBeenCalledWith(expect.stringContaining(`/cosmos/tx/v1beta1/txs/${STORE_HASH}`), expect.anything());
    expect(res.body.data).toEqual({ codeId: '41', height: '4240' });
  });

  test('a multi-byte varint code id is decoded, not truncated to its first byte', async () => {
    axios.get.mockResolvedValue(lcdTx({ hash: STORE_HASH, data: storeData(300) }));

    const res = await request(app).get(`/api/contracts/chain/code-id/${STORE_HASH}`);

    expect(res.body.data.codeId).toBe('300');
  });

  test('a store readable only through the RPC still yields its id', async () => {
    // This chain's LCD panics on some custom message types, so the RPC answer is
    // the one that carries the data for those.
    nodeLookups({ rest: LCD_PANIC, rpc: rpcTx({ height: '332512', data: storeData(9) }) });

    const res = await request(app).get(`/api/contracts/chain/code-id/${STORE_HASH}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ codeId: '9', height: '332512' });
  });

  test('the id is read out of the TxMsgData Any wrapper the chain emits', async () => {
    axios.get.mockResolvedValue(lcdTx({ hash: STORE_HASH, data: wrappedStoreData(41) }));

    const res = await request(app).get(`/api/contracts/chain/code-id/${STORE_HASH}`);

    expect(res.status).toBe(200);
    expect(res.body.data.codeId).toBe('41');
    // Captured from a real store on the local test chain (code_id = 1).
    axios.get.mockResolvedValue(
      lcdTx({
        hash: STORE_HASH,
        data: 'EjUKLy9tYXJrZXRwbGFjZS53YXNtLnR5cGVzLnYxLk1zZ1N0b3JlQ29kZVJlc3BvbnNlEgIIAQ==',
      })
    );

    const captured = await request(app).get(`/api/contracts/chain/code-id/${STORE_HASH}`);

    expect(captured.body.data.codeId).toBe('1');
  });

  test('a wrapped response for a different message has no id to report', async () => {
    axios.get.mockResolvedValue(
      lcdTx({
        hash: STORE_HASH,
        data: wrappedStoreData(41, '/marketplace.wasm.types.v1.MsgExecuteContractResponse'),
      })
    );

    const res = await request(app).get(`/api/contracts/chain/code-id/${STORE_HASH}`);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('code_id_unreadable');
  });

  test('a response that is not a MsgStoreCodeResponse has no id to report', async () => {
    // Field 2 (a length-delimited string), not field 1 varint.
    axios.get.mockResolvedValue(lcdTx({ hash: STORE_HASH, data: Buffer.from([0x12, 0x01, 0x2a]).toString('base64') }));

    const res = await request(app).get(`/api/contracts/chain/code-id/${STORE_HASH}`);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('code_id_unreadable');
  });

  test('a code id of zero is not reported as a code id', async () => {
    // proto3 would leave the field off entirely; a node that sends `08 00` is
    // saying nothing, and 0 is not a usable id for MsgInstantiateContract.
    axios.get.mockResolvedValue(lcdTx({ hash: STORE_HASH, data: Buffer.from([0x08, 0x00]).toString('base64') }));

    const res = await request(app).get(`/api/contracts/chain/code-id/${STORE_HASH}`);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe('code_id_unreadable');
  });

  test('a transaction the node does not have earns no id', async () => {
    nodeLookups({ rest: LCD_MISSING, rpc: { data: { error: { code: -32603, data: `tx (${STORE_HASH}) not found` } } } });

    const res = await request(app).get(`/api/contracts/chain/code-id/${STORE_HASH}`);

    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/does not have that transaction/);
  });

  test('a transaction that failed on-chain is named as such', async () => {
    axios.get.mockResolvedValue(lcdTx({ hash: STORE_HASH, code: 4 }));

    const res = await request(app).get(`/api/contracts/chain/code-id/${STORE_HASH}`);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/failed on-chain \(code 4\)/);
  });

  test('an unreachable node is a 503 rather than an unreadable response', async () => {
    nodeLookups({ rest: LCD_UNREACHABLE, rpc: RPC_UNREACHABLE });

    const res = await request(app).get(`/api/contracts/chain/code-id/${STORE_HASH}`);

    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/could not be reached/);
  });

  test('a hash that is not a hash is refused before the node is asked', async () => {
    const res = await request(app).get('/api/contracts/chain/code-id/0xNOTAHASH');

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/transaction hash/);
    expect(axios.get).not.toHaveBeenCalled();
  });
});

describe('GET /offers', () => {
  test('reads by counterpartyUserId and names the owner by their linked address', async () => {
    const rows = [doc({ userId: 'owner2', counterpartyUserId: 'user1', offerStatus: 'offered' }).toObject()];
    Contract.find.mockReturnValue({
      sort: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue(rows),
    });
    User.find.mockReturnValue(chainable([{ _id: 'owner2', walletAddress: `enc:${OWNER_ADDRESS}` }]));

    const res = await request(app).get('/api/contracts/offers');

    expect(res.status).toBe(200);
    expect(Contract.find).toHaveBeenCalledWith({ counterpartyUserId: 'user1' });
    expect(res.body.data[0].ownerAddress).toBe(OWNER_ADDRESS);
  });

  test('an owner whose wallet cannot be resolved is an empty address, not a guess', async () => {
    Contract.find.mockReturnValue({
      sort: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([doc({ userId: 'ghost', counterpartyUserId: 'user1' }).toObject()]),
    });
    User.find.mockReturnValue(chainable([]));

    const res = await request(app).get('/api/contracts/offers');

    expect(res.body.data[0].ownerAddress).toBe('');
  });
});

describe('POST /:id/share', () => {
  test('refuses anything that is not an address shape before touching the store', async () => {
    const res = await request(app).post('/api/contracts/c1/share').send({ address: 'not an address at all' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('that is not a valid Mallchain wallet address');
    expect(Contract.findById).not.toHaveBeenCalled();
  });

  test('refuses a missing address', async () => {
    const res = await request(app).post('/api/contracts/c1/share').send({});

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('counterparty_address_required');
  });

  test('refuses an address no account has linked, because acceptance is recorded against an account', async () => {
    Contract.findById.mockResolvedValue(doc());
    User.findOne.mockReturnValue(chainable(null));

    const res = await request(app).post('/api/contracts/c1/share').send({ address: PEER_ADDRESS });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('no Mallchain account has that wallet address linked');
    expect(User.findOne).toHaveBeenCalledWith({ walletAddress_blind: `blind:${PEER_ADDRESS}` });
  });

  test('refuses to share with the caller themself', async () => {
    Contract.findById.mockResolvedValue(doc());
    User.findOne.mockReturnValue(chainable({ _id: 'user1' }));

    const res = await request(app).post('/api/contracts/c1/share').send({ address: PEER_ADDRESS });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('cannot share a contract with your own account');
  });

  test('refuses a counterparty trying to widen their own offer', async () => {
    Contract.findById.mockResolvedValue(doc({ userId: 'owner2', counterpartyUserId: 'user1', offerStatus: 'offered' }));

    const res = await request(app).post('/api/contracts/c1/share').send({ address: PEER_ADDRESS });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Only the account that deployed this contract can share it');
  });

  test('refuses to overwrite an offer the counterparty already accepted', async () => {
    Contract.findById.mockResolvedValue(doc({ offerStatus: 'accepted', counterpartyUserId: 'peer1', counterpartyAddress: PEER_ADDRESS }));
    User.findOne.mockReturnValue(chainable({ _id: 'peer2' }));

    const res = await request(app).post('/api/contracts/c1/share').send({ address: PEER_ADDRESS });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already accepted/);
  });

  test('records the offer against the counterparty and notifies only them', async () => {
    const c = doc();
    Contract.findById.mockResolvedValue(c);
    User.findOne.mockReturnValue(chainable({ _id: 'peer1' }));

    const res = await request(app).post('/api/contracts/c1/share').send({ address: PEER_ADDRESS, note: 'takes over the old one' });

    expect(res.status).toBe(200);
    expect(c.counterpartyUserId).toBe('peer1');
    expect(c.counterpartyAddress).toBe(PEER_ADDRESS);
    expect(c.offerStatus).toBe('offered');
    expect(c.offerNote).toBe('takes over the old one');
    expect(c.offeredAt).toBeInstanceOf(Date);
    expect(c.saves).toBe(1);
    expect(res.body.data.party).toBe('owner');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toBe('peer1');
    expect(notify.mock.calls[0][1].title).toBe('Contract offer: Escrow');
  });

  test('offering signs nothing and relays nothing — no chain call is made', async () => {
    Contract.findById.mockResolvedValue(doc());
    User.findOne.mockReturnValue(chainable({ _id: 'peer1' }));

    await request(app).post('/api/contracts/c1/share').send({ address: PEER_ADDRESS });

    expect(axios.post).not.toHaveBeenCalled();
  });

  test('a note longer than the field is truncated, not rejected', async () => {
    const c = doc();
    Contract.findById.mockResolvedValue(c);
    User.findOne.mockReturnValue(chainable({ _id: 'peer1' }));

    await request(app).post('/api/contracts/c1/share').send({ address: PEER_ADDRESS, note: 'x'.repeat(600) });

    expect(c.offerNote).toHaveLength(500);
  });
});

describe('POST /:id/accept and /:id/decline', () => {
  test('only the named counterparty can accept', async () => {
    Contract.findById.mockResolvedValue(doc({ offerStatus: 'offered', counterpartyUserId: 'peer1' }));

    const res = await request(app).post('/api/contracts/c1/accept');

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Only the account this contract was shared with can accept it');
  });

  test('the owner cannot accept their own offer', async () => {
    Contract.findById.mockResolvedValue(doc({ offerStatus: 'offered', counterpartyUserId: 'peer1' }));
    who.userId = 'user1';

    const res = await request(app).post('/api/contracts/c1/accept');

    expect(res.status).toBe(403);
  });

  test('accepting a withdrawn offer is refused', async () => {
    Contract.findById.mockResolvedValue(doc({ userId: 'owner2', counterpartyUserId: 'user1', offerStatus: 'revoked' }));

    const res = await request(app).post('/api/contracts/c1/accept');

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('this offer is revoked, so there is nothing to accept');
  });

  test('accepting records the answer and tells the owner, signing nothing', async () => {
    const c = doc({ userId: 'owner2', counterpartyUserId: 'user1', offerStatus: 'offered' });
    Contract.findById.mockResolvedValue(c);

    const res = await request(app).post('/api/contracts/c1/accept');

    expect(res.status).toBe(200);
    expect(c.offerStatus).toBe('accepted');
    expect(c.respondedAt).toBeInstanceOf(Date);
    expect(res.body.data.party).toBe('counterparty');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toBe('owner2');
    expect(notify.mock.calls[0][1].title).toBe('Contract accepted: Escrow');
    expect(axios.post).not.toHaveBeenCalled();
  });

  test('declining is a separate answer and invites the owner to offer elsewhere', async () => {
    const c = doc({ userId: 'owner2', counterpartyUserId: 'user1', offerStatus: 'offered' });
    Contract.findById.mockResolvedValue(c);

    const res = await request(app).post('/api/contracts/c1/decline');

    expect(res.status).toBe(200);
    expect(c.offerStatus).toBe('declined');
    expect(notify.mock.calls[0][1].body).toMatch(/You can share it with someone else/);
  });

  test('the counterparty cannot decline an offer they already accepted', async () => {
    Contract.findById.mockResolvedValue(doc({ userId: 'owner2', counterpartyUserId: 'user1', offerStatus: 'accepted' }));

    const res = await request(app).post('/api/contracts/c1/decline');

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('this offer is accepted, so there is nothing to decline');
  });
});

describe('POST /:id/revoke', () => {
  test('the owner withdraws an open offer', async () => {
    const c = doc({ offerStatus: 'offered', counterpartyUserId: 'peer1' });
    Contract.findById.mockResolvedValue(c);

    const res = await request(app).post('/api/contracts/c1/revoke');

    expect(res.status).toBe(200);
    expect(c.offerStatus).toBe('revoked');
    expect(notify).not.toHaveBeenCalled();
  });

  test('the counterparty cannot withdraw someone elses offer', async () => {
    Contract.findById.mockResolvedValue(doc({ userId: 'owner2', counterpartyUserId: 'user1', offerStatus: 'offered' }));

    const res = await request(app).post('/api/contracts/c1/revoke');

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Only the account that deployed this contract can revoke the offer');
  });

  test('there is nothing to withdraw once it was answered', async () => {
    Contract.findById.mockResolvedValue(doc({ offerStatus: 'accepted' }));

    const res = await request(app).post('/api/contracts/c1/revoke');

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('there is no open offer on this contract');
  });
});

describe('POST /:id/interact across the two parties', () => {
  test('an unanswered offer is not permission to spend gas', async () => {
    Contract.findById.mockResolvedValue(doc({ userId: 'owner2', counterpartyUserId: 'user1', offerStatus: 'offered' }));

    const res = await request(app).post('/api/contracts/c1/interact').send({ method: 'balance' });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Access denied');
  });

  test('a declined offer never becomes permission later', async () => {
    Contract.findById.mockResolvedValue(doc({ userId: 'owner2', counterpartyUserId: 'user1', offerStatus: 'declined' }));

    const res = await request(app).post('/api/contracts/c1/interact').send({ method: 'balance' });

    expect(res.status).toBe(403);
  });

  test('after accepting, the counterparty records executions against the contract', async () => {
    const c = doc({ userId: 'owner2', counterpartyUserId: 'user1', offerStatus: 'accepted', txs: 4 });
    Contract.findById.mockResolvedValue(c);
    axios.get.mockResolvedValue(lcdTx());

    const res = await request(app).post('/api/contracts/c1/interact').send({ method: 'balance', txHash: REAL_HASH });

    expect(res.status).toBe(200);
    expect(c.txs).toBe(5);
    expect(res.body.data.txHash).toBe(REAL_HASH);
    expect(res.body.data.result.executed).toBe(true);
    expect(res.body.data.result.verified).toBe(true);
  });

  test('the execution count only moves for a transaction the chain confirms', async () => {
    const c = doc({ txs: 2 });
    Contract.findById.mockResolvedValue(c);
    axios.get.mockResolvedValue(lcdTx({ height: '9000' }));

    const res = await request(app).post('/api/contracts/c1/interact').send({ method: 'incr', txHash: REAL_HASH });

    expect(res.status).toBe(200);
    expect(axios.get).toHaveBeenCalledWith(
      expect.stringContaining(`/cosmos/tx/v1beta1/txs/${REAL_HASH}`),
      expect.anything()
    );
    expect(c.txs).toBe(3);
    expect(c.saves).toBe(1);
    expect(res.body.data.result.height).toBe('9000');
  });

  test('an interact with no transaction does not invent one', async () => {
    const c = doc({ txs: 7 });
    Contract.findById.mockResolvedValue(c);

    const res = await request(app).post('/api/contracts/c1/interact').send({ method: 'balance' });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      txHash: null,
      status: 'not_broadcast',
      result: { executed: false, verified: false },
    });
    // Nothing happened on-chain, so nothing is counted and nothing is saved:
    // `txs` is what the app shows as this contract's on-chain activity.
    expect(c.txs).toBe(7);
    expect(c.saves).toBe(0);
    expect(JSON.stringify(res.body.data)).not.toMatch(/0x[0-9a-f]{16,}/);
  });

  test('a hash that is not a transaction hash is refused', async () => {
    Contract.findById.mockResolvedValue(doc());

    const res = await request(app).post('/api/contracts/c1/interact').send({ method: 'balance', txHash: '0xREAL' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/transaction hash/);
  });

  test('a hash the chain does not have is refused, and the counter stays put', async () => {
    const c = doc({ txs: 1 });
    Contract.findById.mockResolvedValue(c);
    nodeLookups({ rest: LCD_MISSING, rpc: RPC_MISSING });

    const res = await request(app).post('/api/contracts/c1/interact').send({ method: 'balance', txHash: REAL_HASH });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/the node does not have that transaction/);
    expect(c.txs).toBe(1);
    expect(c.saves).toBe(0);
  });

  test('an execution the LCD cannot decode still counts when the RPC confirms it', async () => {
    const c = doc({ txs: 1 });
    Contract.findById.mockResolvedValue(c);
    nodeLookups({ rest: LCD_PANIC, rpc: rpcTx({ height: '332512' }) });

    const res = await request(app).post('/api/contracts/c1/interact').send({ method: 'balance', txHash: REAL_HASH });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'recorded', result: { executed: true, verified: true, height: '332512' } });
    expect(c.txs).toBe(2);
    expect(c.saves).toBe(1);
  });

  test('a transaction that failed on-chain is reported as failed, not as an execution', async () => {
    const c = doc({ txs: 1 });
    Contract.findById.mockResolvedValue(c);
    axios.get.mockResolvedValue(lcdTx({ code: 11 }));

    const res = await request(app).post('/api/contracts/c1/interact').send({ method: 'balance', txHash: REAL_HASH });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/failed on-chain \(code 11\)/);
    expect(c.txs).toBe(1);
  });

  test('an unreachable node is a 503, not a silent success', async () => {
    const c = doc({ txs: 1 });
    Contract.findById.mockResolvedValue(c);
    nodeLookups({ rest: LCD_UNREACHABLE, rpc: RPC_UNREACHABLE });

    const res = await request(app).post('/api/contracts/c1/interact').send({ method: 'balance', txHash: REAL_HASH });

    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/could not be reached/);
    expect(c.txs).toBe(1);
    expect(c.saves).toBe(0);
  });

  test('a third account still cannot reach a shared contract', async () => {
    who.userId = 'stranger';
    Contract.findById.mockResolvedValue(doc({ userId: 'owner2', counterpartyUserId: 'user1', offerStatus: 'accepted' }));

    const res = await request(app).post('/api/contracts/c1/interact').send({ method: 'balance' });

    expect(res.status).toBe(403);
  });

  test('the owner keeps executing their own contract', async () => {
    Contract.findById.mockResolvedValue(doc());

    const res = await request(app).post('/api/contracts/c1/interact').send({ method: 'balance' });

    expect(res.status).toBe(200);
  });
});
