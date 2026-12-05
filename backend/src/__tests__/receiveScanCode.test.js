/**
 * The single-use receive QR: mint → scan → claim, and everything that must
 * refuse after that.
 *
 * The contract this pins is the receiver's ask: one code handed to one payer.
 * The subtleties that make it usable rather than merely strict:
 *  - the sender who already spent it may re-claim (a reload of the send page
 *    must not lock them out of their own payment);
 *  - a different account is refused — that is the whole point;
 *  - expiry and cancellation refuse everyone, including the original scanner;
 *  - minting a new code, creating or cancelling a receive session all retire
 *    the previous one, so a stale screenshot cannot keep working in parallel.
 *
 * Runs against a real in-memory MongoDB: the atomicity of the claim (two
 * senders, one winner) is a database property and a mocked model would just
 * be testing the mocks.
 */
const request = require('supertest');
const express = require('express');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const os = require('os');

jest.mock('../middleware/requireAuth', () => {
  const { Types } = require('mongoose');
  let current = { _id: new Types.ObjectId().toHexString() };
  // Identity rides on a test header so two overlapping requests can act as two
  // different accounts — a shared module-level `current` would make both sides
  // of the concurrency race the same sender.
  const middleware = () => (req, _res, next) => {
    req.user = { _id: req.headers['x-test-user'] || current._id };
    next();
  };
  middleware.__setUser = (id) => { current = { _id: id }; };
  return middleware;
});
jest.mock('../utils/fieldEncryption', () => ({
  decryptField: (value) => value || null,
  encryptField: (value) => value,
}));
jest.mock('../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

const requireAuth = require('../middleware/requireAuth');
const ReceiveScanCode = require('../models/receiveScanCode');
const ReceiveIntent = require('../models/receiveIntent');
const receiveRoutes = require('../routes/receive');

const ADDRESS = 'mall1p9f39uylkjv956xeltkdtsel5y6xu36xh2m6qg';
const RECEIVER = new mongoose.Types.ObjectId().toHexString();
const SENDER_A = new mongoose.Types.ObjectId().toHexString();
const SENDER_B = new mongoose.Types.ObjectId().toHexString();

let mongod;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/receive', receiveRoutes);
  return app;
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 60000 } });
  await mongoose.connect(mongod.getUri(), { runtimeAdapters: { os } });
}, 90000);

afterAll(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
}, 30000);

beforeEach(async () => {
  jest.clearAllMocks();
  requireAuth.__setUser(RECEIVER);
  await Promise.all([ReceiveScanCode.deleteMany({}), ReceiveIntent.deleteMany({})]);
});

async function mint(overrides = {}) {
  const res = await request(buildApp()).post('/api/receive/code')
    .send({ walletAddress: ADDRESS, ...overrides });
  expect(res.status).toBe(201);
  return res.body.code;
}

describe('POST /api/receive/code — minting', () => {
  test('issues a spendable token carrying the stated amount', async () => {
    const code = await mint({ amountMlcns: 42.5 });
    expect(code.token).toMatch(/^[0-9a-f]{24}$/);
    expect(code.walletAddress).toBe(ADDRESS);
    expect(code.amountMlcns).toBe(42.5);
    expect(code.status).toBe('active');
    expect(code.claimedBy).toBeUndefined();
  });

  test('minting again retires the previous code — one live code per address', async () => {
    const first = await mint();
    const second = await mint();

    const gone = await ReceiveScanCode.findOne({ token: first.token }).lean();
    const live = await ReceiveScanCode.findActiveForAddress(ADDRESS);
    expect(gone.status).toBe('cancelled');
    expect(live.token).toBe(second.token);
  });
});

