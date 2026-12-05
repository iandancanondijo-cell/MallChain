const request = require('supertest');
const express = require('express');
const crypto = require('crypto');

// In-memory Redis double: resetPassword deletes the sign-in cooldown after a
// successful reset, and the module is imported by authController at load time.
const mockRedisStore = new Map();
const mockRedisClient = {
  get: jest.fn(async (k) => (mockRedisStore.has(k) ? mockRedisStore.get(k) : null)),
  set: jest.fn(async (k, v) => { mockRedisStore.set(k, String(v)); return 'OK'; }),
  incr: jest.fn(async (k) => {
    const n = (Number(mockRedisStore.get(k)) || 0) + 1;
    mockRedisStore.set(k, String(n));
    return n;
  }),
  expire: jest.fn(async () => 1),
  del: jest.fn(async (k) => (mockRedisStore.delete(k) ? 1 : 0)),
  quit: jest.fn(async () => {}),
};
jest.mock('../mallwallet/queue/redis', () => () => mockRedisClient);

jest.mock('../services/activityEvents', () => ({
  emitNewLogin: jest.fn().mockResolvedValue(undefined),
  emitAccountCreated: jest.fn().mockResolvedValue(undefined),
}));

// A query object that supports the two shapes the controller uses:
//   await User.findOne(...).select('_id')            (reset lookup)
//   await User.findOne(...).select('_id email').lean()  (forgot lookup)
// and the challenge lookup's .select(...).sort(...).lean(). It is thenable so
// awaiting the query itself yields the document too.
function query(doc) {
  const q = {
    select: jest.fn(() => q),
    sort: jest.fn(() => q),
    lean: jest.fn(async () => doc),
    then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
  };
  return q;
}

const mockUserDoc = { _id: 'user-1', email: 'enc-email' };
jest.mock('../models/user', () => ({
  findOne: jest.fn(),
  updateOne: jest.fn(),
  decryptUserPii: jest.fn((u) => ({ email: u.email })),
}));

const mockVerificationDoc = {};
jest.mock('../models/emailVerification', () => ({
  findOne: jest.fn(),
  updateOne: jest.fn(),
  updateMany: jest.fn(),
  create: jest.fn(),
}));

const mockBrevo = { sendEmail: jest.fn() };
jest.mock('../services/brevoService', () => mockBrevo);

jest.mock('../middleware/tokenDenylist', () => ({
  revokeToken: jest.fn(),
  revokeAllUserTokens: jest.fn().mockResolvedValue(undefined),
  isRevoked: jest.fn().mockResolvedValue(false),
}));
jest.mock('../services/sessionRegistry', () => ({
  recordIssuedSession: jest.fn(),
  recordFailedLoginAttempt: jest.fn(),
  endSessionByJti: jest.fn(),
  endAllSessions: jest.fn().mockResolvedValue(1),
}));

jest.mock('bcryptjs', () => ({
  hash: jest.fn().mockResolvedValue('new-hashed-password'),
  compare: jest.fn(),
}));
jest.mock('jsonwebtoken', () => ({ sign: jest.fn(), verify: jest.fn() }));

process.env.JWT_SECRET = 'test-secret-key-at-least-32-characters-long!!!';

const User = require('../models/user');
const EmailVerification = require('../models/emailVerification');
const brevoService = require('../services/brevoService');
const { revokeAllUserTokens } = require('../middleware/tokenDenylist');
const { endAllSessions } = require('../services/sessionRegistry');
const bcrypt = require('bcryptjs');
const authController = require('../controllers/authController');

