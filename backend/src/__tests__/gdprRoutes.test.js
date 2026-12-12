const request = require('supertest');
const express = require('express');
const bcrypt = require('bcryptjs');

let mockUser = null;
let mockStoredHash = null;
jest.mock('../middleware/auth', () =>
  jest.fn((req, res, next) => {
    req.user = mockUser;
    next();
  })
);
jest.mock('../services/gdprService', () => ({
  exportUserData: jest.fn().mockResolvedValue({ account: {} }),
  eraseUserData: jest.fn().mockResolvedValue({ ok: true, erasedAt: new Date() }),
}));
// models/user.js declares `password: { select: false }`, and the route asks for
// it explicitly, so the hash has to come back through a chainable query mock.
const mockSelect = jest.fn(() => mockQuery);
const mockLean = jest.fn(() => Promise.resolve(mockStoredHash ? { password: mockStoredHash } : null));
const mockQuery = { select: mockSelect, lean: mockLean };
const mockFindById = jest.fn(() => mockQuery);
jest.mock('../models/user', () => ({ findById: mockFindById }));

const { exportUserData, eraseUserData } = require('../services/gdprService');
const gdprRoutes = require('../routes/gdpr');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/gdpr', gdprRoutes);
  return app;
}

describe('GET /api/gdpr/export', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUser = { _id: 'user-1' };
  });

  test('returns the export as a downloadable attachment', async () => {
    const res = await request(buildApp()).get('/api/gdpr/export');

    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('attachment');
    expect(exportUserData).toHaveBeenCalledWith(mockUser);
  });
});

describe('POST /api/gdpr/delete', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // What requireAuth actually attaches: middleware/requireAuth.js reads the
    // document with `.select('-password')` and authCache.js stores that shape,
    // so req.user is a POJO with no password on it for ANY account.
    mockUser = { _id: 'user-1' };
    mockStoredHash = null;
  });

  test('asks the database for the hash rather than trusting req.user', async () => {
    mockStoredHash = await bcrypt.hash('realpassword', 4);

    await request(buildApp()).post('/api/gdpr/delete').send({ password: 'realpassword' });

    expect(mockFindById).toHaveBeenCalledWith('user-1');
    expect(mockSelect).toHaveBeenCalledWith('+password');
  });

  test('requires a password for a password-based account', async () => {
    mockStoredHash = await bcrypt.hash('realpassword', 4);

    const res = await request(buildApp()).post('/api/gdpr/delete').send({});

    expect(res.status).toBe(400);
    expect(eraseUserData).not.toHaveBeenCalled();
  });

  test('rejects an incorrect password without erasing anything', async () => {
    mockStoredHash = await bcrypt.hash('realpassword', 4);

    const res = await request(buildApp()).post('/api/gdpr/delete').send({ password: 'wrongpassword' });

    expect(res.status).toBe(401);
    expect(eraseUserData).not.toHaveBeenCalled();
  });

  test('erases the account when the password matches', async () => {
    mockStoredHash = await bcrypt.hash('realpassword', 4);

    const res = await request(buildApp()).post('/api/gdpr/delete').send({ password: 'realpassword' });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(eraseUserData).toHaveBeenCalledWith(mockUser);
  });

  test('a Google-only account (no hash stored) erases without a password', async () => {
    mockStoredHash = null;
    mockUser = { _id: 'user-1', googleId: 'g-123' };

    const res = await request(buildApp()).post('/api/gdpr/delete').send({});

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(eraseUserData).toHaveBeenCalledWith(mockUser);
  });
});
