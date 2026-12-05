const { DirectSecp256k1HdWallet } = require('@cosmjs/proto-signing');
const { SigningStargateClient } = require('@cosmjs/stargate');
const { TxRaw } = require('cosmjs-types/cosmos/tx/v1beta1/tx');

// Factory mocks (not auto-mock) so Jest never has to load the real
// @cosmjs/proto-signing module tree — @cosmjs/crypto@0.39's argon2 support
// pulls in an ESM-only transitive dependency that Jest's default CJS
// resolution can't parse, which auto-mocking would otherwise trigger.
jest.mock('@cosmjs/proto-signing', () => ({
  DirectSecp256k1HdWallet: { fromMnemonic: jest.fn() },
}));
jest.mock('@cosmjs/stargate', () => ({
  SigningStargateClient: { connectWithSigner: jest.fn() },
  GasPrice: { fromString: (s) => ({ denom: 'stake', amount: 0.01, raw: s }) },
  calculateFee: (gas, _price) => ({ amount: [{ denom: 'stake', amount: String(Math.ceil(gas * 0.01)) }], gas: String(gas) }),
}));

// The registry is @cosmjs-built and irrelevant to what this unit decides
// (message type, units, fee, broadcast route), same as mallcoinTxBuilder.test.js.
jest.mock('../services/mlcoinProto', () => ({
  MSG_BURN_MALLCOIN: '/marketplace.mlcoin.v1.MsgBurnMallcoin',
  createMlcoinRegistry: jest.fn(() => ({})),
}));
// Encoding a signed tx needs real protobuf long fields; this unit is about
// which route the bytes go to, not about TxRaw's wire format.
jest.mock('cosmjs-types/cosmos/tx/v1beta1/tx', () => ({
  TxRaw: { encode: () => ({ finish: () => new Uint8Array([1, 2, 3]) }) },
}));

const { burnCoinsOnChain, getAddressFromMnemonic } = require('../services/burnTxBuilder');

const REST = 'http://127.0.0.1:1317';
const RPC = 'http://127.0.0.1:26657';

/**
 * Stand in for the node: REST broadcast accepts the tx (CheckTx), the RPC
 * /tx?hash= poll reports it executed in a block (DeliverTx) with events.
 */
function mockNode({
  broadcastCode = 0,
  deliverCode = 0,
  events = [],
  height = '300',
  gasUsed = '90000',
  gasWanted = '156000',
  pollOnce = false,
} = {}) {
  const calls = [];
  global.fetch = jest.fn(async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('/cosmos/tx/v1beta1/txs')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tx_response: {
            code: broadcastCode,
            raw_log: broadcastCode ? 'checktx rejected' : '',
            txhash: 'BURNHASH',
            // What this node really returns for BROADCAST_MODE_SYNC: the
            // CheckTx envelope carries gas_wanted as "0", not the wanted gas.
            gas_wanted: '0',
          },
        }),
      };
    }
    if (String(url).includes('/tx?hash=')) {
      if (pollOnce && calls.filter((c) => String(c.url).includes('/tx?hash=')).length === 1) {
        return { ok: true, status: 200, json: async () => ({ error: { message: 'tx not found' } }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          result: {
            height,
            tx_result: {
              code: deliverCode,
              log: deliverCode ? 'out of gas' : '',
              gas_used: gasUsed,
              gas_wanted: gasWanted,
              events,
            },
          },
        }),
      };
    }
    throw new Error(`Unexpected fetch to ${url}`);
  });
  return calls;
}

function mockClient({ simulate = jest.fn().mockResolvedValue(120000), sign = jest.fn().mockResolvedValue({ body: 'signed' }) } = {}) {
  SigningStargateClient.connectWithSigner.mockResolvedValue({ simulate, sign });
  return { simulate, sign };
}

const burnEvent = [
  { type: 'message', attributes: [{ key: 'action', value: 'burn_mallcoin' }] },
  { type: 'mlcoin_burn', attributes: [{ key: 'burned_total', value: '901000000' }] },
];

