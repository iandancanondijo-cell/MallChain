// Regression coverage for routes/buy.js handleReservedCredit's rollback: a
// creditMlcns failure used to leave the purchase wedged at 'processing'
// forever (the atomic confirmed→processing claim ran before the payout and
// nothing rolled it back), so every later /credit retry died on
// payment_not_confirmed and a paid order could only be rescued by a manual
// Mongo repair. That exact wedge stranded a real KES 62 purchase on
// 2026-12-12 while the faucet wallet held no mlcoin.
const request = require('supertest');
const express = require('express');

jest.mock('axios');
jest.mock('../models/MallcoinPurchase', () => ({
  create: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn(),
  decryptPhone: jest.fn(() => ({ phone: '254712345678' })),
}));
jest.mock('../models/MallcoinSale', () => ({ create: jest.fn() }));
jest.mock('../models/B2CPayout', () => ({ create: jest.fn() }));
jest.mock('../models/WithdrawalRequest', () => ({ create: jest.fn() }));
jest.mock('../models/LiquidityReconciliation', () => ({ create: jest.fn(), findOne: jest.fn() }));
jest.mock('../models/WithdrawalAmlReview', () => ({ findOne: jest.fn() }));
jest.mock('../models/IdempotencyKey', () => ({
  findOne: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue(null) }),
  create: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));
jest.mock('../services/b2cPayoutService', () => ({ initiateB2CPayout: jest.fn(), handlePayoutCallback: jest.fn() }));
jest.mock('../services/sellBurnService', () => ({ executeSellBurnWorkflow: jest.fn() }));
jest.mock('../services/sellExecutionService', () => ({ executeSellSettlement: jest.fn() }));
jest.mock('../services/liquidityActivityService', () => ({
  recordBuyLiquidityActivity: jest.fn().mockResolvedValue(undefined),
  recordWithdrawLiquidityActivity: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/buyGateService', () => ({
  getBuyGateStatus: jest.fn().mockResolvedValue({ locked: false }),
  requireDirectBuyUnlocked: () => (_req, _res, next) => next(),
}));
jest.mock('../services/sellGateService', () => ({ checkSellLiquidity: jest.fn(), SELL_POOL_ID: 2 }));
jest.mock('../services/liquidityPoolCapService', () => ({
  isPoolCapReached: jest.fn().mockResolvedValue(false),
  getPoolCapStatus: jest.fn().mockResolvedValue({ reached: false, poolValueKes: 0, capKes: 500000 }),
  invalidateCache: jest.fn(),
}));
jest.mock('../services/mallcoinService', () => ({
  getMarketPrice: jest.fn().mockResolvedValue({
    buyPriceKes: 0.93,
    sellPriceKes: 0.87,
    midPriceKes: 0.9,
    fallback: false,
    source: 'onchain',
  }),
}));
jest.mock('../services/faucetService', () => ({ creditMlcns: jest.fn() }));
jest.mock('../services/activityEvents', () => ({
  emitMlcnsPurchaseInitiated: jest.fn(),
  emitMlcnsPurchaseSuccessful: jest.fn(),
  emitMlcnsPurchaseFailed: jest.fn(),
  emitWithdrawalRequested: jest.fn(),
  userIdForAddress: jest.fn().mockResolvedValue(null),
}));
jest.mock('../utils/circuitBreaker', () => ({
  createBlockchainBreaker: () => ({ execute: (fn) => fn() }),
  createPaymentBackoff: () => ({ execute: (fn) => fn() }),
}));
jest.mock('../config', () => ({
  config: {
    payment: {
      safaricom: {
        apiBaseUrl: 'https://sandbox.safaricom.co.ke',
        consumerKey: 'key',
        consumerSecret: 'secret',
        businessShortCode: '174379',
        passkey: 'passkey',
        securityCredential: 'cred',
        stkCallbackUrl: 'http://localhost:4000/api/buy/mpesa/callback',
      },
    },
    chain: { broadcastMode: 'BROADCAST_MODE_SYNC' },
    secrets: {
      fieldEncryptionKey: 'ab'.repeat(32),
      fieldBlindIndexKey: 'cd'.repeat(32),
    },
  },
}));
jest.mock('../middleware/requireAuth', () => () => (req, _res, next) => {
  req.user = { _id: 'user-1' };
  next();
});
jest.mock('../models/user', () => ({
  findOne: jest.fn().mockReturnValue({
    select: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue({ _id: 'user-1' }),
  }),
}));

