// Regression guard for the Mines proof-notification field contract.
//
// The notification engine rejects (silently, apart from a warn log) any
// dispatch whose payload is missing a template's `required` fields. Mines used
// to emit mining.proof_submitted / mining.proof_rejected with camelCase keys
// ({submissionId, campaignId, taskType}), so submitters never learned that
// their image proof was received or rejected. Rather than re-asserting the
// payload shape by hand, these tests read the required fields straight out of
// the real catalogue: rename a field in mines.js without renaming it in the
// template and this suite fails.
const request = require('supertest');
const express = require('express');
const jwt = require('jsonwebtoken');

jest.mock('../services/activityEvents', () => {
  // Spread the real module so userSafeReason (the sanitizer the route calls)
  // is the production implementation, and stub only the two emitters whose
  // payloads are under test.
  const actual = jest.requireActual('../services/activityEvents');
  return {
    ...actual,
    emitProofSubmitted: jest.fn().mockResolvedValue({ success: true }),
    emitProofRejected: jest.fn().mockResolvedValue({ success: true }),
  };
});

jest.mock('../models/user', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findByIdAndUpdate: jest.fn().mockResolvedValue({}),
  decryptUserPii: jest.fn((u) => u),
}));jest.mock('../models/TaskSubmission', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  aggregate: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));
jest.mock('../models/Campaign', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  findByIdAndUpdate: jest.fn(),
}));
jest.mock('../models/WalletTransaction', () => ({ find: jest.fn(), create: jest.fn() }));
jest.mock('../models/MallPointAccount', () => ({ findOne: jest.fn(), create: jest.fn() }));
jest.mock('../services/minesReviewService', () => ({ autoAssignReviewers: jest.fn() }));
jest.mock('../services/mallpointsService', () => ({
  syncMallPointAccount: jest.fn().mockResolvedValue({}),
  requireWalletAddress: jest.fn((u) => u),
}));
// The tamper-evident audit chain writes to Mongo (and can anchor on-chain);
// these tests only care about the notification payload.
jest.mock('../services/auditChainService', () => ({ appendAuditEvent: jest.fn().mockResolvedValue({}) }));

