// Regression coverage for the one rule the Mines money flow exists to honour:
// no account is paid Mallpoints until a review has actually settled the task.
//
// The three writers of a TaskSubmission are POST /submissions (creates it),
// PUT /submissions/:id (edits an open one) and the reviewer-vote system
// (minesReviewService.settle, the only path that pays a voter-resolved task).
// These tests pin the two things that keep the rule true:
//   1. filing or editing a submission never touches a balance, and the client
//      cannot choose the review status by putting it in the request body;
//   2. a settled decision is terminal — a later reject cannot relabel a paid
//      task (or leave assignment_status open so a stale vote pays it again).
const request = require('supertest');
const express = require('express');
const jwt = require('jsonwebtoken');

jest.mock('../models/user', () => ({
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndUpdate: jest.fn(),
  decryptUserPii: jest.fn((user) => user ?? {}),
}));
jest.mock('../models/TaskSubmission', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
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
jest.mock('../services/activityEvents', () => {
  // Keep the real module's helpers (userSafeReason — the reject route calls
  // it for the mining.proof_rejected payload) and stub only the emitters.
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
const { syncMallPointAccount, requireWalletAddress } = require('../services/mallpointsService');
const { autoAssignReviewers } = require('../services/minesReviewService');
const minesRouter = require('../routes/mines');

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

function authHeader(userId = 'user-1') {
  return { Authorization: `Bearer ${jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '1h' })}` };
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/mines', minesRouter);
  return app;
}

const ACTIVE_CAMPAIGN = {
  _id: 'camp-1',
  creator_id: 'creator-1',
  status: 'active',
  budget_remaining: 100,
  rate_per_task: 8,
  platform: 'x',
  max_completions_per_user: 1,
  cooldown_seconds: 0,
  content_link: null,
};

describe('POST /api/mines/submissions — filing proof is not a payout', () => {
  let app;

  beforeAll(() => { app = buildApp(); });

  beforeEach(() => {
    jest.clearAllMocks();
    User.findById.mockImplementation(() => chain({
      _id: 'user-1', role: 'user', banned: false, creator_level: 2, walletAddress: 'mall1creator',
    }));
    Campaign.findById.mockImplementation(() => chain(ACTIVE_CAMPAIGN));
    TaskSubmission.find.mockImplementation(() => chain([]));
    TaskSubmission.aggregate.mockImplementation(() => chain([]));
    const created = { _id: 'sub-1', campaign_id: 'camp-1', status: 'manual_review', assignment_status: 'none' };
    TaskSubmission.create.mockResolvedValue([created]);
    autoAssignReviewers.mockImplementation(async (row) => row);
  });

  test('creates the submission with no reward status and credits nothing', async () => {
    const res = await request(app)
      .post('/api/mines/submissions')
      .set(authHeader())
      .send({ campaign_id: 'camp-1', proof_url: 'https://example.com/proof.png' });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);

    // The model default is what puts the row in review; the request body is
    // filtered to submission fields, so a caller cannot pre-approve themselves
    // by sending status / reward_amount / assignment_status.
    const [createdDocs] = TaskSubmission.create.mock.calls[0];
    expect(createdDocs[0]).toEqual(expect.objectContaining({ campaign_id: 'camp-1', miner_id: 'user-1' }));
    expect(createdDocs[0]).not.toHaveProperty('status');
    expect(createdDocs[0]).not.toHaveProperty('reward_amount');
    expect(createdDocs[0]).not.toHaveProperty('assignment_status');

    // No money moved: no balance write, no ledger row, no MallPointAccount sync.
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(WalletTransaction.create).not.toHaveBeenCalled();
    expect(syncMallPointAccount).not.toHaveBeenCalled();
  });

  test('editing an open submission does not settle or pay it', async () => {
    TaskSubmission.findById.mockImplementation(() => chain({
      _id: 'sub-1', miner_id: 'user-1', status: 'manual_review', assignment_status: 'assigned',
    }));
    TaskSubmission.findByIdAndUpdate.mockImplementation(() => chain({ _id: 'sub-1', status: 'manual_review' }));

    const res = await request(app)
      .put('/api/mines/submissions/sub-1')
      .set(authHeader())
      .send({ description: 'updated note' });

    expect(res.status).toBe(200);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(WalletTransaction.create).not.toHaveBeenCalled();
    expect(syncMallPointAccount).not.toHaveBeenCalled();
  });
});

describe('settled decisions are terminal', () => {
  let app;

  beforeAll(() => { app = buildApp(); });

  beforeEach(() => {
    jest.clearAllMocks();
    // Admin caller + the miner the routes read inside their transactions.
    User.findById.mockImplementation(() => chain({
      _id: 'admin-1', role: 'admin', banned: false, walletAddress: 'mall1miner',
    }));
    IdempotencyKey.findOne.mockImplementation(() => chain(null));
    IdempotencyKey.findOneAndUpdate.mockResolvedValue({});
    IdempotencyKey.create.mockResolvedValue({});
    TaskSubmission.findOneAndUpdate.mockImplementation(() => chain(null));
  });

  test('rejecting an already-settled submission answers 409 and pays nothing', async () => {
    TaskSubmission.findById.mockImplementation(() => chain({ _id: 'sub-1', status: 'auto_approved' }));

    const res = await request(app)
      .post('/api/mines/submissions/sub-1/reject')
      .set(authHeader('admin-1'))
      .send({ note: 'late rejection attempt' });

    expect(res.status).toBe(409);
    expect(TaskSubmission.findOneAndUpdate).not.toHaveBeenCalled();
    expect(WalletTransaction.create).not.toHaveBeenCalled();
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  test('rejecting an open submission closes reviewer voting so it cannot be re-settled', async () => {
    TaskSubmission.findById.mockImplementation(() => chain({ _id: 'sub-1', status: 'manual_review' }));
    TaskSubmission.findOneAndUpdate.mockImplementation(() => chain({ _id: 'sub-1', miner_id: 'user-1', status: 'rejected' }));

    const res = await request(app)
      .post('/api/mines/submissions/sub-1/reject')
      .set(authHeader('admin-1'))
      .send({ note: 'proof is not the task' });

    expect(res.status).toBe(200);
    const [filter, update] = TaskSubmission.findOneAndUpdate.mock.calls[0];
    // The terminal-status filter is what makes "already settled" mean anything.
    expect(filter).toEqual({ _id: 'sub-1', status: { $nin: ['auto_approved', 'approved', 'rejected'] } });
    expect(update.$set).toEqual(expect.objectContaining({
      status: 'rejected',
      // Leaving this at 'assigned'/'voting' let checkAndResolve() -> settle()
      // flip the rejected row to auto_approved and pay it.
      assignment_status: 'rejected',
    }));
    expect(WalletTransaction.create).not.toHaveBeenCalled();
  });

  test('approving an already-settled submission answers 409 and pays nothing', async () => {
    TaskSubmission.findById.mockImplementation(() => chain({ _id: 'sub-1', miner_id: 'user-1', status: 'approved' }));

    const res = await request(app)
      .post('/api/mines/submissions/sub-1/approve')
      .set(authHeader('admin-1'))
      .set('Idempotency-Key', 'approve-settled-1')
      .send({ rewardAmount: 8 });

    expect(res.status).toBe(409);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(WalletTransaction.create).not.toHaveBeenCalled();
    expect(syncMallPointAccount).not.toHaveBeenCalled();
  });

  test('approving an open submission is the point where the reward is paid', async () => {
    const sub = { _id: 'sub-1', miner_id: 'user-1', status: 'manual_review', campaign_id: 'camp-1', reward_currency: 'MLPTS' };
    TaskSubmission.findById.mockImplementation(() => chain(sub));
    TaskSubmission.findOneAndUpdate.mockImplementation(() => chain({ ...sub, status: 'auto_approved', assignment_status: 'approved' }));
    Campaign.findByIdAndUpdate.mockImplementation(() => chain({}));
    WalletTransaction.create.mockResolvedValue([{}]);
    User.findByIdAndUpdate.mockImplementation(() => chain({}));

    const res = await request(app)
      .post('/api/mines/submissions/sub-1/approve')
      .set(authHeader('admin-1'))
      .set('Idempotency-Key', 'approve-open-1')
      .send({ rewardAmount: 8 });

    expect(res.status).toBe(200);
    expect(requireWalletAddress).toHaveBeenCalled();
    expect(WalletTransaction.create).toHaveBeenCalled();
    expect(User.findByIdAndUpdate).toHaveBeenCalledWith('user-1', { $inc: { mlpts_balance: 8 } });
    expect(syncMallPointAccount).toHaveBeenCalledWith('mall1miner', 8, expect.anything(), expect.objectContaining({ flow: 'mining_approval' }));
  });
});