describe('POST /api/receive/code/claim — spending', () => {
  test('the first scan spends it and binds it to the scanning account', async () => {
    const code = await mint({ amountMlcns: 10 });
    requireAuth.__setUser(SENDER_A);

    const res = await request(buildApp()).post('/api/receive/code/claim').send({ token: code.token });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, replay: false, walletAddress: ADDRESS, amountMlcns: 10 });

    const doc = await ReceiveScanCode.findOne({ token: code.token }).lean();
    expect(doc.status).toBe('spent');
    expect(doc.claimedBy).toBe(SENDER_A);
  });

  test('the same sender reloading the send page re-claims their own code', async () => {
    const code = await mint();
    requireAuth.__setUser(SENDER_A);
    await request(buildApp()).post('/api/receive/code/claim').send({ token: code.token });

    const res = await request(buildApp()).post('/api/receive/code/claim').send({ token: code.token });
    expect(res.status).toBe(200);
    expect(res.body.replay).toBe(true);
  });

  test('a different account is refused once it has been scanned', async () => {
    const code = await mint();
    requireAuth.__setUser(SENDER_A);
    await request(buildApp()).post('/api/receive/code/claim').send({ token: code.token });

    requireAuth.__setUser(SENDER_B);
    const res = await request(buildApp()).post('/api/receive/code/claim').send({ token: code.token });
    expect(res.status).toBe(410);
    expect(res.body.code).toBe('scan_code_spent');
    expect(res.body.error).toBe('scan_code_spent');
    expect(res.body.message).toMatch(/already been used/i);
    expect(res.body.spentAt).toBeTruthy();
  });

  test('two accounts claiming at the same instant cannot both win', async () => {
    const code = await mint();

    const [a, b] = await Promise.all([
      request(buildApp()).post('/api/receive/code/claim').set('x-test-user', SENDER_A).send({ token: code.token }),
      request(buildApp()).post('/api/receive/code/claim').set('x-test-user', SENDER_B).send({ token: code.token }),
    ]);

    const outcomes = [a.status, b.status].sort();
    expect(outcomes).toEqual([200, 410]);
  });

  test('an expired code refuses fresh claims and the original scanner replaying', async () => {
    const code = await mint({ ttlMinutes: 5 });
    await ReceiveScanCode.updateOne({ token: code.token }, { $set: { expiresAt: new Date(Date.now() - 1000) } });

    requireAuth.__setUser(SENDER_A);
    const fresh = await request(buildApp()).post('/api/receive/code/claim').send({ token: code.token });
    expect(fresh.status).toBe(410);
    expect(fresh.body.code).toBe('scan_code_expired');

    await ReceiveScanCode.updateOne(
      { token: code.token },
      { $set: { status: 'spent', claimedBy: SENDER_A, claimedAt: new Date(Date.now() - 1000) } },
    );
    const replay = await request(buildApp()).post('/api/receive/code/claim').send({ token: code.token });
    expect(replay.status).toBe(410);
    expect(replay.body.code).toBe('scan_code_expired');
  });

  test('a token that never existed gets the same refusal as a spent one', async () => {
    requireAuth.__setUser(SENDER_A);
    const res = await request(buildApp()).post('/api/receive/code/claim').send({ token: '0'.repeat(24) });
    expect(res.status).toBe(410);
    expect(res.body.code).toBe('scan_code_unknown');
  });

  test('a malformed token is a validation error, not a 410', async () => {
    requireAuth.__setUser(SENDER_A);
    const res = await request(buildApp()).post('/api/receive/code/claim').send({ token: 'zzz' });
    expect(res.status).toBe(400);
  });
});

describe('session view and lifecycle retirement', () => {
  test('the receiver sees the live code, then the spent one once it has been used', async () => {
    const code = await mint();

    const live = await request(buildApp()).get(`/api/receive/session/${ADDRESS}`);
    expect(live.body.code.token).toBe(code.token);
    expect(live.body.codeSpent).toBeNull();
    // The receiver learns when, not who.
    expect(live.body.code.claimedBy).toBeUndefined();

    requireAuth.__setUser(SENDER_A);
    await request(buildApp()).post('/api/receive/code/claim').send({ token: code.token });

    const after = await request(buildApp()).get(`/api/receive/session/${ADDRESS}`);
    expect(after.body.code).toBeNull();
    expect(after.body.codeSpent.token).toBe(code.token);
    expect(after.body.codeSpent.claimedAt).toBeTruthy();
    expect(after.body.codeSpent.claimedBy).toBeUndefined();
  });

  test('activating a stated-amount session retires the old code with its old amount', async () => {
    const code = await mint({ amountMlcns: 5 });

    const res = await request(buildApp()).post('/api/receive/intent')
      .send({ walletAddress: ADDRESS, amountMlcns: 7.5 });
    expect(res.status).toBe(201);

    const session = await request(buildApp()).get(`/api/receive/session/${ADDRESS}`);
    expect(session.body.active.amountMlcns).toBe(7.5);
    expect(session.body.code).toBeNull();

    requireAuth.__setUser(SENDER_B);
    const claim = await request(buildApp()).post('/api/receive/code/claim').send({ token: code.token });
    expect(claim.status).toBe(410);
    expect(claim.body.code).toBe('scan_code_cancelled');
  });

  test('cancelling the receive session kills the QR code too', async () => {
    const code = await mint();

    const cancelled = await request(buildApp()).post('/api/receive/intent/cancel')
      .send({ walletAddress: ADDRESS });
    expect(cancelled.status).toBe(200);

    const session = await request(buildApp()).get(`/api/receive/session/${ADDRESS}`);
    expect(session.body.code).toBeNull();

    requireAuth.__setUser(SENDER_A);
    const claim = await request(buildApp()).post('/api/receive/code/claim').send({ token: code.token });
    expect(claim.status).toBe(410);
    expect(claim.body.code).toBe('scan_code_cancelled');
  });
});
