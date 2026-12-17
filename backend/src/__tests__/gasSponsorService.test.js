const mongoose = require('mongoose');
const { BasicAllowance } = require('cosmjs-types/cosmos/feegrant/v1beta1/feegrant');

jest.mock('axios');
jest.mock('@cosmjs/proto-signing', () => ({
  DirectSecp256k1HdWallet: { fromMnemonic: jest.fn() },
}));
jest.mock('@cosmjs/stargate', () => ({
  GasPrice: { fromString: jest.fn(() => ({})) },
  calculateFee: jest.fn((gas) => ({ amount: [{ denom: 'stake', amount: '1000' }], gas: String(gas) })),
}));
jest.mock('../models/user', () => ({
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../services/mallpointsService', () => ({
  syncMallPointAccount: jest.fn(),
}));
jest.mock('../services/mallcoinTxBuilder', () => ({
  walletFromPrivateKey: jest.fn(),
  connectClientWithSigner: jest.fn(),
  broadcastSignedTx: jest.fn(),
}));
jest.mock('../services/mallcoinService', () => ({
  isValidAddress: (a) => /^mall1[a-z0-9]{38,58}$/.test(String(a)),
}));
jest.mock('../utils/keyManager', () => ({
  getGasSponsorMnemonic: jest.fn().mockResolvedValue(null),
}));

const axios = require('axios');
const User = require('../models/user');
const { syncMallPointAccount } = require('../services/mallpointsService');
const {
  walletFromPrivateKey,
  connectClientWithSigner,
  broadcastSignedTx,
} = require('../services/mallcoinTxBuilder');
const keyManager = require('../utils/keyManager');
const service = require('../services/gasSponsorService');

const SPONSOR = 'mall13ajr9c9g5n5yv7r6m4ne8kz5x7z8m8d9w0q2v5';
const WALLET = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
const USER_ID = 'user-123';

const ENV_KEYS = [
  'NODE_ENV',
  'GAS_SPONSOR_PRIVATE_KEY_HEX',
  'GAS_SPONSOR_MNEMONIC',
  'GAS_SPONSOR_MLPTS_COST',
  'GAS_SPONSOR_SPEND_LIMIT_STAKE',
  'GAS_SPONSOR_ALLOWANCE_TTL_SECONDS',
  'VAULT_ADDR',
  'VAULT_TOKEN',
  'VAULT_ROLE_ID',
  'VAULT_SECRET_ID',
];
let savedEnv;
let signMock;
let simulateMock;

function activeAllowanceResponse(overrides = {}) {
  return {
    data: {
      allowances: [
        {
          granter: SPONSOR,
          grantee: WALLET,
          allowance: {
            '@type': '/cosmos.feegrant.v1beta1.BasicAllowance',
            spend_limit: [{ denom: 'stake', amount: '50000' }],
            expiration: new Date(Date.now() + 3600_000).toISOString(),
          },
          ...overrides,
        },
      ],
    },
  };
}

beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.NODE_ENV = 'test';
  delete process.env.VAULT_ADDR;
  delete process.env.VAULT_TOKEN;
  delete process.env.VAULT_ROLE_ID;
  delete process.env.VAULT_SECRET_ID;
  delete process.env.GAS_SPONSOR_MNEMONIC;
  delete process.env.GAS_SPONSOR_MLPTS_COST;
  delete process.env.GAS_SPONSOR_SPEND_LIMIT_STAKE;
  delete process.env.GAS_SPONSOR_ALLOWANCE_TTL_SECONDS;
  process.env.GAS_SPONSOR_PRIVATE_KEY_HEX = `0x${'11'.repeat(32)}`;

  jest.clearAllMocks();
  service._inFlightGrants.clear();

  walletFromPrivateKey.mockResolvedValue({
    getAccounts: async () => [{ address: SPONSOR }],
  });
  signMock = jest.fn().mockResolvedValue({
    bodyBytes: new Uint8Array(),
    authInfoBytes: new Uint8Array(),
    signatures: [new Uint8Array()],
  });
  simulateMock = jest.fn().mockResolvedValue(120000);
  connectClientWithSigner.mockResolvedValue({ simulate: simulateMock, sign: signMock });
  broadcastSignedTx.mockResolvedValue({ txHash: 'GRANTTX123', height: 77 });

  axios.get.mockResolvedValue({ data: { allowances: [] } });
  User.findOneAndUpdate.mockResolvedValue({ _id: USER_ID });
  User.updateOne.mockResolvedValue({ modifiedCount: 1 });
  syncMallPointAccount.mockResolvedValue(true);
  keyManager.getGasSponsorMnemonic.mockResolvedValue(null);

  jest.spyOn(mongoose, 'startSession').mockImplementation(async () => ({
    withTransaction: jest.fn(async (fn) => fn()),
    endSession: jest.fn().mockResolvedValue(undefined),
  }));
});

