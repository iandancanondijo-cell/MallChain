const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('axios');
jest.mock('../services/mallcoinService');
// sendController pulls in mallcoinTxBuilder -> @cosmjs/proto-signing, whose
// @cosmjs/crypto@0.39 argon2 support drags in an ESM-only transitive dep
// Jest's CJS resolver can't parse. Factory-mock (not auto-mock) so that
// module tree is never actually loaded — see mallcoinTxBuilder.test.js.
jest.mock('@cosmjs/proto-signing', () => ({
  DirectSecp256k1Wallet: { fromKey: jest.fn() },
  DirectSecp256k1HdWallet: { fromMnemonic: jest.fn() },
}));
jest.mock('@cosmjs/stargate', () => ({
  SigningStargateClient: { connectWithSigner: jest.fn() },
  GasPrice: { fromString: jest.fn(() => ({})) },
  calculateFee: jest.fn((gas) => ({ amount: [{ denom: 'stake', amount: '1000' }], gas: String(gas) })),
}));
jest.mock('../services/mlcoinProto', () => ({
  MSG_TRANSFER_MALLCOIN: '/marketplace.mlcoin.v1.MsgTransferMallcoin',
  createMlcoinRegistry: jest.fn(() => ({})),
}));

// B4: send routes now require auth + wallet-ownership verification on POST.
// Mock the dependencies that requireAuth() pulls in.
jest.mock('../models/user', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
}));
jest.mock('../middleware/authCache', () => ({
  getCachedUser: jest.fn().mockResolvedValue(null),
  setCachedUser: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../middleware/tokenDenylist', () => ({
  isRevoked: jest.fn().mockResolvedValue(false),
}));
jest.mock('../utils/activityTracker', () => ({
  markActiveToday: jest.fn(),
}));
// Pool-ledger coverage hook: sendMallcoins records a confirmed P2P transfer
// in the liquidity activity ledger (informational row, non-fatal). Mock the
// service so no model/metrics graph loads and the call is assertable.
jest.mock('../services/liquidityActivityService', () => ({
  recordTransferActivity: jest.fn(),
}));
// routes/send.js wraps the broadcast relays in middleware/receiveIntent.js,
// which queries MongoDB for an active stated-amount intent on the recipient
// address BEFORE the controller runs. Unmocked, that read buffers against an
// unconnected mongoose instance and only rejects after its 10s
// bufferCommands timeout — so every POST in this suite died on Jest's 5s test
// timeout instead of reaching the relay. null means "no active intent", i.e.
// the ordinary any-amount transfer path these tests describe.
jest.mock('../models/receiveIntent', () => ({
  MICRO: 1e6,
  toMicro: jest.fn((mlcns) => Math.round(Number(mlcns) * 1e6)),
  findActive: jest.fn().mockResolvedValue(null),
  updateOne: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
}));
// Every broadcast route now hangs behind requireVerifiedKyc({ transactions:
// true }), which reads models/kyc when an account has no kycLevel >= 2. This
// suite has no Mongo (jest.config.js), so the collection is stubbed; the
// fixtures below carry kycLevel: 2, so the gate short-circuits and the stub
// only exists to keep the module loadable. The refused case is asserted
// explicitly in 'an unverified account cannot broadcast'.
jest.mock('../models/kyc', () => ({
  findOne: jest.fn(() => ({ select: () => ({ sort: () => ({ lean: async () => null }) }) })),
}));
jest.mock('../services/gasSponsorService', () => {
  class GasSponsorError extends Error {
    constructor(code, message, status = 400, details = {}) {
      super(message);
      this.code = code;
      this.status = status;
      this.details = details;
    }
  }
  return {
    GasSponsorError,
    getSponsorStatus: jest.fn(),
    grantFeeAllowance: jest.fn(),
  };
});

const axios = require('axios');
const mallcoinService = require('../services/mallcoinService');
const { recordTransferActivity } = require('../services/liquidityActivityService');
const { errorHandler } = require('../utils/errorHandler');
const sendRoutes = require('../routes/send');
const User = require('../models/user');
const ReceiveIntent = require('../models/receiveIntent');
const KYC = require('../models/kyc');
const gasSponsorService = require('../services/gasSponsorService');