describe('burnCoinsOnChain', () => {
  const fakeWallet = { getAccounts: jest.fn().mockResolvedValue([{ address: 'mall1burner' }]) };

  beforeEach(() => {
    jest.clearAllMocks();
    DirectSecp256k1HdWallet.fromMnemonic = jest.fn().mockResolvedValue(fakeWallet);
    mockNode();
    mockClient();
  });

  test('requires a mnemonic', async () => {
    await expect(burnCoinsOnChain({ burnAmountMlcns: 10 })).rejects.toThrow(
      'Mnemonic required for burn transaction'
    );
  });

  test('rejects a non-positive burn amount', async () => {
    await expect(burnCoinsOnChain({ mnemonic: 'm', burnAmountMlcns: 0 })).rejects.toThrow(
      'Burn amount must be positive'
    );
    await expect(burnCoinsOnChain({ mnemonic: 'm', burnAmountMlcns: -5 })).rejects.toThrow(
      'Burn amount must be positive'
    );
    await expect(burnCoinsOnChain({ mnemonic: 'm' })).rejects.toThrow(
      'Burn amount must be positive'
    );
  });

  // The burn share of a cash-out has to be destroyed on-chain, so the message
  // must be the one x/mlcoin actually defines: MsgBurnMallcoin, whose field is
  // the SIGNER's own wallet (`creator`), with no denom — MLCNS lives in the
  // module ledger, not in x/bank coins. The previous implementation signed
  // /marketplace.mlcoin.v1.MsgBurn, a type the chain has never had, so every
  // burn was rejected at decode time and the step failed silently.
  test('signs the chain-defined MsgBurnMallcoin against the signer wallet', async () => {
    const sign = jest.fn().mockResolvedValue({ body: 'signed' });
    SigningStargateClient.connectWithSigner.mockResolvedValue({ simulate: jest.fn().mockResolvedValue(120000), sign });

    await burnCoinsOnChain({ mnemonic: 'm', burnAmountMlcns: 500 });

    const [signer, msgs] = sign.mock.calls[0];
    expect(signer).toBe('mall1burner');
    expect(msgs[0]).toMatchObject({
      typeUrl: '/marketplace.mlcoin.v1.MsgBurnMallcoin',
      value: { creator: 'mall1burner' },
    });
  });

  // WalletBalance is denominated in base units (10^6 per MLCNS). A burn that
  // passed a display figure would destroy one-millionth of what the treasury
  // ledger then reports, so the conversion is asserted, not assumed.
  test('converts display MLCNS to chain base units', async () => {
    const sign = jest.fn().mockResolvedValue({ body: 'signed' });
    SigningStargateClient.connectWithSigner.mockResolvedValue({ simulate: jest.fn().mockResolvedValue(100000), sign });

    const result = await burnCoinsOnChain({ mnemonic: 'm', burnAmountMlcns: 500 });

    expect(sign.mock.calls[0][1][0].value.amount).toBe(500 * 10 ** 6);
    expect(result.amountBaseUnits).toBe(500 * 10 ** 6);
    expect(result.amountMlcns).toBe(500);
  });

  // Sub-micro burns are a silent no-op on the ledger, so refuse them loudly.
  test('rejects an amount that rounds to zero base units', async () => {
    await expect(burnCoinsOnChain({ mnemonic: 'm', burnAmountMlcns: 0.0000001 })).rejects.toThrow(
      /rounds to zero base units/
    );
  });

  // The fee used to be built from Number(config.chain.gasPrice) —
  // Number('0.01stake') is NaN — in the burn coin's own denom, so even a valid
  // message would have carried an unpayable fee.
  test('pays gas in the chain gas denom, not the burned denom', async () => {
    const sign = jest.fn().mockResolvedValue({ body: 'signed' });
    SigningStargateClient.connectWithSigner.mockResolvedValue({ simulate: jest.fn().mockResolvedValue(120000), sign });

    await burnCoinsOnChain({ mnemonic: 'm', burnAmountMlcns: 10 });

    const fee = sign.mock.calls[0][2];
    expect(fee.gas).toBe('156000'); // 120000 simulated + 30% margin
    expect(fee.amount[0].denom).toBe('stake');
    expect(fee.amount[0].amount).not.toBe('NaN');
  });

  test('falls back to a fixed gas limit when simulation is unavailable', async () => {
    const sign = jest.fn().mockResolvedValue({ body: 'signed' });
    SigningStargateClient.connectWithSigner.mockResolvedValue({
      simulate: jest.fn().mockRejectedValue(new Error('simulate route missing')),
      sign,
    });

    await burnCoinsOnChain({ mnemonic: 'm', burnAmountMlcns: 10 });
    expect(sign.mock.calls[0][2].gas).toBe('200000');
  });

  // This is why the burn does not use cosmjs' signAndBroadcast: that helper
  // confirms a tx through the SDK's GetTx route, which panics on this chain
  // for the custom x/mlcoin messages, so an executed burn would have been
  // reported as a failure and the ledger would have claimed coins were still
  // held. Broadcast goes to REST, confirmation goes to CometBFT's /tx?hash=.
  test('broadcasts over REST and confirms via the CometBFT RPC, not GetTx', async () => {
    const calls = mockNode({ events: burnEvent });
    await burnCoinsOnChain({ mnemonic: 'm', burnAmountMlcns: 500 });

    const broadcast = calls.find((c) => c.url.includes('/cosmos/tx/v1beta1/txs'));
    expect(broadcast).toBeDefined();
    expect(broadcast.options.method).toBe('POST');
    expect(JSON.parse(broadcast.options.body).mode).toBe('BROADCAST_MODE_SYNC');
    expect(JSON.parse(broadcast.options.body).tx_bytes).toBe(Buffer.from([1, 2, 3]).toString('base64'));

    const confirm = calls.find((c) => c.url.startsWith(RPC) && c.url.includes('/tx?hash=0xBURNHASH'));
    expect(confirm).toBeDefined();
    expect(calls.some((c) => c.url.includes('/cosmos/tx/v1beta1/txs/BURNHASH'))).toBe(false);
  });

  test('surfaces the chain-confirmed cumulative burned_total from the tx events', async () => {
    mockNode({ events: burnEvent });
    const result = await burnCoinsOnChain({ mnemonic: 'm', burnAmountMlcns: 500 });

    expect(result.burnedTotal).toBe(901000000);
    expect(result.txHash).toBe('BURNHASH');
    expect(result.height).toBe(300);
    expect(result.gasUsed).toBe(90000);
    // Taken from the executed result, not the CheckTx envelope, which on this
    // node reports gas_wanted "0".
    expect(result.gasWanted).toBe(156000);
  });

  test('reports no burned_total rather than a fabricated one when the event is absent', async () => {
    mockNode({ events: [] });
    const result = await burnCoinsOnChain({ mnemonic: 'm', burnAmountMlcns: 500 });
    expect(result.burnedTotal).toBeNull();
  });

  // A burn that CheckTx rejects never reaches the ledger as destroyed.
  test('throws when the node rejects the burn at broadcast', async () => {
    mockNode({ broadcastCode: 7 });
    await expect(burnCoinsOnChain({ mnemonic: 'm', burnAmountMlcns: 500 })).rejects.toThrow(
      /Burn rejected before inclusion: code 7/
    );
  });

  // The balance and emission-state checks run at DeliverTx, so a tx that
  // entered the mempool can still fail; that must not read as a burn.
  test('throws when the burn executes with a failure code', async () => {
    mockNode({ deliverCode: 11 });
    await expect(burnCoinsOnChain({ mnemonic: 'm', burnAmountMlcns: 500 })).rejects.toThrow(
      /Burn failed: code 11/
    );
  });

  test('keeps polling until the tx is in a block', async () => {
    const calls = mockNode({ events: burnEvent, pollOnce: true });
    const result = await burnCoinsOnChain({ mnemonic: 'm', burnAmountMlcns: 500 });
    expect(result.txHash).toBe('BURNHASH');
    expect(calls.filter((c) => c.url.includes('/tx?hash=')).length).toBeGreaterThan(1);
  });
});

describe('getAddressFromMnemonic', () => {
  test('derives the signer address from a mnemonic', async () => {
    DirectSecp256k1HdWallet.fromMnemonic = jest
      .fn()
      .mockResolvedValue({ getAccounts: jest.fn().mockResolvedValue([{ address: 'mall1xyz' }]) });

    await expect(getAddressFromMnemonic('mnemonic words')).resolves.toBe('mall1xyz');
  });

  test('rethrows when address derivation fails', async () => {
    DirectSecp256k1HdWallet.fromMnemonic = jest.fn().mockRejectedValue(new Error('bad mnemonic'));

    await expect(getAddressFromMnemonic('bad')).rejects.toThrow('bad mnemonic');
  });
});
