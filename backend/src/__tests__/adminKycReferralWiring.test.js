const request = require('supertest');
const express = require('express');

// The KYC review route is where the referral rule actually fires: approving an
// applicant is what makes them "verified", so it is the point at which their
// referrer must be paid. services/referralRewards.js is unit-tested on its own
// (referralKycGate.test.js); what this file pins is the wiring — the approval
// branch must call it, and the rejection branch must not.

jest.mock('../middleware/adminAuth', () => ({
  requireAdmin: (req, res, next) => { req.user = { _id: 'admin1', email: 'admin@x.com', role: 'admin' }; next(); },
  requireSuperAdmin: (req, res, next) => next(),
}));
jest.mock('../middleware/categoryAccess', () => ({
  requireCategory: () => (req, res, next) => next(),
  requireAnyCategory: () => (req, res, next) => next(),
}));
jest.mock('../middleware/rateLimiter', () => ({
  limiters: { strict: (req, res, next) => next() },
}));
jest.mock('../middleware/upload', () => ({
  uploadProof: { single: () => (req, res, next) => next() },
  uploadBadgeImage: { single: () => (req, res, next) => next() },
  PROOFS_UPLOAD_DIR: '/tmp',
  BADGE_UPLOAD_DIR: '/tmp',
}));

jest.mock('../models/user', () => ({
  findByIdAndUpdate: jest.fn().mockResolvedValue({}),
  decryptUserPii: (u) => u,
}));
jest.mock('../models/kyc', () => ({ findById: jest.fn() }));
jest.mock('../models/AuditLog', () => ({ create: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/referralRewards', () => ({
  REFERRAL_SIGNUP_BONUS: 10,
  creditReferrerForVerifiedKyc: jest.fn().mockResolvedValue('referrer1'),
}));
jest.mock('../services/activityEvents', () => ({
  emitKycApproved: jest.fn().mockResolvedValue(undefined),
  emitKycRejected: jest.fn().mockResolvedValue(undefined),
  userSafeReason: jest.fn(() => 'rejected'),
}));
jest.mock('../services/auditChainService', () => ({
  appendAuditEvent: jest.fn().mockResolvedValue(undefined),
}));
// adminPanel also loads the chain-signing builders at import time; they pull
// @cosmjs (ESM-only) so they are stubbed here — the KYC route never calls them.
jest.mock('../services/badgeTxBuilder', () => ({ issueBadgeFromMnemonic: jest.fn() }));

const User = require('../models/user');
const KYC = require('../models/kyc');
const { creditReferrerForVerifiedKyc } = require('../services/referralRewards');
const adminPanel = require('../routes/adminPanel');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminPanel);
  return app;
}

function fakeKyc(overrides = {}) {
  return {
    _id: 'kyc1',
    userId: 'referee1',
    status: 'pending',
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('POST /api/admin/kyc/:id/review — referral payout wiring', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
  });

  test('approval verifies the applicant and pays their referrer', async () => {
    KYC.findById.mockResolvedValue(fakeKyc());

    const res = await request(app)
      .post('/api/admin/kyc/kyc1/review')
      .send({ action: 'approved' });

    expect(res.status).toBe(200);
    expect(User.findByIdAndUpdate).toHaveBeenCalledWith('referee1', { kycLevel: 2 });
    expect(creditReferrerForVerifiedKyc).toHaveBeenCalledWith('referee1');
  });

  test('rejection verifies nobody and pays nobody', async () => {
    KYC.findById.mockResolvedValue(fakeKyc());

    const res = await request(app)
      .post('/api/admin/kyc/kyc1/review')
      .send({ action: 'rejected', notes: 'blurry document' });

    expect(res.status).toBe(200);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(creditReferrerForVerifiedKyc).not.toHaveBeenCalled();
  });
});