const MallcoinPurchase = require('../models/MallcoinPurchase');
const { creditMlcns } = require('../services/faucetService');
const { recordBuyLiquidityActivity } = require('../services/liquidityActivityService');
const buyRoutes = require('../routes/buy');

const QUOTE = 'e2a94b13466bf379f6f51e7b';
const WALLET = 'mall1vl4dst66sargw8mgqkmqe74da0dmggrwvttt8q';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/buy', buyRoutes);
  return app;
}

function confirmedDoc(extra = {}) {
  return { quoteId: QUOTE, walletAddress: WALLET, amount: 100, fiatAmount: 62, status: 'confirmed', ...extra };
}

describe('POST /api/buy/credit — rollback on payout failure', () => {
  beforeEach(() => jest.clearAllMocks());

  test('a creditMlcns failure rolls the claim back to confirmed and records creditError', async () => {
    const doc = confirmedDoc();
    MallcoinPurchase.findOne.mockResolvedValue(doc);
    MallcoinPurchase.findOneAndUpdate.mockResolvedValue({ ...doc, status: 'processing' });
    MallcoinPurchase.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    const payoutError = new Error('Faucet wallet mall1drxy holds no MLCNS');
    payoutError.status = 503;
    creditMlcns.mockRejectedValue(payoutError);

    const res = await request(buildApp()).post('/api/buy/credit').send({ quoteId: QUOTE, walletAddress: WALLET });

    expect(res.status).toBe(503);
    expect(MallcoinPurchase.updateOne).toHaveBeenCalledWith(
      { quoteId: QUOTE, status: 'processing' },
      expect.objectContaining({
        $set: expect.objectContaining({ status: 'confirmed', creditError: payoutError.message }),
      })
    );
    expect(recordBuyLiquidityActivity).toHaveBeenCalledWith(
      'credit_failed',
      expect.objectContaining({ quoteId: QUOTE, status: 'processing' }),
      expect.objectContaining({ status: 'failed', reason: payoutError.message })
    );
  });

  test('a retry after the rollback credits normally and clears the failure fields', async () => {
    const processing = {
      ...confirmedDoc({ status: 'processing' }),
      creditError: 'Faucet wallet mall1drxy holds no MLCNS',
      creditFailedAt: new Date(),
      save: jest.fn().mockResolvedValue(undefined),
    };
    MallcoinPurchase.findOne.mockResolvedValue(confirmedDoc());
    MallcoinPurchase.findOneAndUpdate.mockResolvedValue(processing);
    creditMlcns.mockResolvedValue({
      success: true,
      transfer: { txHash: 'TXRETRY1' },
      balance: { availableDisplay: 100 },
    });

    const res = await request(buildApp()).post('/api/buy/credit').send({ quoteId: QUOTE, walletAddress: WALLET });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, success: true, txHash: 'TXRETRY1' });
    expect(MallcoinPurchase.updateOne).not.toHaveBeenCalled();
    expect(processing.status).toBe('credited');
    expect(processing.creditError).toBeUndefined();
    expect(processing.creditFailedAt).toBeUndefined();
    expect(processing.txHash).toBe('TXRETRY1');
  });

  test('a first-time failure leaves no wedge: the rollback filter matches the claimed state only', async () => {
    const doc = confirmedDoc();
    MallcoinPurchase.findOne.mockResolvedValue(doc);
    MallcoinPurchase.findOneAndUpdate.mockResolvedValue({ ...doc, status: 'processing' });
    MallcoinPurchase.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    creditMlcns.mockRejectedValue(new Error('chain offline'));

    await request(buildApp()).post('/api/buy/credit').send({ quoteId: QUOTE, walletAddress: WALLET });

    // The rollback must never touch a record whose status moved on (another
    // worker re-claimed it, or a manual repair credited it mid-failure).
    expect(MallcoinPurchase.updateOne.mock.calls[0][0]).toEqual({ quoteId: QUOTE, status: 'processing' });
  });
});