afterEach(() => {
  jest.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe('getSponsorStatus', () => {
  test('reports not configured when no sponsor key exists and never queries the chain', async () => {
    delete process.env.GAS_SPONSOR_PRIVATE_KEY_HEX;

    const status = await service.getSponsorStatus(WALLET);

    expect(status.configured).toBe(false);
    expect(status.sponsorAddress).toBeNull();
    expect(status.reason).toMatch(/no gas sponsor wallet configured/i);
    expect(status.keyCustody).toBe('none');
    expect(axios.get).not.toHaveBeenCalled();
  });

  test('reports configured sponsor, MLPTS cost and active allowance', async () => {
    axios.get.mockResolvedValue(activeAllowanceResponse());
    process.env.GAS_SPONSOR_MLPTS_COST = '2.5';

    const status = await service.getSponsorStatus(WALLET);

    expect(status.configured).toBe(true);
    expect(status.sponsorAddress).toBe(SPONSOR);
    expect(status.costMlpts).toBe(2.5);
    expect(status.spendLimit).toEqual({ denom: 'stake', amount: '50000' });
    expect(status.allowance).toMatchObject({
      granter: SPONSOR,
      active: true,
      spendLimit: [{ denom: 'stake', amount: '50000' }],
    });
    expect(axios.get).toHaveBeenCalledWith(
      expect.stringContaining(`/cosmos/feegrant/v1beta1/allowances/${WALLET}`),
      expect.any(Object)
    );
  });

  test('decodes a base64 Any allowance shape as well as proto-JSON', async () => {
    const basic = BasicAllowance.fromPartial({
      spendLimit: [{ denom: 'stake', amount: '12345' }],
      expiration: { seconds: BigInt(Math.floor(Date.now() / 1000) + 3600), nanos: 0 },
    });
    axios.get.mockResolvedValue({
      data: {
        allowances: [
          {
            granter: SPONSOR,
            grantee: WALLET,
            allowance: {
              type_url: '/cosmos.feegrant.v1beta1.BasicAllowance',
              value: Buffer.from(BasicAllowance.encode(basic).finish()).toString('base64'),
            },
          },
        ],
      },
    });

    const status = await service.getSponsorStatus(WALLET);

    expect(status.allowance).toMatchObject({
      active: true,
      spendLimit: [{ denom: 'stake', amount: '12345' }],
    });
  });
});

describe('grantFeeAllowance', () => {
  test('grants a BasicAllowance on-chain and charges MLPTS once', async () => {
    const result = await service.grantFeeAllowance({ userId: USER_ID, walletAddress: WALLET });

    expect(result).toMatchObject({
      sponsored: true,
      reused: false,
      granter: SPONSOR,
      txHash: 'GRANTTX123',
      costMlpts: 1,
      spendLimit: { denom: 'stake', amount: '50000' },
    });

    // Earned-only debit: atomic guard on balance minus purchased bucket.
    const debitFilter = User.findOneAndUpdate.mock.calls[0][0];
    expect(debitFilter).toMatchObject({ _id: USER_ID });
    expect(debitFilter.$expr).toBeTruthy();
    expect(User.findOneAndUpdate).toHaveBeenCalledWith(
      debitFilter,
      { $inc: { mlpts_balance: -1 } },
      expect.objectContaining({ new: true, session: expect.anything() })
    );
    expect(JSON.stringify(debitFilter)).toContain('$mlpts_purchased_balance');
    expect(syncMallPointAccount).toHaveBeenCalledWith(
      WALLET,
      -1,
      expect.anything(),
      expect.objectContaining({ userId: USER_ID, flow: 'gas_sponsorship' })
    );

    expect(signMock).toHaveBeenCalledTimes(1);
    const [signer, msgs] = signMock.mock.calls[0];
    expect(signer).toBe(SPONSOR);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].typeUrl).toBe('/cosmos.feegrant.v1beta1.MsgGrantAllowance');
    expect(msgs[0].value.granter).toBe(SPONSOR);
    expect(msgs[0].value.grantee).toBe(WALLET);
    expect(msgs[0].value.allowance.typeUrl).toBe('/cosmos.feegrant.v1beta1.BasicAllowance');
    const decoded = BasicAllowance.decode(msgs[0].value.allowance.value);
    expect(decoded.spendLimit).toEqual([{ denom: 'stake', amount: '50000' }]);
    expect(Number(decoded.expiration.seconds)).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(broadcastSignedTx).toHaveBeenCalledTimes(1);
  });

  test('reuses an existing active allowance without charging or broadcasting', async () => {
    axios.get.mockResolvedValue(activeAllowanceResponse());

    const result = await service.grantFeeAllowance({ userId: USER_ID, walletAddress: WALLET });

    expect(result).toMatchObject({
      sponsored: true,
      reused: true,
      granter: SPONSOR,
      costMlpts: 0,
    });
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
    expect(syncMallPointAccount).not.toHaveBeenCalled();
    expect(signMock).not.toHaveBeenCalled();
    expect(broadcastSignedTx).not.toHaveBeenCalled();
  });

  test('ignores an expired allowance and grants a fresh one', async () => {
    axios.get.mockResolvedValue({
      data: {
        allowances: [
          {
            granter: SPONSOR,
            grantee: WALLET,
            allowance: {
              '@type': '/cosmos.feegrant.v1beta1.BasicAllowance',
              spend_limit: [{ denom: 'stake', amount: '50000' }],
              expiration: new Date(Date.now() - 60_000).toISOString(),
            },
          },
        ],
      },
    });

    const result = await service.grantFeeAllowance({ userId: USER_ID, walletAddress: WALLET });

    expect(result.reused).toBe(false);
    expect(User.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(broadcastSignedTx).toHaveBeenCalledTimes(1);
  });

  test('refuses with insufficient_mlpts before broadcasting anything', async () => {
    User.findOneAndUpdate.mockResolvedValue(null);

    await expect(
      service.grantFeeAllowance({ userId: USER_ID, walletAddress: WALLET })
    ).rejects.toMatchObject({ code: 'insufficient_mlpts', status: 402 });

    expect(syncMallPointAccount).not.toHaveBeenCalled();
    expect(signMock).not.toHaveBeenCalled();
    expect(broadcastSignedTx).not.toHaveBeenCalled();
    expect(service._inFlightGrants.has(WALLET)).toBe(false);
  });

  test('refunds MLPTS and reports an honest error when the on-chain grant fails', async () => {
    broadcastSignedTx.mockRejectedValue(new Error('chain rejected allowance'));

    await expect(
      service.grantFeeAllowance({ userId: USER_ID, walletAddress: WALLET })
    ).rejects.toMatchObject({ code: 'gas_sponsor_grant_failed', status: 502, details: { refunded: true } });

    expect(User.updateOne).toHaveBeenCalledWith(
      { _id: USER_ID },
      { $inc: { mlpts_balance: 1 } },
      expect.objectContaining({ session: expect.anything() })
    );
    expect(syncMallPointAccount).toHaveBeenCalledWith(
      WALLET,
      1,
      expect.anything(),
      expect.objectContaining({ userId: USER_ID, flow: 'gas_sponsorship_refund' })
    );
  });

  test('fails closed with gas_sponsor_not_configured when no sponsor key exists', async () => {
    delete process.env.GAS_SPONSOR_PRIVATE_KEY_HEX;

    await expect(
      service.grantFeeAllowance({ userId: USER_ID, walletAddress: WALLET })
    ).rejects.toMatchObject({ code: 'gas_sponsor_not_configured', status: 503 });

    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
    expect(signMock).not.toHaveBeenCalled();
  });

  test('rejects an invalid wallet address', async () => {
    await expect(
      service.grantFeeAllowance({ userId: USER_ID, walletAddress: 'not-an-address' })
    ).rejects.toMatchObject({ code: 'invalid_address', status: 400 });
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('rejects a concurrent sponsorship for the same wallet', async () => {
    service._inFlightGrants.add(WALLET);

    await expect(
      service.grantFeeAllowance({ userId: USER_ID, walletAddress: WALLET })
    ).rejects.toMatchObject({ code: 'gas_sponsor_in_progress', status: 409 });

    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });
});
