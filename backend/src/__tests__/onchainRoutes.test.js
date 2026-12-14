const request = require('supertest');
const express = require('express');
const jwt = require('jsonwebtoken');

jest.mock('../models/user', () => ({
  findById: jest.fn(),
}));

jest.mock('../utils/chainClient', () => ({
  getStargateClient: jest.fn(),
  queryChain: jest.fn(),
}));

jest.mock('../middleware/authCache', () => ({
  getCachedUser: jest.fn().mockResolvedValue(null),
  setCachedUser: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../middleware/tokenDenylist', () => ({
  isRevoked: jest.fn().mockResolvedValue(false),
}));

// The gate on POST /broadcast reads the account's latest non-draft KYC document
// whenever kycLevel < 2, so the unverified case below needs an answer that is not
// a real Mongo query.
jest.mock('../models/kyc', () => ({
  findOne: jest.fn(() => ({
    select: jest.fn(() => ({
      sort: jest.fn(() => ({ lean: jest.fn(async () => null) })),
    })),
  })),
}));

jest.mock('../utils/activityTracker', () => ({
  markActiveToday: jest.fn(),
}));

jest.mock('axios');
const axios = require('axios');

const User = require('../models/user');
const onchainRouter = require('../routes/onchain');

function authHeader(userId = 'user-1') {
  const token = jwt.sign({ userId }, process.env.JWT_SECRET, { expiresIn: '1h' });
  return { Authorization: `Bearer ${token}` };
}

describe('Onchain Routes', () => {
  let app;

  beforeAll(() => {
    app = express();
    app.use(express.json());
    app.use('/api/onchain', onchainRouter);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    // kycLevel: 2 satisfies the verification gate POST /broadcast now runs
    // before it forwards any bytes to the node.
    User.findById.mockReturnValue({
      select: jest.fn().mockResolvedValue({
        _id: 'user-1', email: 'test@example.com', role: 'user', kycLevel: 2,
      }),
    });
    axios.get.mockResolvedValue({ data: {} });
    axios.post.mockResolvedValue({ data: { tx_response: {} } });
  });

  describe('POST /broadcast', () => {
    test('requires authentication', async () => {
      const res = await request(app)
        .post('/api/onchain/broadcast')
        .send({ tx: { some: 'data' } });

      expect(res.status).toBe(401);
      expect(res.body.error).toMatch(/missing auth token/);
    });

    test('refuses an unverified account before any bytes reach the node', async () => {
      User.findById.mockReturnValue({
        select: jest.fn().mockResolvedValue({
          _id: 'user-1', email: 'test@example.com', role: 'user', kycLevel: 1,
        }),
      });

      const res = await request(app)
        .post('/api/onchain/broadcast')
        .set(authHeader())
        .send({ tx: { body: { messages: [] } } });

      expect(res.status).toBe(403);
      expect(res.body.error).toBe('kyc_verification_required');
      expect(axios.post).not.toHaveBeenCalled();
    });

    test('validates tx field is required', async () => {
      const res = await request(app)
        .post('/api/onchain/broadcast')
        .set(authHeader())
        .send({});

      expect(res.status).toBe(400);
    });

    test('accepts valid broadcast request', async () => {
      const res = await request(app)
        .post('/api/onchain/broadcast')
        .set(authHeader())
        .send({ tx: { body: { messages: [] } } });

      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(400);
    });
  });

  describe('GET endpoints', () => {
    test('GET /market/price does not require auth', async () => {
      const res = await request(app).get('/api/onchain/market/price');

      expect(res.status).not.toBe(401);
    });

    test('GET /wallet/:address/balance does not require auth', async () => {
      const res = await request(app).get('/api/onchain/wallet/addr123/balance');

      expect(res.status).not.toBe(401);
    });

    test('GET /tx/:txHash does not require auth', async () => {
      const res = await request(app).get('/api/onchain/tx/abc123');

      expect(res.status).not.toBe(401);
    });
  });
});
