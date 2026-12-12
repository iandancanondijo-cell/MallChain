const express = require('express');
const request = require('supertest');

jest.mock('../middleware/auth', () => ({
  requireAuth: (req, res, next) => {
    req.user = { _id: 'user-1' };
    next();
  },
}));
jest.mock('../middleware/requireKyc', () => ({
  requireVerifiedKyc: () => (req, res, next) => next(),
}));
jest.mock('bcryptjs', () => ({ compare: jest.fn(), hash: jest.fn() }));
jest.mock('../models/PinAttempt', () => ({
  isLocked: jest.fn(),
  recordFailedAttempt: jest.fn(),
  resetAttempts: jest.fn(),
  findOne: jest.fn(),
}));
jest.mock('../models/user', () => ({
  findById: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../models/WalletProtectionOperation', () => ({
  create: jest.fn(),
  findOne: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../services/auditLogService', () => ({
  logAuditEvent: jest.fn().mockResolvedValue(null),
}));
jest.mock('../utils/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));

const bcrypt = require('bcryptjs');
const PinAttempt = require('../models/PinAttempt');
const User = require('../models/user');
const Operation = require('../models/WalletProtectionOperation');
const { logAuditEvent } = require('../services/auditLogService');

const OLD_PIN_HASH = `$2b$10$${'a'.repeat(53)}`;
const OLD_CIPHER_HASH = `$2b$10$${'b'.repeat(53)}`;
const NEW_HASH = `$2b$10$${'c'.repeat(53)}`;
const KEY = 'rotation-request-0001';

let userDoc;
let operations;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function matches(filter, doc) {
  if (filter._id && filter._id !== doc._id) return false;
  for (const [path, expected] of Object.entries(filter)) {
    if (path === '_id') continue;
    const actual = path.split('.').reduce((value, part) => value && value[part], doc);
    if (expected && typeof expected === 'object' && '$in' in expected) {
      if (!expected.$in.some((candidate) => candidate === actual || (candidate === null && actual == null))) return false;
    } else if (expected === null) {
      if (actual != null) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

function app() {
  const e = express();
  e.use(express.json());
  e.use('/api/wallet/pin', require('../routes/walletPin'));
  return e;
}

function rotation(overrides = {}) {
  return {
    currentSecret: '483920',
    currentMethod: 'pin',
    newMethod: 'cipher',
    newPinHash: NEW_HASH,
    expectedVersion: 2,
    idempotencyKey: KEY,
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  operations = new Map();
  userDoc = {
    _id: 'user-1',
    wallet: {
      pinHash: OLD_PIN_HASH,
      cipherHash: OLD_CIPHER_HASH,
      activeMethod: 'pin',
      protectionVersion: 2,
    },
  };

  User.findById.mockImplementation(() => ({
    select: () => ({ lean: async () => clone(userDoc) }),
  }));
  User.findOneAndUpdate.mockImplementation((filter, update) => ({
    select: async () => {
      if (!matches(filter, userDoc)) return null;
      for (const [path, value] of Object.entries(update.$set || {})) {
        const parts = path.split('.');
        const last = parts.pop();
        const target = parts.reduce((obj, part) => {
          obj[part] = obj[part] || {};
          return obj[part];
        }, userDoc);
        target[last] = value;
      }
      for (const path of Object.keys(update.$unset || {})) {
        const parts = path.split('.');
        const last = parts.pop();
        const target = parts.reduce((obj, part) => (obj && obj[part]) || {}, userDoc);
        delete target[last];
      }
      return clone(userDoc);
    },
  }));

  Operation.create.mockImplementation(async (doc) => {
    if (operations.has(doc.key)) {
      const error = new Error('duplicate key');
      error.code = 11000;
      throw error;
    }
    const operation = { _id: `op-${operations.size + 1}`, ...clone(doc) };
    operations.set(doc.key, operation);
    return operation;
  });
  Operation.findOne.mockImplementation((filter) => ({
    lean: async () => clone(operations.get(filter.key) || null),
  }));
  Operation.updateOne.mockImplementation(async (filter, update) => {
    const operation = operations.get(filter.key) || [...operations.values()].find((entry) => entry._id === filter._id);
    if (operation) Object.assign(operation, clone(update.$set));
    return { modifiedCount: operation ? 1 : 0 };
  });

  PinAttempt.isLocked.mockResolvedValue(false);
  PinAttempt.recordFailedAttempt.mockResolvedValue({ attempts: 1, locked: false, remainingSeconds: 0 });
  PinAttempt.resetAttempts.mockResolvedValue();
});

describe('wallet protection rotation protocol', () => {
  test('rejects a rotation without current-secret proof before comparing or writing', async () => {
    const res = await request(app())
      .post('/api/wallet/pin/rotate')
      .send(rotation({ currentSecret: '' }));

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_secret_format');
    expect(bcrypt.compare).not.toHaveBeenCalled();
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('a wrong current secret costs one strike and never changes the credential', async () => {
    bcrypt.compare.mockResolvedValue(false);

    const res = await request(app())
      .post('/api/wallet/pin/rotate')
      .send(rotation());

    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ code: 'invalid_secret', attemptsRemaining: 2, locked: false });
    expect(PinAttempt.recordFailedAttempt).toHaveBeenCalledWith('user-1');
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'wallet.protection.rotate',
      outcome: 'failure',
      details: expect.objectContaining({ currentMethod: 'pin', newMethod: 'cipher' }),
    }), expect.anything());
  });

  test('a valid proof rotates atomically, retains the other method, and advances the version', async () => {
    bcrypt.compare.mockResolvedValue(true);

    const res = await request(app())
      .post('/api/wallet/pin/rotate')
      .send(rotation());

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      hasPinSet: true,
      hasCipherSet: true,
      methods: ['pin', 'cipher'],
      activeMethod: 'cipher',
      protectionVersion: 3,
    });
    expect(bcrypt.compare).toHaveBeenCalledWith('483920', OLD_PIN_HASH);
    expect(User.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: 'user-1',
        'wallet.protectionVersion': 2,
        'wallet.pinHash': OLD_PIN_HASH,
      }),
      expect.objectContaining({
        $set: expect.objectContaining({
          'wallet.cipherHash': NEW_HASH,
          'wallet.activeMethod': 'cipher',
          'wallet.protectionVersion': 3,
        }),
      }),
      { new: true },
    );
    expect(PinAttempt.resetAttempts).toHaveBeenCalledWith('user-1');
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'wallet.protection.rotate',
      outcome: 'success',
      details: expect.objectContaining({ previousVersion: 2, newVersion: 3 }),
    }), expect.anything());
  });

  test('a stale version is a conflict and no secret is compared', async () => {
    const res = await request(app())
      .post('/api/wallet/pin/rotate')
      .send(rotation({ expectedVersion: 1 }));

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'version_conflict', protectionVersion: 2 });
    expect(bcrypt.compare).not.toHaveBeenCalled();
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('a lost compare-and-swap race is reported instead of overwriting the newer credential', async () => {
    bcrypt.compare.mockResolvedValue(true);
    User.findOneAndUpdate.mockReturnValue({ select: async () => null });

    const res = await request(app())
      .post('/api/wallet/pin/rotate')
      .send(rotation());

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('version_conflict');
  });

  test('retrying the same request replays the result without a second comparison or write', async () => {
    bcrypt.compare.mockResolvedValue(true);
    const server = app();

    const first = await request(server).post('/api/wallet/pin/rotate').send(rotation());
    const second = await request(server).post('/api/wallet/pin/rotate').send(rotation());

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ idempotent: true, protectionVersion: 3, activeMethod: 'cipher' });
    expect(bcrypt.compare).toHaveBeenCalledTimes(1);
    expect(User.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  test('the same idempotency key cannot authorize a different request', async () => {
    bcrypt.compare.mockResolvedValue(true);
    const server = app();
    await request(server).post('/api/wallet/pin/rotate').send(rotation());

    const res = await request(server)
      .post('/api/wallet/pin/rotate')
      .send(rotation({ newMethod: 'pin', newPinHash: `$2b$10$${'d'.repeat(53)}` }));

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('idempotency_conflict');
    expect(bcrypt.compare).toHaveBeenCalledTimes(1);
    expect(User.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  test('initial enrollment cannot overwrite an existing credential', async () => {
    const res = await request(app())
      .post('/api/wallet/pin/set-pin')
      .send({ pinHash: NEW_HASH, method: 'pin', expectedVersion: 0, idempotencyKey: KEY });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('protection_already_configured');
    // A rejected enrollment must not carry ok:true — that is what made the
    // client treat a 409 as success and skip its rollback.
    expect(res.body.ok).toBe(false);
    expect(User.findOneAndUpdate).not.toHaveBeenCalled();
  });

  test('initial enrollment replaces a legacy version-0 record instead of 409', async () => {
    // The pre-versioning set-pin wrote an unconditional hash with no version and
    // no method, and it may not match anything the owner can type. Enrollment
    // must be able to overwrite it rather than dead-end at "already configured".
    userDoc.wallet = { pinHash: OLD_PIN_HASH, protectionVersion: 0 };

    const res = await request(app())
      .post('/api/wallet/pin/set-pin')
      .send({ pinHash: NEW_HASH, method: 'cipher', expectedVersion: 0, idempotencyKey: KEY });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, hasCipherSet: true, hasPinSet: true, activeMethod: 'cipher', protectionVersion: 1 });
    expect(User.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        'wallet.protectionVersion': { $in: [0, null] },
        'wallet.pinHash': OLD_PIN_HASH,
        'wallet.cipherHash': null,
      }),
      expect.objectContaining({
        $set: expect.objectContaining({ 'wallet.cipherHash': NEW_HASH, 'wallet.protectionVersion': 1 }),
        $unset: expect.objectContaining({ 'wallet.pinHash': '' }),
      }),
      { new: true },
    );
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'wallet.protection.enroll',
      details: expect.objectContaining({ replacedLegacy: true }),
    }), expect.anything());
  });

  test('a keyless recovery re-enrollment replaces a versioned record and resets to version one', async () => {
    // A device that re-imports the recovery phrase has no local method to prove,
    // so it cannot rotate. Without recoveryEnrollment the account is stuck at
    // 409 protection_already_configured forever. The owner already holds the
    // phrase; replacing the throttle-only server hash grants no fund access.
    const res = await request(app())
      .post('/api/wallet/pin/set-pin')
      .send({ pinHash: NEW_HASH, method: 'cipher', expectedVersion: 0, recoveryEnrollment: true, idempotencyKey: KEY });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      hasCipherSet: true,
      hasPinSet: true,
      methods: ['cipher'],
      activeMethod: 'cipher',
      protectionVersion: 1,
    });
    expect(User.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        // A versioned recovery binds to the exact version it read, not 0.
        'wallet.protectionVersion': 2,
        'wallet.pinHash': OLD_PIN_HASH,
        'wallet.cipherHash': OLD_CIPHER_HASH,
      }),
      expect.objectContaining({
        $set: expect.objectContaining({ 'wallet.cipherHash': NEW_HASH, 'wallet.protectionVersion': 1 }),
        $unset: expect.objectContaining({ 'wallet.pinHash': '' }),
      }),
      { new: true },
    );
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'wallet.protection.recover',
      details: expect.objectContaining({ recovery: true, previousVersion: 2, newVersion: 1 }),
    }), expect.anything());
  });

  test('recovery re-enrollment still yields to a concurrent version change', async () => {
    // Bind the CAS to the read version: if another writer advanced it before the
    // replace lands, recovery must report a conflict instead of clobbering.
    User.findOneAndUpdate.mockReturnValue({ select: async () => null });

    const res = await request(app())
      .post('/api/wallet/pin/set-pin')
      .send({ pinHash: NEW_HASH, method: 'cipher', expectedVersion: 0, recoveryEnrollment: true, idempotencyKey: KEY });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('protection_already_configured');
  });

  test('initial enrollment is atomic and starts at protection version one', async () => {
    userDoc.wallet = { protectionVersion: 0 };

    const res = await request(app())
      .post('/api/wallet/pin/set-pin')
      .send({ pinHash: NEW_HASH, method: 'pin', expectedVersion: 0, idempotencyKey: KEY });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ hasPinSet: true, hasCipherSet: false, activeMethod: 'pin', protectionVersion: 1 });
    expect(User.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ 'wallet.protectionVersion': { $in: [0, null] }, 'wallet.pinHash': null, 'wallet.cipherHash': null }),
      expect.objectContaining({ $set: expect.objectContaining({ 'wallet.pinHash': NEW_HASH, 'wallet.protectionVersion': 1 }) }),
      { new: true },
    );
  });

  test('verification can target the cipher hash without comparing the PIN hash', async () => {
    bcrypt.compare.mockResolvedValue(true);

    const res = await request(app())
      .post('/api/wallet/pin/verify-pin')
      .send({ pin: 'riverstone19', method: 'cipher' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ valid: true, method: 'cipher', hasPinSet: true, hasCipherSet: true });
    expect(bcrypt.compare).toHaveBeenCalledTimes(1);
    expect(bcrypt.compare).toHaveBeenCalledWith('riverstone19', OLD_CIPHER_HASH);
  });

  test('rotation proves a legacy hash that sits in the other slot', async () => {
    // Legacy record: a cipher's hash ended up in pinHash. A client reading that
    // mislabel calls rotate with currentMethod:'cipher' — the slot it expects
    // the hash in, which is empty here. The proof must fall back to the slot
    // that actually holds it instead of answering no_secret_set.
    userDoc.wallet = { pinHash: OLD_CIPHER_HASH, protectionVersion: 0 };
    bcrypt.compare.mockResolvedValue(true);

    const res = await request(app())
      .post('/api/wallet/pin/rotate')
      .send(rotation({ currentSecret: 'riverstone19', currentMethod: 'cipher', newMethod: 'cipher', expectedVersion: 0 }));

    expect(res.status).toBe(200);
    expect(bcrypt.compare).toHaveBeenCalledWith('riverstone19', OLD_CIPHER_HASH);
    expect(User.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ 'wallet.protectionVersion': 0, 'wallet.pinHash': OLD_CIPHER_HASH }),
      expect.objectContaining({
        $set: expect.objectContaining({ 'wallet.cipherHash': NEW_HASH, 'wallet.activeMethod': 'cipher', 'wallet.protectionVersion': 1 }),
        $unset: expect.objectContaining({ 'wallet.pinHash': '' }),
      }),
      { new: true },
    );
    expect(res.body).toMatchObject({ ok: true, activeMethod: 'cipher', protectionVersion: 1 });
  });

  test('a legacy cipher is not rejected for its shape when the claimed method is pin', async () => {
    // Repro of the "correct cipher, rejected" case: the client labels the proof
    // 'pin' because that is where the legacy hash lives, but the secret is a
    // cipher. A per-method shape check would 400 here; the compare must decide.
    userDoc.wallet = { pinHash: OLD_CIPHER_HASH, protectionVersion: 0 };
    bcrypt.compare.mockResolvedValue(true);

    const res = await request(app())
      .post('/api/wallet/pin/rotate')
      .send(rotation({ currentSecret: 'riverstone19', currentMethod: 'pin', newMethod: 'cipher', expectedVersion: 0 }));

    expect(res.status).toBe(200);
    expect(bcrypt.compare).toHaveBeenCalledWith('riverstone19', OLD_CIPHER_HASH);
  });
});
