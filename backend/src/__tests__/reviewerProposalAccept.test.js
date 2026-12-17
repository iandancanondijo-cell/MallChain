const request = require('supertest');
const express = require('express');

jest.mock('../middleware/adminAuth', () => ({
  requireAdmin: (req, _res, next) => { req.user = { _id: 'admin1', email: 'admin@x.com', role: 'admin' }; next(); },
  requireSuperAdmin: (_req, _res, next) => next(),
}));
jest.mock('../middleware/categoryAccess', () => ({
  requireCategory: () => (_req, _res, next) => next(),
  requireAnyCategory: () => (_req, _res, next) => next(),
}));
jest.mock('../middleware/rateLimiter', () => ({
  limiters: { strict: (_req, _res, next) => next() },
}));
jest.mock('../middleware/upload', () => ({
  uploadProof: { single: () => (_req, _res, next) => next() },
  uploadBadgeImage: { single: () => (_req, _res, next) => next() },
  PROOFS_UPLOAD_DIR: '/tmp',
  BADGE_UPLOAD_DIR: '/tmp',
}));

jest.mock('../models/user', () => ({
  findById: jest.fn(),
  decryptUserPii: (u) => u,
}));
jest.mock('../models/ValidatorApplication', () => ({ findById: jest.fn() }));
jest.mock('../models/AuditLog', () => ({ create: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/notify', () => ({
  notify: jest.fn(),
  notifyUser: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/auditChainService', () => ({
  appendAuditEvent: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/badgeTxBuilder', () => ({ issueBadgeFromMnemonic: jest.fn() }));

const ValidatorApplication = require('../models/ValidatorApplication');
const User = require('../models/user');
const { notifyUser } = require('../services/notify');
const { appendAuditEvent } = require('../services/auditChainService');
const adminPanel = require('../routes/adminPanel');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminPanel);
  return app;
}

function fakeProposal(overrides = {}) {
  return {
    _id: '507f1f77bcf86cd799439011',
    userId: 'user1',
    applicantAddress: 'mall1applicant',
    status: 'pending',
    isActiveValidator: false,
    reviewedAt: null,
    reviewer: '',
    reviewNotes: '',
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

const VALID_ID = '507f1f77bcf86cd799439011';

describe('POST /api/admin/reviewers/proposals/:id/accept', () => {
  let app;

  beforeEach(() => {
    jest.clearAllMocks();
    app = buildApp();
  });

  test('accepts a pending proposal, audits it and notifies the applicant', async () => {
    const proposal = fakeProposal();
    ValidatorApplication.findById.mockResolvedValue(proposal);
    User.findById.mockReturnValue({ lean: jest.fn().mockResolvedValue({ _id: 'user1', email: 'a@b.com' }) });

    const res = await request(app)
      .post(`/api/admin/reviewers/proposals/${VALID_ID}/accept`)
      .send({ notes: 'strong applicant' });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.accepted).toBe(true);
    expect(res.body.alreadyAccepted).toBe(false);
    expect(proposal.status).toBe('approved');
    expect(proposal.isActiveValidator).toBe(true);
    expect(proposal.reviewer).toBe('admin@x.com');
    expect(proposal.reviewNotes).toBe('strong applicant');
    expect(proposal.save).toHaveBeenCalled();
    expect(appendAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ role: 'admin' }),
      'admin_reviewer_proposal_accept',
      `validatorApplication:${VALID_ID}`,
      { applicantAddress: 'mall1applicant' }
    );
    expect(notifyUser).toHaveBeenCalledWith(
      expect.objectContaining({ _id: 'user1' }),
      expect.objectContaining({ title: 'Reviewer proposal accepted' })
    );
  });

  test('is idempotent for a proposal already accepted', async () => {
    const proposal = fakeProposal({ status: 'approved', isActiveValidator: true });
    ValidatorApplication.findById.mockResolvedValue(proposal);

    const res = await request(app).post(`/api/admin/reviewers/proposals/${VALID_ID}/accept`);

    expect(res.status).toBe(200);
    expect(res.body.alreadyAccepted).toBe(true);
    expect(proposal.save).not.toHaveBeenCalled();
    expect(appendAuditEvent).not.toHaveBeenCalled();
    expect(notifyUser).not.toHaveBeenCalled();
  });

  test('refuses to accept a proposal that was rejected', async () => {
    ValidatorApplication.findById.mockResolvedValue(fakeProposal({ status: 'rejected' }));

    const res = await request(app).post(`/api/admin/reviewers/proposals/${VALID_ID}/accept`);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('proposal_rejected');
  });

  test('returns 404 when the proposal does not exist', async () => {
    ValidatorApplication.findById.mockResolvedValue(null);

    const res = await request(app).post(`/api/admin/reviewers/proposals/${VALID_ID}/accept`);

    expect(res.status).toBe(404);
  });

  test('rejects a malformed proposal id before hitting the database', async () => {
    const res = await request(app).post('/api/admin/reviewers/proposals/not-an-id/accept');

    expect(res.status).toBe(400);
    expect(ValidatorApplication.findById).not.toHaveBeenCalled();
  });

  test('also answers on the validator-applications accept alias', async () => {
    ValidatorApplication.findById.mockResolvedValue(fakeProposal());

    const res = await request(app)
      .post(`/api/admin/validators/applications/${VALID_ID}/accept`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.accepted).toBe(true);
  });
});