function hash(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

describe('password reset (forgot password)', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.post('/api/auth/forgot-password', authController.forgotPassword);
    app.post('/api/auth/reset-password', authController.resetPassword);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockRedisStore.clear();
    mockBrevo.sendEmail.mockResolvedValue({ success: true });
    EmailVerification.updateMany.mockResolvedValue({ modifiedCount: 1 });
    EmailVerification.updateOne.mockResolvedValue({});
    EmailVerification.create.mockImplementation(async (doc) => doc);
    User.updateOne.mockResolvedValue({});
  });

  describe('POST /api/auth/forgot-password', () => {
    test('answers generically and sends nothing for an unknown address', async () => {
      User.findOne.mockReturnValue(query(null));

      const res = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'nobody@example.com' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.message).toMatch(/if an account exists/i);
      expect(brevoService.sendEmail).not.toHaveBeenCalled();
      expect(EmailVerification.create).not.toHaveBeenCalled();
    });

    test('emails a hashed single-use code to a known address', async () => {
      const randomSpy = jest.spyOn(crypto, 'randomInt').mockReturnValue(123456);
      User.findOne.mockReturnValue(query(mockUserDoc));
      EmailVerification.findOne.mockReturnValue(query(null));

      const res = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'known@example.com' });

      randomSpy.mockRestore();

      expect(res.status).toBe(200);
      expect(res.body.message).toMatch(/if an account exists/i);
      expect(brevoService.sendEmail).toHaveBeenCalledTimes(1);
      expect(brevoService.sendEmail.mock.calls[0][0]).toBe('enc-email');
      expect(EmailVerification.create).toHaveBeenCalledTimes(1);

      const created = EmailVerification.create.mock.calls[0][0];
      expect(created.purpose).toBe('reset');
      expect(created.status).toBe('pending');
      expect(created.newCodeHash).toBe(hash('123456'));
      expect(created.newCodeHash).not.toContain('123456');
    });

    test('does not send a second code inside the 60-second resend window', async () => {
      User.findOne.mockReturnValue(query(mockUserDoc));
      EmailVerification.findOne.mockReturnValue(query({ _id: 'recent-challenge' }));

      const res = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'known@example.com' });

      expect(res.status).toBe(200);
      expect(brevoService.sendEmail).not.toHaveBeenCalled();
      expect(EmailVerification.create).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/auth/reset-password', () => {
    const goodChallenge = () => ({
      _id: 'challenge-1',
      newCodeHash: hash('123456'),
      codeExpiry: new Date(Date.now() + 5 * 60 * 1000),
      attempts: { newEmailAttempts: 0 },
    });

    test('rejects a wrong code with 400 (never 401) and counts the attempt', async () => {
      User.findOne.mockReturnValue(query(mockUserDoc));
      EmailVerification.findOne.mockReturnValue(query(goodChallenge()));

      const res = await request(app)
        .post('/api/auth/reset-password')
        .send({ email: 'known@example.com', code: '000000', newPassword: 'NewPass123' });

      expect(res.status).toBe(400);
      expect(res.body.details.code).toBe('invalid_reset');
      expect(res.body.details.attemptsRemaining).toBe(4);
      expect(EmailVerification.updateOne).toHaveBeenCalledWith(
        { _id: 'challenge-1' },
        { $inc: { 'attempts.newEmailAttempts': 1 } }
      );
      expect(User.updateOne).not.toHaveBeenCalled();
      expect(revokeAllUserTokens).not.toHaveBeenCalled();
    });

    test('rejects an expired code with 410', async () => {
      User.findOne.mockReturnValue(query(mockUserDoc));
      EmailVerification.findOne.mockReturnValue(
        query({ ...goodChallenge(), codeExpiry: new Date(Date.now() - 1000) })
      );

      const res = await request(app)
        .post('/api/auth/reset-password')
        .send({ email: 'known@example.com', code: '123456', newPassword: 'NewPass123' });

      expect(res.status).toBe(410);
      expect(res.body.details.code).toBe('code_expired');
      expect(User.updateOne).not.toHaveBeenCalled();
    });

    test('stores the new password and ends every existing session on success', async () => {
      User.findOne.mockReturnValue(query(mockUserDoc));
      EmailVerification.findOne.mockReturnValue(query(goodChallenge()));

      const res = await request(app)
        .post('/api/auth/reset-password')
        .send({ email: 'known@example.com', code: '123456', newPassword: 'NewPass123' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(bcrypt.hash).toHaveBeenCalledWith('NewPass123', 10);
      expect(User.updateOne).toHaveBeenCalledWith(
        { _id: 'user-1' },
        { $set: { password: 'new-hashed-password' } }
      );
      expect(EmailVerification.updateOne).toHaveBeenCalledWith(
        { _id: 'challenge-1' },
        expect.objectContaining({ $set: expect.objectContaining({ status: 'completed' }) })
      );
      expect(revokeAllUserTokens).toHaveBeenCalledWith('user-1');
      expect(endAllSessions).toHaveBeenCalledWith('user-1');
      // The sign-in cooldown is cleared so the new password can be used now.
      expect(mockRedisClient.del).toHaveBeenCalledWith('login_cooldown:user:user-1');
    });

    test('never reveals whether an unknown address has an account', async () => {
      User.findOne.mockReturnValue(query(null));

      const res = await request(app)
        .post('/api/auth/reset-password')
        .send({ email: 'nobody@example.com', code: '123456', newPassword: 'NewPass123' });

      expect(res.status).toBe(400);
      expect(res.body.details.code).toBe('invalid_reset');
    });
  });
});