jest.mock('../middleware/authCache', () => ({
  getCachedUser: jest.fn().mockResolvedValue(null),
  setCachedUser: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../middleware/tokenDenylist', () => ({ isRevoked: jest.fn().mockResolvedValue(false) }));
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
const activityEvents = require('../services/activityEvents');
const { templateByEvent } = require('../services/notificationCatalogue');
const minesRouter = require('../routes/mines');

function authHeader(userId = 'user-1') {
  const token = jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { Authorization: `Bearer ${token}` };
}

// Awaitable query stub that survives any chain the route uses:
// .select().lean(), .session().sort().lean(), .lean(), or a bare await.
function query(value) {
  const node = {
    select: jest.fn(() => node),
    session: jest.fn(() => node),
    sort: jest.fn(() => node),
    lean: jest.fn(() => node),
    then: (onFulfilled, onRejected) => Promise.resolve(value).then(onFulfilled, onRejected),
    catch: (onRejected) => Promise.resolve(value).catch(onRejected),
  };
  node.lean.mockResolvedValue(value);
  node.select.mockReturnValue(node);
  return node;
}

const CAMPAIGN = {
  _id: 'camp-1',
  title: 'Follow @mallchain on Instagram',
  status: 'active',
  platform: 'instagram',
  budget_remaining: 50,
  max_completions_per_user: 5,
  cooldown_seconds: 0,
  rate_per_task: 5,
  creator_id: 'creator-1',
};

function app_() {
  const app = express();
  app.use(express.json());
  app.use('/api/mines', minesRouter);
  return app;
}

/**
 * Every field the catalogue marks required for `eventType` must be present and
 * non-empty in the payload the route actually passed to the emitter.
 */
function expectPayloadSatisfiesCatalogue(eventType, emitted) {
  const template = templateByEvent.get(eventType);
  expect(template).toBeTruthy();
  expect(template.required.length).toBeGreaterThan(0);
  for (const field of template.required) {
    expect(emitted).toHaveProperty(field);
    expect(String(emitted[field] ?? '')).not.toBe('');
  }
}

describe('Mines proof notifications satisfy the catalogue contract', () => {
  let app;

  beforeAll(() => {
    app = app_();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    Campaign.findById.mockReturnValue(query(CAMPAIGN));
    TaskSubmission.find.mockReturnValue(query([]));
    TaskSubmission.aggregate.mockReturnValue(query([]));
  });

  test('POST /submissions emits mining.proof_submitted with campaign_name + submission_reference', async () => {
    // actor + campaign creator both resolve through User.findById; the creator
    // must look authorized or the route 400s before the emit.
    User.findById.mockImplementation((id) => query(
      String(id) === 'creator-1'
        ? { _id: 'creator-1', role: 'user', creator_level: 1, banned: false }
        : { _id: String(id), role: 'user', banned: false }
    ));
    TaskSubmission.create.mockResolvedValue([{ _id: 'sub-9', campaign_id: 'camp-1', task_type: 'follow' }]);

    const res = await request(app)
      .post('/api/mines/submissions')
      .set(authHeader())
      .send({ campaign_id: 'camp-1', proof_url: 'https://cdn.example.com/proof.png' });

    expect(res.status).toBe(200);
    expect(activityEvents.emitProofSubmitted).toHaveBeenCalledTimes(1);

    const [userId, payload] = activityEvents.emitProofSubmitted.mock.calls[0];
    expect(userId).toBe('user-1');
    expectPayloadSatisfiesCatalogue('mining.proof_submitted', payload);
    // The reference is what the submitter quotes when appealing, and the
    // campaign name is what the body renders — no generic placeholders.
    expect(payload.submission_reference).toBe('sub-9');
    expect(payload.campaign_name).toBe(CAMPAIGN.title);
  });

  test('POST /submissions/:id/reject emits mining.proof_rejected with a user-safe reason', async () => {
    User.findById.mockImplementation((id) => query({ _id: String(id), role: 'admin', banned: false }));
    // The reject route first guards with findById(...).select('status').lean(),
    // then settles the row with findOneAndUpdate(...).lean() — both must be
    // chainable stubs or the route 400s before it ever emits.
    TaskSubmission.findById.mockReturnValue(query({ _id: 'sub-9', status: 'pending' }));
    TaskSubmission.findOneAndUpdate.mockReturnValue(query({
      _id: 'sub-9',
      miner_id: 'miner-7',
      campaign_id: 'camp-1',
      status: 'rejected',
      rejection_note: 'screenshot <b>cropped</b> — could not read the handle',
    }));

    const res = await request(app)
      .post('/api/mines/submissions/sub-9/reject')
      .set(authHeader('admin-1'))
      .send({ note: 'screenshot <b>cropped</b> — could not read the handle' });

    expect(res.status).toBe(200);
    expect(activityEvents.emitProofRejected).toHaveBeenCalledTimes(1);

    const [userId, payload] = activityEvents.emitProofRejected.mock.calls[0];
    expect(userId).toBe('miner-7');
    expectPayloadSatisfiesCatalogue('mining.proof_rejected', payload);
    expect(payload.submission_reference).toBe('sub-9');
    expect(payload.campaign_name).toBe(CAMPAIGN.title);
    // admin free-text is sanitized before it reaches a user-facing template
    expect(payload.user_safe_reason).not.toMatch(/[<>]/);
  });

  test('POST /submissions/:id/reject still notifies with a reason when the admin note is empty', async () => {
    User.findById.mockImplementation((id) => query({ _id: String(id), role: 'admin', banned: false }));
    TaskSubmission.findById.mockReturnValue(query({ _id: 'sub-9', status: 'pending' }));
    TaskSubmission.findOneAndUpdate.mockReturnValue(query({
      _id: 'sub-9', miner_id: 'miner-7', campaign_id: 'camp-1', status: 'rejected',
    }));

    const res = await request(app)
      .post('/api/mines/submissions/sub-9/reject')
      .set(authHeader('admin-1'))
      .send({});

    expect(res.status).toBe(200);
    const [, payload] = activityEvents.emitProofRejected.mock.calls[0];
    expectPayloadSatisfiesCatalogue('mining.proof_rejected', payload);
    expect(payload.user_safe_reason).toBeTruthy();
  });
});
