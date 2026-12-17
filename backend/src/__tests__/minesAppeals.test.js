const request = require('supertest');
const express = require('express');
const jwt = require('jsonwebtoken');

jest.mock('../models/user', () => ({
  findById: jest.fn(),
  find: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndUpdate: jest.fn(),
  decryptUserPii: jest.fn((user) => user ?? {}),
}));
jest.mock('../models/TaskSubmission', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  create: jest.fn(),
  aggregate: jest.fn(),
}));
jest.mock('../models/Campaign', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  create: jest.fn(),
}));
jest.mock('../models/CampaignOpen', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn(),
  countDocuments: jest.fn(),
}));
jest.mock('../models/WalletTransaction', () => ({ find: jest.fn(), create: jest.fn() }));
jest.mock('../models/IdempotencyKey', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  create: jest.fn(),
}));
jest.mock('../services/minesReviewService', () => ({
  autoAssignReviewers: jest.fn(),
  checkAndResolve: jest.fn(),
}));
jest.mock('../services/mallpointsService', () => ({
  syncMallPointAccount: jest.fn().mockResolvedValue(undefined),
  requireWalletAddress: jest.fn(),
}));
jest.mock('../services/notify', () => ({ notify: jest.fn(), notifyUser: jest.fn() }));
jest.mock('../services/activityEvents', () => {
  const actual = jest.requireActual('../services/activityEvents');
  return {
    ...actual,
    emitProofSubmitted: jest.fn().mockResolvedValue(undefined),
    emitProofApproved: jest.fn().mockResolvedValue(undefined),
    emitProofRejected: jest.fn().mockResolvedValue(undefined),
    emitMlptsEarned: jest.fn().mockResolvedValue(undefined),
    emitNewLogin: jest.fn().mockResolvedValue(undefined),
    emitAccountCreated: jest.fn().mockResolvedValue(undefined),
  };
});
jest.mock('../services/auditChainService', () => ({
  appendAuditEvent: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/sessionRegistry', () => ({
  touch: jest.fn(),
  recordIssuedSession: jest.fn(),
  recordFailedLoginAttempt: jest.fn(),
  endSessionByJti: jest.fn(),
  endOtherSessions: jest.fn(),
  endAllSessions: jest.fn(),
}));
jest.mock('../middleware/authCache', () => ({
  getCachedUser: jest.fn().mockResolvedValue(null),
  setCachedUser: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../middleware/tokenDenylist', () => ({
  isRevoked: jest.fn().mockResolvedValue(false),
}));
jest.mock('../utils/activityTracker', () => ({ markActiveToday: jest.fn() }));

jest.mock('mongoose', () => {
  const actual = jest.requireActual('mongoose');
  return {
    ...actual,
    startSession: jest.fn().mockResolvedValue({
      withTransaction: async (fn) => fn(),
      endSession: jest.fn(),
    }),
  };
});

const User = require('../models/user');
const TaskSubmission = require('../models/TaskSubmission');
const Campaign = require('../models/Campaign');
const IdempotencyKey = require('../models/IdempotencyKey');
const WalletTransaction = require('../models/WalletTransaction');
const { notify } = require('../services/notify');
const { requireWalletAddress } = require('../services/mallpointsService');
const minesRouter = require('../routes/mines');

const SUB_ID = '64b7f0c2a1b2c3d4e5f6a7b8';

function chain(value) {
  const node = {
    select: jest.fn(() => node),
    session: jest.fn(() => node),
    sort: jest.fn(() => node),
    limit: jest.fn(() => node),
    lean: jest.fn().mockResolvedValue(value),
    then: (onFulfilled, onRejected) => Promise.resolve(value).then(onFulfilled, onRejected),
    catch: (onRejected) => Promise.resolve(value).catch(onRejected),
  };
  return node;
}

function authHeader(userId = 'miner-1') {
  return { Authorization: `Bearer ${jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '1h' })}` };
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/mines', minesRouter);
  return app;
}

