const request = require('supertest');
const express = require('express');
const { Types } = require('mongoose');

const MOCK_USER_ID = new Types.ObjectId('64b7f0a1c2d3e4f5a6b7c8d9');
const TOKEN = 'A'.repeat(22);

const mockState = {
  user: {
    _id: MOCK_USER_ID,
    username: 'privatehandle',
    email: 'private@example.com',
    kycLevel: 2,
    tasks_completed: 7,
    fraud_status: 'clear',
    createdAt: new Date(Date.now() - 45 * 86400000),
    erasedAt: null,
  },
  badgeCount: 1,
  reviewer: {
    stakeStatus: 'active',
    mining_reputation: 80,
    tasks_voted: 12,
    approval_rate: 91,
  },
  passport: null,
};

function mockQuery(doc) {
  const q = {
    select: () => q,
    lean: async () => (typeof doc === 'function' ? doc() : doc),
  };
  return q;
}

jest.mock('../middleware/auth', () => (req, res, next) => {
  if (!req.headers['x-test-user']) return res.status(401).json({ error: 'Authentication required' });
  req.user = { _id: req.headers['x-test-user'] };
  next();
});
jest.mock('../middleware/rateLimiter', () => ({
  limiters: { standard: (req, res, next) => next(), financial: (req, res, next) => next() },
}));
jest.mock('../utils/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));

jest.mock('../models/user', () => ({
  findById: jest.fn((id) => mockQuery(() => (String(id) === String(MOCK_USER_ID) ? mockState.user : null))),
}));
jest.mock('../models/BadgeIssuance', () => ({
  countDocuments: jest.fn(async () => mockState.badgeCount),
}));
jest.mock('../models/MinesReviewer', () => ({
  findOne: jest.fn(() => mockQuery(() => mockState.reviewer)),
}));
jest.mock('../models/TrustPassport', () => ({
  findOne: jest.fn((filter) => mockQuery(() => {
    if (!mockState.passport) return null;
    if (filter.userId && String(filter.userId) !== String(MOCK_USER_ID)) return null;
    if (filter.token && mockState.passport.token !== filter.token) return null;
    if (filter.revokedAt === null && mockState.passport.revokedAt) return null;
    return mockState.passport;
  })),
  findOneAndUpdate: jest.fn((filter, update) => ({
    lean: async () => {
      mockState.passport = {
        _id: 'p1',
        userId: MOCK_USER_ID,
        token: update.$set.token,
        views: 3,
        rotatedAt: update.$set.rotatedAt,
        revokedAt: null,
        createdAt: new Date(),
      };
      return { ...mockState.passport };
    },
  })),
  updateOne: jest.fn(async () => ({ acknowledged: true })),
}));

const TrustPassport = require('../models/TrustPassport');
const route = require('../routes/trustPassport');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/trust-passport', route);
  return app;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockState.user = {
    _id: MOCK_USER_ID,
    username: 'privatehandle',
    email: 'private@example.com',
    kycLevel: 2,
    tasks_completed: 7,
    fraud_status: 'clear',
    createdAt: new Date(Date.now() - 45 * 86400000),
    erasedAt: null,
  };
  mockState.badgeCount = 1;
  mockState.reviewer = {
    stakeStatus: 'active',
    mining_reputation: 80,
    tasks_voted: 12,
    approval_rate: 91,
  };
  mockState.passport = null;
});

describe('trust passport', () => {
  test('GET /me aggregates KYC, badges, tasks and reviewer reputation into a live score', async () => {
    const res = await request(buildApp()).get('/api/trust-passport/me').set('x-test-user', String(MOCK_USER_ID));
    expect(res.status).toBe(200);
    expect(res.body.claims).toMatchObject({
      verifiedKyc: true,
      kycLevel: 2,
      tasksCompleted: 7,
      badgeCount: 1,
      fraudStatusClear: true,
      trustScore: 82,
      reviewer: { active: true, reputation: 80, votes: 12, approvalRate: 91 },
    });
    expect(res.body.claims.accountAgeDays).toBeGreaterThanOrEqual(44);
    expect(res.body.sharePath).toBeNull();
    expect(JSON.stringify(res.body)).not.toContain('privatehandle');
    expect(JSON.stringify(res.body)).not.toContain('private@example.com');
  });

  test('POST /share mints a revocable link and DELETE revokes it', async () => {
    const app = buildApp();
    const shared = await request(app).post('/api/trust-passport/share').set('x-test-user', String(MOCK_USER_ID));
    expect(shared.status).toBe(200);
    expect(shared.body.success).toBe(true);
    expect(shared.body.sharePath).toMatch(/^\/trust\/[A-Za-z0-9_-]{16,64}$/);
    expect(TrustPassport.findOneAndUpdate).toHaveBeenCalledWith(
      { userId: String(MOCK_USER_ID) },
      expect.objectContaining({ $set: expect.objectContaining({ revokedAt: null }) }),
      expect.objectContaining({ upsert: true }),
    );

    const revoked = await request(app).delete('/api/trust-passport/share').set('x-test-user', String(MOCK_USER_ID));
    expect(revoked.status).toBe(200);
    expect(revoked.body.revoked).toBe(true);
    expect(TrustPassport.updateOne).toHaveBeenCalledWith(
      { userId: String(MOCK_USER_ID) },
      { $set: { revokedAt: expect.any(Date) } },
    );
  });

  test('GET /:token serves aggregate claims only and counts the view', async () => {
    mockState.passport = {
      _id: 'p1', userId: MOCK_USER_ID, token: TOKEN, views: 4, rotatedAt: null, revokedAt: null, createdAt: new Date(),
    };
    const res = await request(buildApp()).get(`/api/trust-passport/${TOKEN}`);
    expect(res.status).toBe(200);
    expect(res.body.passport.trustScore).toBe(82);
    expect(res.body.passport.views).toBe(5);
    expect(res.body.passport.scope).toMatch(/no name, email, wallet address or account id/i);
    const body = JSON.stringify(res.body);
    expect(body).not.toContain('privatehandle');
    expect(body).not.toContain('private@example.com');
    expect(body).not.toContain(String(MOCK_USER_ID));
    expect(TrustPassport.updateOne).toHaveBeenCalledWith({ _id: 'p1' }, { $inc: { views: 1 } });
  });

  test('unknown, malformed or revoked tokens answer 404', async () => {
    const app = buildApp();
    mockState.passport = null;
    expect((await request(app).get(`/api/trust-passport/${TOKEN}`)).status).toBe(404);
    expect((await request(app).get('/api/trust-passport/short')).status).toBe(404);
    mockState.passport = {
      _id: 'p1', userId: MOCK_USER_ID, token: TOKEN, views: 0, revokedAt: new Date(), createdAt: new Date(),
    };
    expect((await request(app).get(`/api/trust-passport/${TOKEN}`)).status).toBe(404);
  });

  test('an erased account cannot be read or shared', async () => {
    mockState.user = { ...mockState.user, erasedAt: new Date() };
    const app = buildApp();
    expect((await request(app).get('/api/trust-passport/me').set('x-test-user', String(MOCK_USER_ID))).status).toBe(404);
    expect((await request(app).post('/api/trust-passport/share').set('x-test-user', String(MOCK_USER_ID))).status).toBe(404);
  });
});