// Real, checksum-valid mall1... bech32 addresses — addressSchema
// (utils/validationSchemas.js) now does a real bech32 decode, not a regex,
// so fixtures must be genuinely valid addresses. ADDR_A is a real genesis
// wallet address (see routes/economy.js WALLET_ADDRESSES.founder); ADDR_B
// used to be ADDR_A with a couple of characters hand-edited to "look"
// different, which broke its checksum — exactly the class of typo bech32
// checksums exist to catch, and exactly what the new validation now rejects
// (see the checksum-rejection test below). Replaced with a second real,
// independently-generated address.
const ADDR_A = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
const ADDR_B = 'mall1dqd2t5avk0hfu5mmaq2dgmgydvlv8qhxffymaw';
const ADDR_C = 'mall1jdyn489vs8mff54plehasy25vl4xxw2tkvn5ts';
const VALID_TX_BYTES = Buffer.from('signed-tx-payload').toString('base64');
const TEST_USER_ID = 'test-user-id-123';

/** Build an Authorization header with a valid JWT for the test user. */
function authHeader(userId = TEST_USER_ID) {
  const token = jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { Authorization: `Bearer ${token}` };
}

/**
 * Configure the User mock so requireAuth() resolves a user AND
 * requireWalletOwnership() finds the wallet linked to that user.
 * Call this in beforeEach or individual tests before POST requests.
 */
function setupAuthAndWallet(walletAddress = ADDR_A) {
  // requireAuth() -> User.findById().select('-password')
  User.findById.mockReturnValue({
    select: jest.fn().mockResolvedValue({
      _id: TEST_USER_ID,
      email: 'test@example.com',
      role: 'user',
      // The transaction gate reads this: kycLevel >= 2 is the reviewed state the
      // admin approve path writes, which is what lets a broadcast through.
      kycLevel: 2,
      banned: false,
      walletAddress,
    }),
  });
  // requireWalletOwnership() -> User.findOne({ walletAddress_blind: ... }).select('_id').lean()
  User.findOne.mockReturnValue({
    select: jest.fn().mockReturnValue({
      lean: jest.fn().mockResolvedValue({ _id: TEST_USER_ID }),
    }),
  });
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/send', sendRoutes);
  app.use(errorHandler());
  return app;
}