describe('Mines appeal flow', () => {
  let app;

  beforeAll(() => { app = buildApp(); });

  beforeEach(() => {
    jest.clearAllMocks();
    // Miner auth (requireAuth) reads the user document.
    User.findById.mockImplementation(() => chain({
      _id: 'miner-1', role: 'user', banned: false, kycLevel: 2,
    }));
    IdempotencyKey.findOne.mockImplementation(() => chain(null));
    IdempotencyKey.findOneAndUpdate.mockResolvedValue({});
    IdempotencyKey.create.mockResolvedValue({});
  });

  test('reopens a rejected submission to the admin queue and records the appeal', async () => {
    TaskSubmission.findOne.mockImplementation(() => chain({
      _id: SUB_ID,
      miner_id: 'miner-1',
      status: 'rejected',
      rejection_note: 'proof unclear',
      completed_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
      appeal: null,
    }));
    const updated = {
      _id: SUB_ID, miner_id: 'miner-1', status: 'manual_review', assignment_status: 'admin_review',
      appeal: { status: 'open', reason: 'The screenshot matches the task link' },
    };
    TaskSubmission.findOneAndUpdate.mockImplementation(() => chain(updated));

    const res = await request(app)
      .post(`/api/mines/submissions/${SUB_ID}/appeal`)
      .set(authHeader('miner-1'))
      .send({ reason: 'The screenshot matches the task link' });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const [filter, update] = TaskSubmission.findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ _id: SUB_ID, miner_id: 'miner-1', status: 'rejected', appeal: null });
    expect(update.$set).toEqual(expect.objectContaining({
      status: 'manual_review',
      assignment_status: 'admin_review',
      appeal: expect.objectContaining({
        status: 'open',
        reason: 'The screenshot matches the task link',
      }),
    }));
    expect(notify).toHaveBeenCalledWith('miner-1', expect.objectContaining({ kind: 'mines', title: 'Appeal submitted' }));
  });

  test('refuses an appeal on a submission that was not rejected', async () => {
    TaskSubmission.findOne.mockImplementation(() => chain({
      _id: SUB_ID, miner_id: 'miner-1', status: 'manual_review', appeal: null,
    }));

    const res = await request(app)
      .post(`/api/mines/submissions/${SUB_ID}/appeal`)
      .set(authHeader('miner-1'))
      .send({ reason: 'Please take another look at this task' });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/only rejected submissions/);
    expect(TaskSubmission.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('allows only one appeal per rejection', async () => {
    TaskSubmission.findOne.mockImplementation(() => chain({
      _id: SUB_ID,
      miner_id: 'miner-1',
      status: 'rejected',
      completed_at: new Date().toISOString(),
      appeal: { status: 'open', reason: 'first appeal' },
    }));

    const res = await request(app)
      .post(`/api/mines/submissions/${SUB_ID}/appeal`)
      .set(authHeader('miner-1'))
      .send({ reason: 'Trying to appeal a second time' });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already been appealed/);
  });

  test('validates the appeal reason length', async () => {
    const res = await request(app)
      .post(`/api/mines/submissions/${SUB_ID}/appeal`)
      .set(authHeader('miner-1'))
      .send({ reason: 'too short' });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/at least 10 characters/);
    expect(TaskSubmission.findOne).not.toHaveBeenCalled();
  });

  test('refuses an appeal filed after the window has closed', async () => {
    TaskSubmission.findOne.mockImplementation(() => chain({
      _id: SUB_ID,
      miner_id: 'miner-1',
      status: 'rejected',
      completed_at: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString(),
      appeal: null,
    }));

    const res = await request(app)
      .post(`/api/mines/submissions/${SUB_ID}/appeal`)
      .set(authHeader('miner-1'))
      .send({ reason: 'A late appeal that should be refused' });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/appeal window.*closed/);
    expect(TaskSubmission.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('hides another account\'s submission as not found', async () => {
    TaskSubmission.findOne.mockImplementation(() => chain(null));

    const res = await request(app)
      .post(`/api/mines/submissions/${SUB_ID}/appeal`)
      .set(authHeader('miner-1'))
      .send({ reason: 'Not my submission to appeal' });

    expect(res.status).toBe(404);
    const [filter] = TaskSubmission.findOne.mock.calls[0];
    expect(filter).toEqual({ _id: SUB_ID, miner_id: 'miner-1' });
  });

  test('an admin approval overturns an open appeal and pays the reward', async () => {
    const sub = {
      _id: SUB_ID,
      miner_id: 'miner-1',
      status: 'manual_review',
      assignment_status: 'admin_review',
      campaign_id: 'camp-1',
      reward_currency: 'MLPTS',
      appeal: { status: 'open', reason: 'screenshot matches' },
    };
    User.findById.mockImplementation(() => chain({
      _id: 'admin-1', role: 'admin', banned: false, walletAddress: 'mall1miner',
    }));
    TaskSubmission.findById.mockImplementation(() => chain(sub));
    TaskSubmission.findOneAndUpdate.mockImplementation(() => chain({ ...sub, status: 'auto_approved', assignment_status: 'approved' }));
    Campaign.findById.mockImplementation(() => chain(null));
    Campaign.findByIdAndUpdate.mockImplementation(() => chain({}));
    WalletTransaction.create.mockResolvedValue([{}]);
    User.findByIdAndUpdate.mockImplementation(() => chain({}));

    const res = await request(app)
      .post(`/api/mines/submissions/${SUB_ID}/approve`)
      .set(authHeader('admin-1'))
      .set('Idempotency-Key', 'appeal-approve-1')
      .send({ rewardAmount: 8 });

    expect(res.status).toBe(200);
    const [, update] = TaskSubmission.findOneAndUpdate.mock.calls[0];
    expect(update.$set).toEqual(expect.objectContaining({
      status: 'auto_approved',
      'appeal.status': 'overturned',
      'appeal.reviewedAt': expect.any(Date),
    }));
    expect(requireWalletAddress).toHaveBeenCalled();
    expect(WalletTransaction.create).toHaveBeenCalled();
  });

  test('an admin rejection upholds an open appeal', async () => {
    User.findById.mockImplementation(() => chain({
      _id: 'admin-1', role: 'admin', banned: false,
    }));
    TaskSubmission.findById.mockImplementation(() => chain({
      _id: SUB_ID, status: 'manual_review', appeal: { status: 'open', reason: 'screenshot matches' },
    }));
    TaskSubmission.findOneAndUpdate.mockImplementation(() => chain({
      _id: SUB_ID, miner_id: 'miner-1', status: 'rejected', appeal: { status: 'upheld' },
    }));

    const res = await request(app)
      .post(`/api/mines/submissions/${SUB_ID}/reject`)
      .set(authHeader('admin-1'))
      .send({ note: 'Appeal reviewed — proof does not match the task' });

    expect(res.status).toBe(200);
    const [, update] = TaskSubmission.findOneAndUpdate.mock.calls[0];
    expect(update.$set).toEqual(expect.objectContaining({
      status: 'rejected',
      assignment_status: 'rejected',
      'appeal.status': 'upheld',
      'appeal.decisionNote': 'Appeal reviewed — proof does not match the task',
    }));
  });
});
