const request = require('supertest');
const express = require('express');

jest.mock('../config', () => ({
  config: {
    payment: {
      safaricom: {
        consumerKey: 'test-key',
        consumerSecret: 'test-secret',
        autoPayoutEnabled: true,
      },
    },
  },
}));
jest.mock('../models/WithdrawalRequest', () => ({
  create: jest.fn(),
  findOne: jest.fn(),
  decryptPhone: (withdrawal) => withdrawal,
}));
jest.mock('../models/B2CPayout', () => ({ create: jest.fn(), findOne: jest.fn() }));
jest.mock('../services/b2cPayoutService', () => ({ initiateB2CPayout: jest.fn() }));
jest.mock('../middleware/requireKyc', () => ({
  requireVerifiedWalletOwner: jest.fn().mockResolvedValue({ _id: 'verified-owner', kycLevel: 2 }),
  requireVerifiedKyc: () => (_req, _res, next) => next(),
}));
jest.mock('../services/liquidityActivityService', () => ({
  recordWithdrawLiquidityActivity: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/walletAgeService', () => ({
  MIN_WALLET_AGE_DAYS: 29,
  checkWalletWithdrawalAge: jest.fn().mockResolvedValue({
    ok: true, code: null, minimumDays: 29, ageDays: 40,
    reference: 'walletLinkedAt', referenceAt: null, unlockAt: null, walletLinked: true,
  }),
  describeWalletAgeBlock: jest.fn(() => null),
}));
jest.mock('../services/activityEvents', () => ({
  userIdForAddress: jest.fn().mockResolvedValue('holder-user-1'),
  emitWithdrawalRequested: jest.fn().mockResolvedValue({ success: true }),
}));
jest.mock('../services/auditChainService', () => ({
  appendAuditEvent: jest.fn().mockResolvedValue({ ok: true }),
}));
jest.mock('../services/flowSyncService', () => ({
  announceExternalFlow: jest.fn(),
}));
jest.mock('../services/withdrawalSlaService', () => ({
  describeSla: jest.fn(() => null),
}));
jest.mock('../middleware/adminAuth', () => ({
  requireAdmin: (req, _res, next) => {
    req.user = { _id: 'admin1', email: 'admin@x.com', role: 'admin' };
    next();
  },
}));
jest.mock('../middleware/idempotency', () => jest.fn(() => (_req, _res, next) => next()));
jest.mock('../middleware/optionalAuth', () => (_req, _res, next) => next());
jest.mock('../utils/validationSchemas', () => ({
  withdrawMpesaSchema: {},
  validateRequest: () => (req, _res, next) => {
    req.validatedBody = req.body;
    next();
  },
}));

const WithdrawalRequest = require('../models/WithdrawalRequest');
const B2CPayout = require('../models/B2CPayout');
const { initiateB2CPayout } = require('../services/b2cPayoutService');
const { recordWithdrawLiquidityActivity } = require('../services/liquidityActivityService');
const withdrawRoutes = require('../routes/withdraw');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/withdraw', withdrawRoutes);
  return app;
}

describe('POST /api/withdraw/mpesa automatic payout failures', () => {
  let app;
  let withdrawal;

  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
    withdrawal = {
      withdrawalId: 'wd-price',
      status: 'pending_review',
      settlementMode: 'review',
      save: jest.fn().mockResolvedValue(undefined),
    };
    WithdrawalRequest.create.mockResolvedValue(withdrawal);
  });

  const body = {
    walletAddress: 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg',
    phone: '254712345678',
    amountMlcns: 100,
    amountKes: 58,
    currency: 'KES',
  };

  test('keeps a retryable price-verification outage pending instead of failing or paying', async () => {
    initiateB2CPayout.mockResolvedValue({
      ok: false,
      error: 'Unable to verify the current market price right now. Please try again shortly.',
      code: 'market_price_unverified',
      retryable: true,
      providerMode: 'live',
    });

    const res = await request(app).post('/api/withdraw/mpesa').send(body);

    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      ok: true,
      status: 'pending_review',
      code: 'market_price_unverified',
    });
    expect(withdrawal.status).toBe('pending_review');
    expect(withdrawal.notes).toMatch(/Unable to verify/);
    expect(withdrawal.save).toHaveBeenCalledTimes(1);
    expect(B2CPayout.create).not.toHaveBeenCalled();
    expect(recordWithdrawLiquidityActivity).toHaveBeenCalledWith(
      'withdraw_payout_requires_review',
      withdrawal,
      expect.objectContaining({ status: 'pending', reason: withdrawal.notes }),
    );
  });
});
