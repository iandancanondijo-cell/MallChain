// Coverage for the Mines proof-image flow: POST /api/mines/upload (the
// submitter's screenshot) and GET /api/mines/proof/:ref (who may read it).
//
// The /proof route used to be owner-or-admin only, which 403'd the assigned
// staked reviewer — the exact person who has to look at the image before
// voting. These tests pin the new reviewer path plus the two things that must
// NOT regress: the auth gate and the basename-only path-traversal hardening.
const request = require('supertest');
const express = require('express');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');

jest.mock('../models/user', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  findOneAndUpdate: jest.fn(),
  // requireAuth throttles a lastSeenAt touch for superadmins; it is not part
  // of what these tests exercise, but the method has to exist or the
  // middleware throws on its way through.
  findByIdAndUpdate: jest.fn().mockResolvedValue({}),
}));
jest.mock('../models/TaskSubmission', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  findOne: jest.fn(),
}));
jest.mock('../models/Campaign', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  findByIdAndUpdate: jest.fn(),
}));
jest.mock('../models/WalletTransaction', () => ({ find: jest.fn(), create: jest.fn() }));
jest.mock('../services/minesReviewService', () => ({ autoAssignReviewers: jest.fn() }));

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

const User = require('../models/user');
const TaskSubmission = require('../models/TaskSubmission');
const { PROOFS_UPLOAD_DIR } = require('../middleware/upload');
const minesRouter = require('../routes/mines');

// 1x1 transparent PNG — a payload that satisfies the image/png mime allowlist.
const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64'
);

function authHeader(userId = 'miner-9') {
  const token = jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { Authorization: `Bearer ${token}` };
}

// requireAuth resolves the bearer's userId through User.findById; minesAuth
// then sets req.userId from `user._id.toString()`, which is also the filename
// prefix the proof routes check.
function asUser(userId, role = 'user') {
  User.findById.mockReturnValue({
    select: jest.fn().mockResolvedValue({ _id: userId, email: `${userId}@example.com`, role }),
  });
}

function writeProof(name) {
  const filePath = path.join(PROOFS_UPLOAD_DIR, name);
  fs.writeFileSync(filePath, PNG_BYTES);
  return filePath;
}

// The route resolves reviewer access through findOne(...).lean(), so the mock
// has to model that two-step chain, not just a bare resolved value.
function mockReviewerLookup(result) {
  TaskSubmission.findOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(result) });
}

describe('GET /api/mines/proof/:ref', () => {
  let app;
  const ref = 'miner-9-1700000000000-proof.png';
  let created;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/mines', minesRouter);
    created = writeProof(ref);
  });

  afterAll(() => {
    if (created && fs.existsSync(created)) fs.unlinkSync(created);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    asUser('miner-9');
  });

  test('requires authentication', async () => {
    const res = await request(app).get(`/api/mines/proof/${ref}`);
    expect(res.status).toBe(401);
    expect(TaskSubmission.findOne).not.toHaveBeenCalled();
  });

  test('lets the file owner read their own proof', async () => {
    const res = await request(app).get(`/api/mines/proof/${ref}`).set(authHeader('miner-9'));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/image\/png/);
    // The owner short-circuits — no reviewer lookup needed.
    expect(TaskSubmission.findOne).not.toHaveBeenCalled();
  });

  test('lets an assigned non-admin reviewer read another user\'s proof', async () => {
    asUser('reviewer-77');
    mockReviewerLookup({ _id: 'sub-1' });

    const res = await request(app).get(`/api/mines/proof/${ref}`).set(authHeader('reviewer-77'));

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/image\/png/);
    expect(TaskSubmission.findOne).toHaveBeenCalledWith({
      proof_url: ref,
      assigned_validators: { $in: ['reviewer-77'] },
      assignment_status: { $in: ['assigned', 'voting'] },
    });
  });

  test('rejects a logged-in user the proof was never assigned to', async () => {
    asUser('stranger-1');
    mockReviewerLookup(null);

    const res = await request(app).get(`/api/mines/proof/${ref}`).set(authHeader('stranger-1'));

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('forbidden');
  });

  test('fails closed when the reviewer lookup throws', async () => {
    asUser('reviewer-77');
    TaskSubmission.findOne.mockReturnValue({ lean: jest.fn().mockRejectedValue(new Error('db down')) });

    const res = await request(app).get(`/api/mines/proof/${ref}`).set(authHeader('reviewer-77'));

    expect(res.status).toBe(403);
  });

  test('admins still read any proof without a reviewer lookup', async () => {
    asUser('root-1', 'admin');

    const res = await request(app).get(`/api/mines/proof/${ref}`).set(authHeader('root-1'));

    expect(res.status).toBe(200);
    expect(TaskSubmission.findOne).not.toHaveBeenCalled();
  });

  test('404s an unknown ref before any authorization work', async () => {
    const res = await request(app).get('/api/mines/proof/deadbeef-1-nope.png').set(authHeader('miner-9'));
    expect(res.status).toBe(404);
    expect(TaskSubmission.findOne).not.toHaveBeenCalled();
  });

  test('serves only the basename — a traversal attempt cannot escape the proofs dir', async () => {
    // backend/package.json really exists one level up; path.basename() collapses
    // this ref to "package.json", which is not inside PROOFS_UPLOAD_DIR.
    asUser('root-1', 'superadmin');
    const res = await request(app).get(`/api/mines/proof/${encodeURIComponent('../../package.json')}`).set(authHeader('root-1'));
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/not found/);
  });
});

describe('POST /api/mines/upload', () => {
  let app;
  let uploadedRef = null;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/mines', minesRouter);
  });

  afterAll(() => {
    if (uploadedRef) {
      const p = path.join(PROOFS_UPLOAD_DIR, uploadedRef);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    asUser('miner-9');
  });

  test('writes the PNG and hands back the owner-prefixed documentRef', async () => {
    const res = await request(app)
      .post('/api/mines/upload')
      .set(authHeader('miner-9'))
      .attach('proof', PNG_BYTES, 'screenshot.png');

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const documentRef = res.body.data.documentRef;
    expect(documentRef).toMatch(/^miner-9-\d+-screenshot\.png$/);

    uploadedRef = documentRef;
    expect(fs.existsSync(path.join(PROOFS_UPLOAD_DIR, documentRef))).toBe(true);
  });

  test('refuses a non-image file — nothing lands on disk', async () => {
    const res = await request(app)
      .post('/api/mines/upload')
      .set(authHeader('miner-9'))
      .attach('proof', Buffer.from('not an image'), 'notes.txt');

    // multer's fileFilter rejects it before the storage engine writes the
    // file; the route itself never runs, so Express's default error handler
    // answers. What matters here is that it is an error and that no proof
    // file was created that a reviewer could later be served.
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body?.data?.documentRef).toBeUndefined();
    expect(fs.existsSync(path.join(PROOFS_UPLOAD_DIR, 'miner-9-notes.txt'))).toBe(false);
  });

  test('the uploaded ref is readable by the submitter through /proof/:ref', async () => {
    expect(uploadedRef).toBeTruthy();
    const res = await request(app).get(`/api/mines/proof/${uploadedRef}`).set(authHeader('miner-9'));
    expect(res.status).toBe(200);
  });
});