describe('sendController — real mall1... address flow (regression for a81288e)', () => {
  let app;

  beforeEach(() => {
    jest.resetAllMocks();
    recordTransferActivity.mockResolvedValue({});
    // resetAllMocks() strips the factory implementations too, so re-arm the
    // receive-intent lookup for the no-intent path on every test.
    ReceiveIntent.findActive.mockResolvedValue(null);
    ReceiveIntent.updateOne.mockResolvedValue({ modifiedCount: 0 });
    ReceiveIntent.toMicro.mockImplementation((mlcns) => Math.round(Number(mlcns) * 1e6));
    // Same resetAllMocks problem as the receive-intent stub above: the
    // transaction gate reads models/kyc for any fixture without kycLevel >= 2, so
    // the chain has to be re-armed to "no document submitted" on every test.
    KYC.findOne.mockImplementation(() => ({
      select: () => ({ sort: () => ({ lean: async () => null }) }),
    }));
    mallcoinService.getMarketPrice.mockResolvedValue({ buyPriceKes: 0.62, sellPriceKes: 0.58, fallback: false, source: 'onchain' });
    app = buildApp();
  });

  describe('POST /api/send/mallcoins', () => {
    test('accepts real mall1... from/to addresses and broadcasts the pre-signed tx', async () => {
      setupAuthAndWallet();
      axios.post.mockResolvedValue({
        data: { tx_response: { txhash: 'ABC123', code: 0 } },
      });

      const res = await request(app).post('/api/send/mallcoins')
        .set(authHeader())
        .send({
          from: ADDR_A,
          to: ADDR_B,
          amount: 100,
          txBytes: VALID_TX_BYTES,
        });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ success: true, txHash: 'ABC123', from: ADDR_A, to: ADDR_B });
      expect(axios.post).toHaveBeenCalledWith(
        expect.stringContaining('/cosmos/tx/v1beta1/txs'),
        expect.objectContaining({ tx_bytes: VALID_TX_BYTES }),
        expect.any(Object)
      );
    });

    test('refuses to broadcast when signed transaction bytes are missing', async () => {
      setupAuthAndWallet();
      const res = await request(app).post('/api/send/mallcoins')
        .set(authHeader())
        .send({ from: ADDR_A, to: ADDR_B, amount: 100 });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_REQUEST_FORMAT');
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('reports the chain\'s rejection instead of pretending the transfer settled', async () => {
      setupAuthAndWallet();
      axios.post.mockResolvedValue({ data: { tx_response: { txhash: 'FAILED', code: 5, raw_log: 'insufficient funds' } } });
      const res = await request(app).post('/api/send/mallcoins').set(authHeader())
        .send({ from: ADDR_A, to: ADDR_B, amount: 100, txBytes: VALID_TX_BYTES });
      expect(res.status).toBe(400);
    });

    // The rule on this route is identity, not a ceiling. An account nobody has
    // reviewed is refused before its signature is accepted, so the spend a
    // monthly allowance used to meter down to KSh 99 is simply unavailable.
    test('an unverified account cannot broadcast, whatever it signed', async () => {
      setupAuthAndWallet();
      User.findById.mockReturnValue({
        select: jest.fn().mockResolvedValue({
          _id: TEST_USER_ID, email: 'test@example.com', role: 'user', banned: false, kycLevel: 1, walletAddress: ADDR_A,
        }),
      });

      const res = await request(app).post('/api/send/mallcoins').set(authHeader())
        .send({ from: ADDR_A, to: ADDR_B, amount: 100, txBytes: VALID_TX_BYTES });

      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({
        error: 'kyc_verification_required',
        kycStatus: 'unverified',
        verdict: 'not_submitted',
        next: '/kyc',
      });
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('records the confirmed transfer in the pool activity ledger (informational row)', async () => {
      setupAuthAndWallet();
      axios.post.mockResolvedValue({
        data: { tx_response: { txhash: 'ABC123', code: 0 } },
      });

      const res = await request(app).post('/api/send/mallcoins')
        .set(authHeader())
        .send({ from: ADDR_A, to: ADDR_B, amount: 100, txBytes: VALID_TX_BYTES });

      expect(res.status).toBe(200);
      expect(recordTransferActivity).toHaveBeenCalledWith(
        expect.objectContaining({
          from: ADDR_A,
          to: ADDR_B,
          amountMlcns: 100,
          txHash: 'ABC123',
          stage: 'p2p_transfer_broadcasted',
        })
      );
    });

    test('transfer still succeeds when the pool ledger write fails (non-fatal)', async () => {
      setupAuthAndWallet();
      axios.post.mockResolvedValue({
        data: { tx_response: { txhash: 'ABC999', code: 0 } },
      });
      recordTransferActivity.mockRejectedValue(new Error('mongo down'));

      const res = await request(app).post('/api/send/mallcoins')
        .set(authHeader())
        .send({ from: ADDR_A, to: ADDR_B, amount: 100, txBytes: VALID_TX_BYTES });

      expect(res.status).toBe(200);
      expect(res.body.txHash).toBe('ABC999');
    });

    test('rejects unauthenticated requests (B4: auth required)', async () => {
      const res = await request(app).post('/api/send/mallcoins').send({
        from: ADDR_A,
        to: ADDR_B,
        amount: 100,
        txBytes: VALID_TX_BYTES,
      });

      expect(res.status).toBe(401);
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('rejects when wallet address does not belong to authenticated user', async () => {
      // Auth as TEST_USER_ID, but the wallet belongs to someone else
      User.findById.mockReturnValue({
        select: jest.fn().mockResolvedValue({
          _id: TEST_USER_ID,
          email: 'test@example.com',
          role: 'user',
          banned: false,
          // Verified, so this test answers the ownership question and not the
          // identity one (which has its own case above).
          kycLevel: 2,
        }),
      });
      User.findOne.mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({ _id: 'some-other-user-id' }),
        }),
      });

      const res = await request(app).post('/api/send/mallcoins')
        .set(authHeader())
        .send({
          from: ADDR_A,
          to: ADDR_B,
          amount: 100,
          txBytes: VALID_TX_BYTES,
        });

      expect(res.status).toBe(403);
      expect(res.body.error).toBe('wallet_ownership_mismatch');
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('rejects addresses that are not mall1... bech32 (e.g. legacy 0x-style)', async () => {
      setupAuthAndWallet();
      const res = await request(app).post('/api/send/mallcoins')
        .set(authHeader())
        .send({
          from: '0x1234567890abcdef1234567890abcdef12345678',
          to: ADDR_B,
          amount: 100,
          txBytes: VALID_TX_BYTES,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('validation_failed');
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('rejects a well-formed-but-typo\'d address (valid prefix/length, invalid checksum)', async () => {
      setupAuthAndWallet();
      // Same shape as ADDR_A with two characters swapped — exactly the class
      // of error bech32's checksum exists to catch, and what a prefix/length
      // regex would have silently accepted.
      const typoed = 'mall1z9f39uylkjv956xeltkdtsel5y6xu36xh2m6qh';
      const res = await request(app).post('/api/send/mallcoins')
        .set(authHeader())
        .send({
          from: ADDR_A,
          to: typoed,
          amount: 100,
          txBytes: VALID_TX_BYTES,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('validation_failed');
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('surfaces a chain-side rejection (non-zero code) as a 400 with the raw log', async () => {
      setupAuthAndWallet();
      axios.post.mockResolvedValue({
        data: { tx_response: { txhash: 'DEAD', code: 5, raw_log: 'insufficient funds' } },
      });

      const res = await request(app).post('/api/send/mallcoins')
        .set(authHeader())
        .send({
          from: ADDR_A,
          to: ADDR_B,
          amount: 100,
          txBytes: VALID_TX_BYTES,
        });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_TRANSACTION');
      expect(res.body.error.details).toMatchObject({ code: 5, errorLog: 'insufficient funds' });
    });

    test('maps a refused chain connection to BLOCKCHAIN_UNAVAILABLE (503)', async () => {
      setupAuthAndWallet();
      const err = new Error('connect ECONNREFUSED 127.0.0.1:1317');
      err.code = 'ECONNREFUSED';
      axios.post.mockRejectedValue(err);

      const res = await request(app).post('/api/send/mallcoins')
        .set(authHeader())
        .send({
          from: ADDR_A,
          to: ADDR_B,
          amount: 100,
          txBytes: VALID_TX_BYTES,
        });

      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('BLOCKCHAIN_UNAVAILABLE');
    });

    test('batch multi-send broadcasts one tx and records one ledger row per recipient', async () => {
      setupAuthAndWallet();
      axios.post.mockResolvedValue({
        data: { tx_response: { txhash: 'BATCH1', code: 0 } },
      });

      const res = await request(app).post('/api/send/mallcoins')
        .set(authHeader())
        .send({
          from: ADDR_A,
          recipients: [
            { to: ADDR_B, amount: 25 },
            { to: ADDR_C, amount: 75 },
          ],
          txBytes: VALID_TX_BYTES,
        });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        success: true,
        txHash: 'BATCH1',
        from: ADDR_A,
        amount: 100,
        recipients: [
          { to: ADDR_B, amount: 25 },
          { to: ADDR_C, amount: 75 },
        ],
      });
      expect(axios.post).toHaveBeenCalledTimes(1);
      expect(recordTransferActivity).toHaveBeenCalledTimes(2);
      expect(recordTransferActivity).toHaveBeenCalledWith(expect.objectContaining({
        from: ADDR_A, to: ADDR_B, amountMlcns: 25, txHash: 'BATCH1', stage: 'p2p_transfer_broadcasted',
      }));
      expect(recordTransferActivity).toHaveBeenCalledWith(expect.objectContaining({
        from: ADDR_A, to: ADDR_C, amountMlcns: 75, txHash: 'BATCH1', stage: 'p2p_transfer_broadcasted',
      }));
    });

    test('batch rejects mixing single to/amount with recipients', async () => {
      setupAuthAndWallet();
      const res = await request(app).post('/api/send/mallcoins')
        .set(authHeader())
        .send({
          from: ADDR_A,
          to: ADDR_B,
          amount: 10,
          recipients: [{ to: ADDR_C, amount: 5 }],
          txBytes: VALID_TX_BYTES,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('validation_failed');
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('batch rejects an invalid recipient address', async () => {
      setupAuthAndWallet();
      const res = await request(app).post('/api/send/mallcoins')
        .set(authHeader())
        .send({
          from: ADDR_A,
          recipients: [{ to: ADDR_B, amount: 25 }, { to: 'mall1nope', amount: 5 }],
          txBytes: VALID_TX_BYTES,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('validation_failed');
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('rejects a send to the sender\'s own wallet address', async () => {
      setupAuthAndWallet();
      const res = await request(app).post('/api/send/mallcoins')
        .set(authHeader())
        .send({
          from: ADDR_A,
          to: ADDR_A,
          amount: 100,
          txBytes: VALID_TX_BYTES,
        });

      expect(res.status).toBe(400);
      expect(res.body.error.details.code).toBe('cannot_send_to_self');
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('batch rejects a recipient equal to the sender address', async () => {
      setupAuthAndWallet();
      const res = await request(app).post('/api/send/mallcoins')
        .set(authHeader())
        .send({
          from: ADDR_A,
          recipients: [
            { to: ADDR_B, amount: 25 },
            { to: ADDR_A, amount: 5 },
          ],
          txBytes: VALID_TX_BYTES,
        });

      expect(res.status).toBe(400);
      expect(res.body.error.details.code).toBe('cannot_send_to_self');
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('batch rejects a non-positive recipient amount', async () => {
      setupAuthAndWallet();
      const res = await request(app).post('/api/send/mallcoins')
        .set(authHeader())
        .send({
          from: ADDR_A,
          recipients: [{ to: ADDR_B, amount: 0 }],
          txBytes: VALID_TX_BYTES,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('validation_failed');
      expect(axios.post).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/send/account/:address (account_number/sequence for client-side signing)', () => {
    test('parses the flat account_info shape (fixes the accounts/:address 500 on non-BaseAccount types)', async () => {
      axios.get.mockResolvedValue({
        status: 200,
        data: { info: { account_number: '42', sequence: '7', pub_key: { key: 'abc' } } },
      });

      const res = await request(app).get(`/api/send/account/${ADDR_A}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ success: true, accountNumber: 42, sequence: 7, notFound: false });
      expect(axios.get).toHaveBeenCalledWith(
        expect.stringContaining(`/cosmos/auth/v1beta1/account_info/${ADDR_A}`),
        expect.any(Object)
      );
      // Regression guard: must not fall back to the old endpoint that 500s
      // for treasury/faucet-style non-BaseAccount types.
      expect(axios.get).not.toHaveBeenCalledWith(
        expect.stringContaining('/cosmos/auth/v1beta1/accounts/'),
        expect.any(Object)
      );
    });

    test('returns notFound with zeroed sequence for a brand-new address instead of throwing', async () => {
      axios.get.mockResolvedValue({ status: 404, data: {} });

      const res = await request(app).get(`/api/send/account/${ADDR_A}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ success: true, accountNumber: 0, sequence: 0, notFound: true });
    });
  });

  describe('POST /api/send/payment (regression: schema previously stripped every field the handler reads)', () => {
    test('reaches processPayment with buyerAddress/sellerAddress/amountKES/txBytes intact', async () => {
      setupAuthAndWallet();
      axios.get.mockResolvedValue({ data: { market_price: { buy_price: 0.6 } } });
      axios.post.mockResolvedValue({ data: { tx_response: { txhash: 'PAY1', code: 0 } } });

      const res = await request(app).post('/api/send/payment')
        .set(authHeader())
        .send({
          buyerAddress: ADDR_A,
          sellerAddress: ADDR_B,
          amountKES: 500,
          txBytes: VALID_TX_BYTES,
          description: 'Order #42',
        });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        success: true,
        txHash: 'PAY1',
        buyer: ADDR_A,
        seller: ADDR_B,
        amountKES: 500,
        description: 'Order #42',
      });
    });

    test('rejects an unauthenticated payment request', async () => {
      const res = await request(app).post('/api/send/payment').send({
        buyerAddress: ADDR_A,
        sellerAddress: ADDR_B,
        amountKES: 500,
        txBytes: VALID_TX_BYTES,
      });

      expect(res.status).toBe(401);
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('rejects a payment where the buyer and seller are the same wallet', async () => {
      setupAuthAndWallet();
      const res = await request(app).post('/api/send/payment')
        .set(authHeader())
        .send({
          buyerAddress: ADDR_A,
          sellerAddress: ADDR_A,
          amountKES: 500,
          txBytes: VALID_TX_BYTES,
        });

      expect(res.status).toBe(400);
      expect(res.body.error.details.code).toBe('cannot_send_to_self');
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('rejects an invalid sellerAddress instead of silently stripping it', async () => {
      setupAuthAndWallet();
      const res = await request(app).post('/api/send/payment')
        .set(authHeader())
        .send({
          buyerAddress: ADDR_A,
          sellerAddress: 'not-a-real-address',
          amountKES: 500,
          txBytes: VALID_TX_BYTES,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('validation_failed');
      expect(axios.post).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/send/status/:txHash', () => {
    test('reports confirmed for a code-0 tx', async () => {
      axios.get.mockResolvedValue({ data: { tx_response: { code: 0, height: '100', gas_used: '50000' } } });

      const res = await request(app).get('/api/send/status/ABC123ABC123ABC123ABC123ABC123ABC123ABC1');

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ success: true, status: 'confirmed' });
    });

    test('returns the signed memo and messages so a receipt can be rendered', async () => {
      const messages = [{
        '@type': '/cosmos.bank.v1beta1.MsgSend',
        from_address: 'mall1sender',
        to_address: 'mall1receiver',
        amount: [{ denom: 'mlcoin', amount: '250' }],
      }];
      axios.get.mockResolvedValue({
        data: {
          tx: {
            body: {
              messages,
              memo: 'rent for December',
              timeout_height: '0',
              extension_options: [],
              non_critical_extension_options: [],
            },
          },
          tx_response: { code: 0, height: '101', timestamp: '2026-12-14T09:00:00Z' },
        },
      });

      const res = await request(app).get('/api/send/status/ABC123ABC123ABC123ABC123ABC123ABC123ABC1');

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        status: 'confirmed',
        memo: 'rent for December',
        messages,
      });
    });

    test('omits memo and messages cleanly when the gateway does not include the tx body', async () => {
      axios.get.mockResolvedValue({ data: { tx_response: { code: 0, height: '100' } } });

      const res = await request(app).get('/api/send/status/ABC123ABC123ABC123ABC123ABC123ABC123ABC1');

      expect(res.status).toBe(200);
      expect(res.body.memo).toBe('');
      expect(res.body.messages).toEqual([]);
    });

    test('reports pending (not an error) when the chain has not indexed the tx yet', async () => {
      const err = new Error('Not Found');
      err.response = { status: 404 };
      axios.get.mockRejectedValue(err);

      const res = await request(app).get('/api/send/status/ABC123ABC123ABC123ABC123ABC123ABC123ABC1');

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ success: false, status: 'pending' });
    });

    test('falls back to RPC tx_search when the REST single-tx route misses', async () => {
      const notFound = new Error('Not Found');
      notFound.response = { status: 404 };
      axios.get.mockImplementation((url) => {
        if (String(url).includes('/tx_search')) {
          return Promise.resolve({
            data: {
              result: {
                txs: [
                  {
                    height: '612',
                    hash: 'ABC123',
                    tx_result: { code: 0, gas_used: '50000', gas_wanted: '60000', events: [{ type: 'message', attributes: [] }] },
                  },
                ],
              },
            },
          });
        }
        return Promise.reject(notFound);
      });

      const res = await request(app).get('/api/send/status/ABC123ABC123ABC123ABC123ABC123ABC123ABC1');

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        success: true,
        status: 'confirmed',
        height: '612',
        source: 'rpc_tx_search',
      });
      expect(axios.get).toHaveBeenCalledWith(
        expect.stringContaining('/tx_search'),
        expect.objectContaining({
          params: expect.objectContaining({
            // CometBFT hex-decodes the tx.hash query value itself: a "0x"
            // prefix makes the node answer "invalid byte: U+0078 'x'", so the
            // hash has to go out as plain hex.
            query: expect.stringContaining("tx.hash='ABC123"),
          }),
        })
      );
    });

    test('stays pending when both REST and the tx_search fallback miss', async () => {
      const notFound = new Error('Not Found');
      notFound.response = { status: 404 };
      axios.get.mockImplementation((url) => {
        if (String(url).includes('/tx_search')) {
          return Promise.resolve({ data: { result: { txs: [] } } });
        }
        return Promise.reject(notFound);
      });

      const res = await request(app).get('/api/send/status/ABC123ABC123ABC123ABC123ABC123ABC123ABC1');

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ success: false, status: 'pending' });
    });

    test('tx_search code!=0 is surfaced as failed, not pending', async () => {
      const notFound = new Error('Not Found');
      notFound.response = { status: 404 };
      axios.get.mockImplementation((url) => {
        if (String(url).includes('/tx_search')) {
          return Promise.resolve({
            data: { result: { txs: [{ height: '613', tx_result: { code: 5, log: 'out of gas', events: [] } }] } },
          });
        }
        return Promise.reject(notFound);
      });

      const res = await request(app).get('/api/send/status/ABC123ABC123ABC123ABC123ABC123ABC123ABC1');

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ success: true, status: 'failed', code: 5, height: '613' });
    });
  });

  describe('POST /api/send/mlcns/transfer', () => {
    test('rejects a malformed address at the route schema layer', async () => {
      setupAuthAndWallet();
      const res = await request(app).post('/api/send/mlcns/transfer')
        .set(authHeader())
        .send({
          from: 'bad',
          to: ADDR_B,
          amountMlcns: 10,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('validation_failed');
      expect(mallcoinService.getWalletBalance).not.toHaveBeenCalled();
    });

    test('rejects unauthenticated transfer requests (B4)', async () => {
      const res = await request(app).post('/api/send/mlcns/transfer').send({
        from: ADDR_A,
        to: ADDR_B,
        amountMlcns: 10,
      });

      expect(res.status).toBe(401);
      expect(mallcoinService.getWalletBalance).not.toHaveBeenCalled();
    });

    test('rejects a schema-valid address that fails the controller-level isValidAddress check (defense in depth)', async () => {
      setupAuthAndWallet();
      mallcoinService.isValidAddress.mockReturnValue(false);

      const res = await request(app).post('/api/send/mlcns/transfer')
        .set(authHeader())
        .send({
          from: ADDR_A,
          to: ADDR_B,
          amountMlcns: 10,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_mall_address');
      expect(mallcoinService.getWalletBalance).not.toHaveBeenCalled();
    });

    test('rejects insufficient balance before forwarding to broadcast', async () => {
      setupAuthAndWallet();
      mallcoinService.isValidAddress.mockReturnValue(true);
      mallcoinService.getWalletBalance.mockResolvedValue({ availableDisplay: 1 });

      const res = await request(app).post('/api/send/mlcns/transfer')
        .set(authHeader())
        .send({
          from: ADDR_A,
          to: ADDR_B,
          amountMlcns: 100,
          txBytes: VALID_TX_BYTES,
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('insufficient_mlcns');
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('with sufficient balance and txBytes, delegates to the broadcast path', async () => {
      setupAuthAndWallet();
      mallcoinService.isValidAddress.mockReturnValue(true);
      mallcoinService.getWalletBalance.mockResolvedValue({ availableDisplay: 1000 });
      axios.post.mockResolvedValue({ data: { tx_response: { txhash: 'MLCNS1', code: 0 } } });

      const res = await request(app).post('/api/send/mlcns/transfer')
        .set(authHeader())
        .send({
          from: ADDR_A,
          to: ADDR_B,
          amountMlcns: 100,
          txBytes: VALID_TX_BYTES,
        });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ success: true, txHash: 'MLCNS1' });
    });

    test('rejects a private-key sign-on-server request (removed for security)', async () => {
      setupAuthAndWallet();
      mallcoinService.isValidAddress.mockReturnValue(true);
      mallcoinService.getWalletBalance.mockResolvedValue({ availableDisplay: 1000 });

      const res = await request(app).post('/api/send/mlcns/transfer')
        .set(authHeader())
        .send({
          from: ADDR_A,
          to: ADDR_B,
          amountMlcns: 100,
          privateKey: 'deadbeef',
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBe('txBytes_required');
    });
  });

  describe('GET /api/send/stable-quote (stable-value transfers)', () => {
    test('converts an exact KES amount at the verified oracle midpoint', async () => {
      const res = await request(app).get('/api/send/stable-quote?amountKes=500');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        success: true,
        amountKes: 500,
        rateKesPerMlcns: 0.6,
        market: { buyPriceKes: 0.62, sellPriceKes: 0.58, midPriceKes: 0.6 },
      });
      // 500 / 0.60 = 833.333333 MLCNS (6-decimal units)
      expect(res.body.amountMlcns).toBeCloseTo(833.333333, 6);
      expect(new Date(res.body.expiresAt).getTime()).toBeGreaterThan(new Date(res.body.quotedAt).getTime());
    });

    test('rejects a missing or non-positive amountKes', async () => {
      expect((await request(app).get('/api/send/stable-quote')).status).toBe(400);
      expect((await request(app).get('/api/send/stable-quote?amountKes=0')).status).toBe(400);
      expect((await request(app).get('/api/send/stable-quote?amountKes=abc')).status).toBe(400);
    });

    test('refuses to quote from an unverified fallback price', async () => {
      mallcoinService.getMarketPrice.mockResolvedValue({
        buyPriceKes: 0.62, sellPriceKes: 0.58, fallback: true, source: 'fallback',
      });
      const res = await request(app).get('/api/send/stable-quote?amountKes=500');
      expect(res.status).toBe(503);
      expect(res.body.error).toBe('price_unavailable');
    });
  });

  describe('sponsored gas (paymaster)', () => {
    test('GET /api/send/gas/sponsor/:address returns the sponsor status', async () => {
      gasSponsorService.getSponsorStatus.mockResolvedValue({
        configured: true,
        sponsorAddress: ADDR_B,
        costMlpts: 1,
        spendLimit: { denom: 'stake', amount: '50000' },
        reason: null,
        allowance: null,
      });

      const res = await request(app).get(`/api/send/gas/sponsor/${ADDR_A}`);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        success: true,
        configured: true,
        sponsorAddress: ADDR_B,
        costMlpts: 1,
      });
      expect(gasSponsorService.getSponsorStatus).toHaveBeenCalledWith(ADDR_A);
    });

    test('GET /api/send/gas/sponsor/:address rejects a malformed address', async () => {
      const res = await request(app).get('/api/send/gas/sponsor/not-an-address');
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_address');
      expect(gasSponsorService.getSponsorStatus).not.toHaveBeenCalled();
    });

    test('POST /api/send/gas/sponsor grants an allowance for the authenticated owner and returns the granter', async () => {
      setupAuthAndWallet();
      gasSponsorService.grantFeeAllowance.mockResolvedValue({
        sponsored: true,
        reused: false,
        granter: ADDR_B,
        txHash: 'GRANT1',
        height: 12,
        costMlpts: 1,
        spendLimit: { denom: 'stake', amount: '50000' },
        expiration: new Date(Date.now() + 3600_000).toISOString(),
      });

      const res = await request(app).post('/api/send/gas/sponsor')
        .set(authHeader())
        .send({ address: ADDR_A });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        success: true,
        sponsored: true,
        granter: ADDR_B,
        txHash: 'GRANT1',
        costMlpts: 1,
      });
      expect(gasSponsorService.grantFeeAllowance).toHaveBeenCalledWith({
        userId: TEST_USER_ID,
        walletAddress: ADDR_A,
      });
    });

    test('POST /api/send/gas/sponsor surfaces insufficient MLPTS as 402 without leaking internals', async () => {
      setupAuthAndWallet();
      gasSponsorService.grantFeeAllowance.mockRejectedValue(
        new gasSponsorService.GasSponsorError('insufficient_mlpts', 'You need 1 MLPTS to sponsor this send\'s network fee.', 402)
      );

      const res = await request(app).post('/api/send/gas/sponsor')
        .set(authHeader())
        .send({ address: ADDR_A });

      expect(res.status).toBe(402);
      expect(res.body).toMatchObject({
        success: false,
        error: 'insufficient_mlpts',
        message: expect.stringContaining('1 MLPTS'),
      });
    });

    test('POST /api/send/gas/sponsor requires authentication', async () => {
      const res = await request(app).post('/api/send/gas/sponsor').send({ address: ADDR_A });
      expect(res.status).toBe(401);
      expect(gasSponsorService.grantFeeAllowance).not.toHaveBeenCalled();
    });
  });
});
